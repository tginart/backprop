/**
 * Purpose: Search and sort a run's trajectory index without reading transcript files.
 * Input: Rollout metadata and the controls saved for the current history entry.
 * Output: A bounded results table and links to full-page transcripts.
 */
import {escapeHtml as e, projectKey} from './model.mjs';

const PAGE_SIZE = 25;
const MAX_SUGGESTIONS = 40;
const DEFAULTS = {query:'', status:'', batch:'', group:'', sort:'reward-low', page:0};
const SORTS = [
    ['reward-low', 'Lowest reward'], ['reward-high', 'Highest reward'],
    ['newest', 'Newest logged'], ['name', 'Name A–Z'], ['sample', 'Sample index'], ['training', 'Training step (latest)'],
];
const names = new Intl.Collator(undefined, {numeric:true});

function options(choices, value) {
    return choices.map(([key, label]) =>
        `<option value="${e(key)}"${key === value ? ' selected' : ''}>${e(label)}</option>`).join('');
}

function coordinate(data, key) {
    return String(data[key] ?? (key === 'batch_id' ? 'No batch' : 'No prompt group'));
}

/** Sort missing numeric values last in either direction. IDs break ties across refreshes. */
function compare(a, b, sort) {
    const metric = {sample:'sample_index', training:'training_step'}[sort] || 'reward';
    if (sort !== 'name') {
        const x = sort === 'newest' ? a.loggedAt : a.metadata[metric];
        const y = sort === 'newest' ? b.loggedAt : b.metadata[metric];
        if (Number.isFinite(x) !== Number.isFinite(y)) return Number.isFinite(x) ? -1 : 1;
        if (Number.isFinite(x) && x !== y) return ['reward-high','training','newest'].includes(sort) ? y-x : x-y;
    }
    return names.compare(a.label, b.label) || names.compare(a.id, b.id) || a.id.localeCompare(b.id);
}

/** Purpose: Apply all controls to the complete metadata index before slicing the page.
 * Input: Indexed rollouts and the current filter, order, and page values.
 * Output: Matching count, page number, and at most one page of rows.
 */
export function queryRollouts(rows, controls) {
    const {query, status, batch, group, sort, page} = {...DEFAULTS, ...controls};
    const text = query.trim().toLowerCase();
    const matches = rows.filter(r => {
        const m = r.metadata;
        if (status && (r.finished ? 'finished' : 'live') !== status) return false;
        if (batch && coordinate(m, 'batch_id') !== batch) return false;
        if (group && coordinate(m, 'prompt_group_id') !== group) return false;
        return !text || [r.id, r.label, m.batch_id, m.prompt_group_id, m.sample_index, m.training_step]
            .some(value => String(value ?? '').toLowerCase().includes(text));
    });
    matches.sort((a, b) => compare(a, b, sort));
    const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
    const number = Math.min(pages-1, Math.max(0, page));
    return {rows:matches.slice(number*PAGE_SIZE, (number+1)*PAGE_SIZE), count:matches.length, number, pages};
}

function coordinates(rows, field, prefix, limit) {
    const values = new Set();
    const query = prefix.trim().toLowerCase();
    for (const r of rows) {
        const value = coordinate(r.metadata, field);
        if (value.toLowerCase().includes(query)) values.add(value);
        if (values.size === limit) break;
    }
    return [...values].sort(names.compare);
}

function suggestions(rows, field, prefix) {
    return coordinates(rows, field, prefix, MAX_SUGGESTIONS)
        .map(v => `<option value="${e(v)}"></option>`).join('');
}

function resultRow(run, row) {
    const m = row.metadata;
    const url = new URLSearchParams({view:'run', project:projectKey(run), run:run.id,
        tab:'trajectories', rollout:row.id});
    return `<tr data-rollout-row="${e(row.id)}" data-view-key="rollout-${e(row.id)}"><td><a href="?${e(url.toString())}" data-select-rollout="${e(row.id)}">${e(row.label)}</a></td>
        <td><span class="traj-status" data-state="${row.finished ? 'finished' : 'live'}">${row.finished ? 'Finished' : 'In progress'}</span></td>
        <td>${e(m.batch_id ?? '—')}</td><td>${e(m.prompt_group_id ?? '—')}</td>
        <td>${e(m.sample_index ?? '—')}</td><td>${e(m.training_step ?? '—')}</td>
        <td class="traj-reward">${e(m.reward ?? '—')}</td></tr>`;
}

