/**
 * Purpose: Browse run-local rollouts and inspect one ATIF transcript.
 * Input: A normalized run, URL selection, and an authenticated file reader.
 * Output: Escaped transcript markup and live updates to the selected reader.
 */
import {escapeHtml as e} from './model.mjs';
import {indexTrajectories, loadTrajectory, matchCalls} from './trajectories.mjs';
import {captureViewState, restoreViewState} from './view-state.mjs';

const ROLLOUT_PAGE_SIZE = 8;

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

function groupByCoordinate(rows, field) {
    const groups = new Map();
    for (const row of rows) {
        const key = row.metadata[field] ?? null;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }
    return groups;
}

function scopeControl(label, groups, selected, missing) {
    const caption = `<span>${label}</span>`;
    if (groups.size === 1) return `<div class="traj-scope">${caption}<b>${e(selected ?? missing)}</b></div>`;
    const options = [...groups].map(([key, rows]) =>
        `<option value="${e(rows[0].id)}" ${key === selected ? 'selected' : ''}>${e(key ?? missing)}</option>`);
    return `<label class="traj-scope">${caption}<select data-rollout-scope="${label}">${options.join('')}</select></label>`;
}

function rolloutCard(r, selected, low, high) {
    const {reward, sample_index: sample} = r.metadata;
    const rank = low === high || reward == null ? '' : reward === low ? 'low' : reward === high ? 'high' : '';
    return `<button class="traj-choice" data-select-rollout="${e(r.id)}" data-view-key="rollout-${e(r.id)}"
        aria-label="${e(r.label)}, reward ${e(reward ?? 'unrecorded')}" ${r.id === selected ? 'aria-current="true"' : ''}>
        <span class="traj-choice-text"><strong>${e(r.label)}</strong><span class="traj-choice-meta">
            ${sample == null ? '' : `<span>Sample ${e(sample)}</span>`}
            <span class="traj-status" data-state="${r.finished ? 'finished' : 'live'}">${r.finished ? 'Finished' : 'In progress'}</span>
        </span></span>
        <span class="traj-score" data-rank="${rank}"><small>Reward</small><b>${e(reward ?? '—')}</b></span>
    </button>`;
}

/** Browse sibling samples together. Scope choices use run-local rollout IDs, including for missing coordinates. */
function rolloutList(index, selected) {
    if (!index.size) return '';
    const rows = [...index.values()].sort((a, b) => (a.metadata.reward ?? Infinity) - (b.metadata.reward ?? Infinity));
    const active = index.get(selected) ?? rows[0];
    const {batch_id: batch = null, prompt_group_id: group = null} = active.metadata;
    const batches = groupByCoordinate(rows, 'batch_id');
    const groups = groupByCoordinate(batches.get(batch), 'prompt_group_id');
    const siblings = groups.get(group);
    const scores = siblings.map(r => r.metadata.reward).filter(Number.isFinite);
    return `<section class="traj-index" aria-label="Rollouts"><header class="traj-index-head">
        <h2>Rollouts</h2><div class="traj-scopes">
            ${scopeControl('Batch', batches, batch, 'No batch')}
            ${scopeControl('Prompt group', groups, group, 'No prompt group')}
        </div></header>
        <div class="traj-choices" data-view-key="sibling-rollouts">${siblings.map(r =>
            rolloutCard(r, selected, scores[0], scores.at(-1))).join('')}</div>
    </section>`;
}

/** Purpose: Bound the rows in a large run and search all its rollout metadata.
 * Input: Reward-ordered rows, selection, search text, and page.
 * Output: One page of matches and navigation controls. File bodies stay lazy.
 */
function rolloutMatches(rows, selected, picker) {
    const query = picker.query.trim().toLowerCase();
    const active = picker.sameGroup && rows.find(r => r.id === selected && r.metadata.prompt_group_id != null);
    const candidates = active ? rows.filter(r =>
        r.metadata.batch_id === active.metadata.batch_id && r.metadata.prompt_group_id === active.metadata.prompt_group_id) : rows;
    const matches = query ? candidates.filter(r => {
        const m = r.metadata;
        return [r.id, r.label, m.batch_id, m.prompt_group_id, m.sample_index]
            .some(value => String(value ?? '').toLowerCase().includes(query));
    }) : candidates;
    if (!matches.length) return '<p class="traj-note">No matching rollouts.</p>';
    const index = matches.findIndex(r => r.id === selected);
    const last = Math.floor((matches.length - 1) / ROLLOUT_PAGE_SIZE);
    const page = Math.min(last, picker.page ?? Math.max(0, Math.floor(index / ROLLOUT_PAGE_SIZE)));
    const offset = page * ROLLOUT_PAGE_SIZE;
    const items = matches.slice(offset, offset + ROLLOUT_PAGE_SIZE).map(r => {
        const m = r.metadata;
        const context = [m.batch_id, m.prompt_group_id, m.sample_index == null ? null : `Sample ${m.sample_index}`]
            .filter(value => value != null).join(' / ');
        return `<button class="traj-match" data-select-rollout="${e(r.id)}" ${r.id === selected ? 'aria-current="true"' : ''}>
            <span><strong>${e(r.label)}</strong>${context ? `<small>${e(context)}</small>` : ''}</span>
            <span>Reward ${e(m.reward ?? '—')}</span></button>`;
    }).join('');
    return `<nav class="artifact-pager" aria-label="Rollout pages">
        <button class="btn small" data-rollout-page="${page-1}" aria-label="Previous rollouts" ${page ? '' : 'disabled'}>‹</button>
        <span>${offset+1}–${Math.min(offset+ROLLOUT_PAGE_SIZE,matches.length)} of ${matches.length.toLocaleString()}</span>
        <button class="btn small" data-rollout-page="${page+1}" aria-label="Next rollouts" ${page < last ? '' : 'disabled'}>›</button></nav>
        <div class="traj-match-list">${items}</div>`;
}

