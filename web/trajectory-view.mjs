/**
 * Purpose: Browse run-local rollouts and inspect one ATIF transcript.
 * Input: A normalized run, URL selection, and an authenticated file reader.
 * Output: Escaped transcript markup and live updates to the selected reader.
 */
import {escapeHtml as e} from './model.mjs';
import {indexTrajectories, loadTrajectory, matchCalls} from './trajectories.mjs';
import {captureViewState, restoreViewState} from './view-state.mjs';

function formatContent(value) {
    if (typeof value !== 'string') return JSON.stringify(value, null, 2);
    if (/^\s*[[{]/.test(value)) {
        try { return JSON.stringify(JSON.parse(value), null, 2); }
        catch { /* Plain text can also start with a bracket. */ }
    }
    return value;
}

function disclosure(label, value, key) {
    return `<details data-view-key="${e(key)}"><summary>${label}</summary><pre>${e(formatContent(value))}</pre></details>`;
}

function renderStep(step, rolloutId) {
    const {calls, observations} = matchCalls(step);
    const tools = calls.map(({call, results}) => {
        const id = call.tool_call_id;
        const outputs = results.map((r, i) => disclosure(results.length > 1 ? `Output ${i + 1}` : 'Output',
            r.content === '' ? '(empty output)' : r.content ?? r.subagent_trajectory_ref, `out:${i}`));
        return `<div class="traj-tool" data-view-key="${e(id)}"><div class="traj-tool-name"><span aria-hidden="true">ƒ</span>
            <code>${e(call.function_name)}</code><small>${results.length ? 'Returned' : 'Pending'}</small></div>
            <div class="traj-tool-data">${disclosure('Arguments', call.arguments, 'args')}${outputs.join('')}</div></div>`;
    }).join('');
    const independent = observations.map((r, i) => disclosure('Observation',
        r.content === '' ? '(empty output)' : r.content ?? r.subagent_trajectory_ref, `obs:${i}`)).join('');
    const url = new URL(location.href);
    url.searchParams.set('rollout', rolloutId);
    url.searchParams.set('step', step.step_id);
    return `<article class="traj-step" data-view-key="step-${step.step_id}" data-atif-step="${step.step_id}">
        <header><a href="${e(url.href)}" data-step-link="${step.step_id}" aria-label="Link to step ${step.step_id}">#${step.step_id}</a>
        <strong>${e(step.source)}</strong></header>
        ${step.message === '' ? '' : `<pre class="traj-message">${e(typeof step.message === 'string' ? step.message : formatContent(step.message))}</pre>`}
        ${step.reasoning_content == null ? '' : disclosure('Reasoning', step.reasoning_content, 'reasoning')}
        ${tools}${independent}</article>`;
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

function rolloutList(index, selected) {
    const batches = new Map();
    for (const rollout of index.values()) {
        const {batch_id: batch, prompt_group_id: group} = rollout.metadata;
        if (!batches.has(batch)) batches.set(batch, new Map());
        const groups = batches.get(batch);
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(rollout);
    }
    const sections = [];
    for (const [batch, groups] of batches) {
        sections.push(`<h3>${batch == null ? 'No batch' : 'Batch ' + e(batch)}</h3>`);
        for (const [group, siblings] of groups) {
            sections.push(`<div class="traj-group"><span>${group == null ? 'No prompt group' : 'Prompt group ' + e(group)}</span><span>Reward</span></div>`);
            siblings.sort((a, b) => (a.metadata.reward ?? Infinity) - (b.metadata.reward ?? Infinity));
            for (const r of siblings) {
                sections.push(`<button data-select-rollout="${e(r.id)}" data-view-key="rollout-${e(r.id)}"
                    ${r.id === selected ? 'aria-current="true"' : ''}><span>${e(r.label)}</span><b>${e(r.metadata.reward ?? '—')}</b></button>`);
            }
        }
    }
    return sections.join('');
}

/** Purpose: Retain immutable parts for the selected rollout across dashboard polls.
 * Input: Authenticated read and download functions.
 * Output: Markup for the run page and a post-render hydration hook.
 */
export function createTrajectoryViewer({read, registerDownload}) {
    let current;
    let showTools = true;

    function render(run, id, step) {
        const index = indexTrajectories(run);
        const r = index.get(id);
        const key = JSON.stringify([run.key, id]);
        if (current?.key !== key) current = {key, cache: new Map()};
        current.rollout = r;
        current.step = step;
        const coordinate = r && [['Sample', r.metadata.sample_index], ['Training step', r.metadata.training_step],
            ['Reward', r.metadata.reward]].filter(([, value]) => value != null)
            .map(([label, value]) => `<span>${label} <strong>${e(value)}</strong></span>`).join('');
        const body = r ? `<header class="traj-heading"><div><h2>${e(r.label)}</h2>
            <div class="traj-meta">${coordinate}<span>${r.finished ? 'Finished' : 'In progress'}</span></div></div>
            ${r.file ? `<button class="btn small" data-download-file="${registerDownload(r.file)}">Download ATIF</button>` : ''}</header>
            <div class="traj-toolbar"><strong>Transcript</strong><label><input type="checkbox" data-show-tools ${showTools ? 'checked' : ''}> Show tools</label></div>
            <div class="traj-scroll" tabindex="0" aria-label="Trajectory transcript" data-view-key="reader">${current.doc ? transcript(current.doc, id) : '<p class="traj-note">Loading transcript…</p>'}</div>
            <button class="btn small traj-latest" hidden>Jump to latest ↓</button>`
            : `<p class="traj-note">${id ? 'This rollout is unavailable.' : 'Choose a rollout to inspect its transcript.'}</p>`;
        if (!index.size && !id) return '<div class="empty"><h2>No trajectories logged</h2><p>Record a rollout or log a trajectory.json artifact to see it here.</p></div>';
        return `<div class="traj-layout"><aside class="traj-index" aria-label="Rollouts"><h2>Rollouts <small>${index.size}</small></h2>
            ${rolloutList(index, id)}</aside><section class="traj-reader" data-tools="${showTools}">${body}</section></div>`;
    }

    async function hydrate(root) {
        const reader = root.querySelector('.traj-reader');
        if (!reader) { current = null; return; }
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