function results(run, rows, filter) {
    const page = queryRollouts(rows, filter);
    const from = page.number * PAGE_SIZE;
    const count = page.count.toLocaleString();
    const range = page.count ? `${(from+1).toLocaleString()}–${(from+page.rows.length).toLocaleString()} of ${count}` : '0 results';
    const body = page.count ? `<div class="traj-table-scroll" data-view-key="rollout-table"><table aria-label="Trajectories">
        <thead><tr>${['Rollout','Status','Batch','Prompt group','Sample','Training step','Reward'].map(label=>`<th scope="col">${label}</th>`).join('')}</tr></thead>
        <tbody>${page.rows.map(row=>resultRow(run, row)).join('')}</tbody></table></div>`
        : '<p class="traj-note" role="status">No matching trajectories. Clear or change a filter to see more results.</p>';
    return `${body}<nav class="traj-pagination" aria-label="Trajectory pages"><span aria-live="polite">${range}</span>
        <button class="btn small" data-rollout-page="${page.number-1}" aria-label="Previous trajectories" ${page.number ? '' : 'disabled'}>Previous</button>
        <button class="btn small" data-rollout-page="${page.number+1}" aria-label="Next trajectories" ${page.number+1 < page.pages ? '' : 'disabled'}>Next</button></nav>`;
}

/** Purpose: Render the catalog and keep its controls mounted while the result rows change.
 * Input: A run, its rollout index, and history state from the same run.
 * Output: List markup and a bind hook for keyboard, text, and pagination events.
 */
export function trajectoryBrowser(run, index, saved, onChange) {
    const rows = [...index.values()];
    const filter = {...DEFAULTS, ...saved};
    function coordinateInput(key, field, label) {
        const choices = coordinates(rows, field, '', MAX_SUGGESTIONS + 1);
        if (choices.length <= MAX_SUGGESTIONS) {
            const items = [['', 'All'], ...choices.map(v => [v, v])];
            return `<label>${label}<select aria-label="${label}" data-traj-filter="${key}">${options(items, filter[key])}</select></label>`;
        }
        return `<label>${label}<input type="search" aria-label="${label}" data-traj-filter="${key}" list="traj-${key}-options" value="${e(filter[key])}" placeholder="All">
            <datalist id="traj-${key}-options">${suggestions(rows, field, filter[key])}</datalist></label>`;
    }
    const html = `<section class="traj-layout traj-browser"><header><h2>Trajectories</h2><span>${rows.length.toLocaleString()} rollouts</span></header>
        <div class="traj-browser-controls">
        <label class="traj-search">Search<input type="search" data-traj-filter="query" aria-label="Search trajectories" placeholder="Rollout, batch, prompt or sample…" value="${e(filter.query)}"></label>
        <label>Status<select aria-label="Status" data-traj-filter="status">${options([['','All statuses'],['live','In progress'],['finished','Finished']], filter.status)}</select></label>
        ${coordinateInput('batch','batch_id','Batch')}${coordinateInput('group','prompt_group_id','Prompt group')}
        <label>Sort by<select aria-label="Sort by" data-traj-filter="sort">${options(SORTS, filter.sort)}</select></label>
        <button class="btn small" data-traj-reset>Reset</button></div>
        <div class="traj-results-list">${results(run, rows, filter)}</div></section>`;

    function bind(root) {
        const panel = root.querySelector('.traj-browser');
        const output = panel.querySelector('.traj-results-list');
        function redraw() {
            output.innerHTML = results(run, rows, filter);
            onChange({...filter});
        }
        for (const input of panel.querySelectorAll('[data-traj-filter]')) {
            const key = input.dataset.trajFilter;
            const change = () => {
                filter[key] = input.value;
                filter.page = 0;
                if (input.list) input.list.innerHTML = suggestions(rows, key === 'batch' ? 'batch_id' : 'prompt_group_id', input.value);
                redraw();
            };
            input.addEventListener(input.tagName === 'SELECT' ? 'change' : 'input', change);
        }
        panel.querySelector('[data-traj-reset]').onclick = () => {
            Object.assign(filter, DEFAULTS);
            for (const input of panel.querySelectorAll('[data-traj-filter]')) {
                input.value = filter[input.dataset.trajFilter];
                if (input.list) input.list.innerHTML = suggestions(rows, input.dataset.trajFilter === 'batch' ? 'batch_id' : 'prompt_group_id', '');
            }
            redraw();
        };
        output.onclick = event => {
            const button = event.target.closest('[data-rollout-page]');
            if (!button || button.disabled) return;
            filter.page = Number(button.dataset.rolloutPage);
            const label = button.getAttribute('aria-label');
            redraw();
            (output.querySelector(`[aria-label="${label}"]:enabled`) || output.querySelector('button:enabled'))?.focus({preventScroll:true});
        };
    }
    return {html, bind};
}
