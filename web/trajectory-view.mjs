/**
 * Purpose: Browse run-local rollouts and inspect one ATIF transcript.
 * Input: A normalized run, URL selection, and an authenticated file reader.
 * Output: Escaped transcript markup and live updates to the selected reader.
 */
import {escapeHtml as e} from './model.mjs';
import {indexTrajectories, loadTrajectory, matchCalls} from './trajectories.mjs';
import {captureViewState, restoreViewState} from './view-state.mjs';
import {trajectoryBrowser} from './trajectory-browser.mjs';

/** Render logged JSON with readable token colors. Escape every producer value. */
function codeContent(value, {inline = false} = {}) {
    let text;
    if (typeof value === 'string') {
        if (value.length > 32768 || !/^\s*[[{]/.test(value)) return e(value);
        try {
            const parsed = JSON.parse(value);
            // Keep producer literals intact when parsing changes a number or a duplicate key.
            const compact = value.replace(/"(?:\\.|[^"\\])*"|\s+/g, token => token[0] === '"' ? token : '');
            text = JSON.stringify(parsed) === compact ? JSON.stringify(parsed, null, 2) : value;
        } catch { return e(value); }
    } else text = JSON.stringify(value, null, 2);
    if (inline) text = text.replace(/\n */g, ' ');
    // Huge observations remain readable without allocating a DOM node per token.
    if (text.length > 32768) return e(text);
    const tokens = /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g;
    const html = [];
    let offset = 0;
    for (const match of text.matchAll(tokens)) {
        const token = match[0], end = match.index + token.length;
        const kind = token[0] !== '"' ? 'literal' : text[end] === ':' ? 'key' : 'string';
        html.push(e(text.slice(offset, match.index)), `<span class="traj-${kind}">${e(token)}</span>`);
        offset = end;
    }
    return html.join('') + e(text.slice(offset));
}

function disclosure(label, value, key) {
    return `<details data-view-key="${e(key)}"><summary>${label}</summary><pre>${codeContent(value)}</pre></details>`;
}

function resultContent(result) {
    return result.content === '' ? '(empty output)' : result.content ?? result.subagent_trajectory_ref;
}

function renderCall({call, results}) {
    const id = call.tool_call_id;
    const outputs = results.map((result, i) => `<div class="traj-result">
        ${results.length > 1 ? `<strong>Result ${i + 1}</strong>` : ''}
        <pre>${codeContent(resultContent(result))}</pre></div>`);
    return `<div class="traj-tool" data-view-key="${e(id)}">
        <div class="traj-tool-name"><div class="traj-call-heading">
            <span class="traj-function" aria-hidden="true">ƒ</span> <code>${e(call.function_name)}</code>
            <details class="traj-input" data-view-key="args"><summary>Input</summary>
                <code>${codeContent(call.arguments, {inline: true})}</code></details></div>
            <span class="traj-call-id" title="Call ID">${e(id)}</span>
        </div>
        <details class="traj-output" data-view-key="output">
            <summary><span>Output</span><small class="traj-status" data-state="${results.length ? 'returned' : 'pending'}">${results.length ? 'Returned' : 'Pending'}</small></summary>
            <div class="traj-results" data-view-key="results" role="region" aria-label="${e(call.function_name)} output" tabindex="0">
                ${outputs.length ? outputs.join('') : '<p>Waiting for output…</p>'}
            </div></details>
    </div>`;
}

function renderStep(step, rolloutId) {
    const {calls, observations} = matchCalls(step);
    const url = new URL(location.href);
    url.searchParams.set('rollout', rolloutId);
    url.searchParams.set('step', step.step_id);
    return `<article class="traj-step" data-view-key="step-${step.step_id}" data-atif-step="${step.step_id}" data-source="${e(step.source)}">
        <a class="traj-step-link" href="${e(url.href)}" data-step-link="${step.step_id}" aria-label="Link to step ${step.step_id}">${String(step.step_id).padStart(2, '0')}</a>
        <div class="traj-step-body"><strong class="traj-role">${e(step.source)}</strong>
            ${step.message === '' ? '' : `<pre class="traj-message">${typeof step.message === 'string' ? e(step.message) : codeContent(step.message)}</pre>`}
            ${step.reasoning_content == null ? '' : disclosure('Reasoning', step.reasoning_content, 'reasoning')}
            ${calls.map(renderCall).join('')}
            ${observations.map((r, i) => disclosure('Observation', resultContent(r), `obs:${i}`)).join('')}
        </div></article>`;
}

function transcript(doc, id) {
    const turns = [];
    for (const step of doc.steps) {
        if (step.source === 'user' || !turns.length) turns.push([]);
        turns.at(-1).push(step);
    }
    let turn = 0;
    return turns.map(steps => `<section class="traj-turn" data-view-key="turn-${steps[0].step_id}">
        <h3>${steps[0].source === 'user' ? `Turn ${++turn}` : 'Initial context'}</h3>
        ${steps.map(step => renderStep(step, id)).join('')}</section>`).join('') || '<p class="traj-note">Waiting for the first step…</p>';
}

function stepCount(doc) {
    if (!doc) return '';
    return `${doc.steps.length} ${doc.steps.length === 1 ? 'step' : 'steps'}`;
}

/** Purpose: Retain immutable parts for the selected rollout across dashboard polls.
 * Input: Authenticated read and download functions.
 * Output: Markup for the run page and a post-render hydration hook.
 */
export function createTrajectoryViewer({read, registerDownload, onBrowse}) {
    let current, catalog, legacy;
    let showTools = true;

    function render(run, id, step, filters = {}) {
        const index = indexTrajectories(run);
        if (!id) {
            current = null;
            if (!legacy || legacy.run !== run.key) {
                legacy = {run:run.key, counts:new Map(), pending:null, error:''};
            }
            catalog = index.size
                ? trajectoryBrowser(run, index, filters, onBrowse, legacy, read) : null;
            return catalog?.html || '<div class="empty"><h2>No trajectories logged</h2><p>Record a rollout or log a trajectory.json artifact to see it here.</p></div>';
        }
        catalog = null;
        const r = index.get(id);
        const key = JSON.stringify([run.key, id]);
        if (current?.key !== key) current = {key, cache: new Map()};
        current.rollout = r;
        current.step = step;
        const m = r?.metadata || {};
        const context = [m.batch_id, m.prompt_group_id, m.sample_index == null ? null : `Sample ${m.sample_index}`,
            m.reward == null ? null : `Reward ${m.reward}`].filter(v => v != null).map(e).join(' · ');
        const heading = `<header class="traj-detail-head"><button class="btn" data-back-trajectories>← Back to trajectories</button>
            <div><span>${e(run.name || run.id)}</span><h1 tabindex="-1">${e(r?.label || id)}</h1></div>
            <span class="traj-detail-meta">${context}</span></header>`;
        const body = r ? `<header class="traj-toolbar"><div class="traj-title">
                <h2>Transcript</h2><span class="traj-step-count">${stepCount(current.doc)}</span>
                ${r.metadata.training_step == null ? '' : `<span class="traj-training">Training step ${e(r.metadata.training_step)}</span>`}
            </div><div class="traj-controls">
                <label class="traj-switch"><input type="checkbox" data-show-tools ${showTools ? 'checked' : ''}><span aria-hidden="true"></span>Show tools</label>
                ${r.file ? `<button class="btn small" data-download-file="${registerDownload(r.file)}">Download ATIF</button>` : ''}
            </div></header>
            <div class="traj-scroll" tabindex="0" aria-label="Trajectory transcript" data-view-key="reader">${current.doc ? transcript(current.doc, id) : '<p class="traj-note">Loading transcript…</p>'}</div>
            <button class="btn small traj-latest" hidden>Jump to latest ↓</button>`
            : '<p class="traj-note">This rollout is unavailable.</p>';
        return `<div class="traj-layout traj-detail">${heading}<section class="traj-reader" data-tools="${showTools}">${body}</section></div>`;
    }

    async function hydrate(root) {
        if (catalog && root.querySelector('.traj-browser')) { catalog.bind(root); return; }
        const reader = root.querySelector('.traj-reader');
        if (!reader) { current = null; catalog = null; return; }
        const scroll = reader.querySelector('.traj-scroll');
        if (!scroll || !current?.rollout) return;
        const state = current, r = state.rollout;
        const jump = reader.querySelector('.traj-latest');
        const atBottom = () => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 5;
        const updateJump = () => { jump.hidden = atBottom(); };
        scroll.onscroll = updateJump;
        jump.onclick = () => { scroll.scrollTop = scroll.scrollHeight; updateJump(); };
        reader.querySelector('[data-show-tools]').onchange = event => {
            showTools = event.target.checked;
            reader.dataset.tools = String(showTools);
            updateJump();
        };
        // The outer run page restores scroll and focus after this hook returns.
        await Promise.resolve();
        const revision = JSON.stringify(r.file || [r.header, r.steps?.length, r.results?.length]);
        try {
            if (state.revision !== revision) {
                const readPart = file => {
                    const key = JSON.stringify([file.path, file.sha256]);
                    if (!state.cache.has(key)) state.cache.set(key, read(file).catch(error => {
                        state.cache.delete(key);
                        throw error;
                    }));
                    return state.cache.get(key);
                };
                const doc = await loadTrajectory(r, readPart);
                if (!scroll.isConnected || state !== current) return;
                const follow = Boolean(state.doc) && atBottom();
                const snapshot = captureViewState(scroll);
                state.doc = doc;
                state.revision = revision;
                reader.querySelector('.traj-step-count').textContent = stepCount(doc);
                scroll.innerHTML = transcript(doc, r.id);
                restoreViewState(scroll, snapshot);
                if (follow) scroll.scrollTop = scroll.scrollHeight;
            }
            if (state.step && state.positioned !== state.step) {
                const target = Array.from(scroll.querySelectorAll('[data-atif-step]'))
                    .find(node => node.dataset.atifStep === state.step);
                if (target) {
                    target.scrollIntoView({block: 'start'});
                    target.querySelector('a').focus({preventScroll: true});
                    state.positioned = state.step;
                }
            }
            updateJump();
        } catch (error) {
            if (!scroll.isConnected) return;
            const alert = document.createElement('p');
            alert.className = 'traj-note';
            alert.setAttribute('role', 'alert');
            alert.textContent = `Could not open trajectory. ${error.message}`;
            scroll.prepend(alert);
            updateJump();
        }
    }
    return {render, hydrate};
}