function rolloutPicker(rows, active, picker) {
    return `<section class="traj-index"><details data-view-key="rollout-picker" ${active ? '' : 'open'}>
        <summary><strong>${active ? e(active.label) : 'Choose a rollout'}</strong>
            <span>${rows.length.toLocaleString()} rollouts</span></summary>
        <input type="search" data-rollout-search aria-label="Search rollouts" placeholder="Search by rollout, batch, prompt group or sample"
            value="${e(picker.query)}">
        ${active && active.metadata.prompt_group_id != null ? `<label class="traj-same-group"><input type="checkbox" data-same-group ${picker.sameGroup ? 'checked' : ''}>Same batch and prompt group</label>` : ''}
        <div class="traj-matches">${rolloutMatches(rows, active?.id, picker)}</div>
        </details></section>`;
}

function stepCount(doc) {
    if (!doc) return '';
    return `${doc.steps.length} ${doc.steps.length === 1 ? 'step' : 'steps'}`;
}

/** Purpose: Retain immutable parts for the selected rollout across dashboard polls.
 * Input: Authenticated read and download functions.
 * Output: Markup for the run page and a post-render hydration hook.
 */
export function createTrajectoryViewer({read, registerDownload, selectRollout}) {
    let current, picker;
    let showTools = true;

    function render(run, id, step) {
        const index = indexTrajectories(run);
        const r = index.get(id);
        const key = JSON.stringify([run.key, id]);
        if (current?.key !== key) current = {key, cache: new Map()};
        current.rollout = r;
        current.step = step;
        if (!picker || picker.run !== run.key) picker = {run:run.key, query:'', page:null};
        current.rows = index.size > ROLLOUT_PAGE_SIZE ? [...index.values()].sort((a, b) =>
            (a.metadata.reward ?? Infinity) - (b.metadata.reward ?? Infinity)) : null;
        const body = r ? `<header class="traj-toolbar"><div class="traj-title">
                <h2>Transcript</h2><span class="traj-step-count">${stepCount(current.doc)}</span>
                ${r.metadata.training_step == null ? '' : `<span class="traj-training">Training step ${e(r.metadata.training_step)}</span>`}
            </div><div class="traj-controls">
                <label class="traj-switch"><input type="checkbox" data-show-tools ${showTools ? 'checked' : ''}><span aria-hidden="true"></span>Show tools</label>
                ${r.file ? `<button class="btn small" data-download-file="${registerDownload(r.file)}">Download ATIF</button>` : ''}
            </div></header>
            <div class="traj-scroll" tabindex="0" aria-label="Trajectory transcript" data-view-key="reader">${current.doc ? transcript(current.doc, id) : '<p class="traj-note">Loading transcript…</p>'}</div>
            <button class="btn small traj-latest" hidden>Jump to latest ↓</button>`
            : `<p class="traj-note">${id ? 'This rollout is unavailable.' : 'Choose a rollout to inspect its transcript.'}</p>`;
        if (!index.size && !id) return '<div class="empty"><h2>No trajectories logged</h2><p>Record a rollout or log a trajectory.json artifact to see it here.</p></div>';
        return `<div class="traj-layout">${current.rows ? rolloutPicker(current.rows, r, picker) : rolloutList(index, id)}
            <section class="traj-reader" data-tools="${showTools}">${body}</section></div>`;
    }

    async function hydrate(root) {
        const reader = root.querySelector('.traj-reader');
        if (!reader) { current = null; return; }
        for (const scope of root.querySelectorAll('[data-rollout-scope]')) {
            scope.onchange = () => selectRollout(scope.value);
        }
        const search = root.querySelector('[data-rollout-search]');
        if (search) {
            const matches = root.querySelector('.traj-matches');
            const redraw = () => { matches.innerHTML = rolloutMatches(current.rows, current.rollout?.id, picker); };
            search.oninput = () => { picker.query = search.value; picker.page = 0; redraw(); };
            const group = root.querySelector('[data-same-group]');
            if (group) group.onchange = () => { picker.sameGroup = group.checked; picker.page = 0; redraw(); };
            matches.onclick = event => {
                const button = event.target.closest('[data-rollout-page]');
                if (!button || button.disabled) return;
                picker.page = Number(button.dataset.rolloutPage);
                const label = button.getAttribute('aria-label');
                redraw();
                const next = matches.querySelector(`[aria-label="${label}"]:not(:disabled)`) || search;
                next.focus({preventScroll:true});
            };
        }
        const scroll = reader.querySelector('.traj-scroll');
        if (!scroll || !current?.rollout) return;
        const state = current, r = state.rollout;
        if (!state.revealed && !state.rows) {
            const strip = root.querySelector('.traj-choices');
            const choice = strip.querySelector('[aria-current]').getBoundingClientRect();
            const bounds = strip.getBoundingClientRect();
            if (choice.right > bounds.right) strip.scrollLeft += choice.right - bounds.right + 4;
            state.revealed = true;
        }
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
