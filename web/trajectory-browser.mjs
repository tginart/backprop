/**
 * Purpose: Search and sort a run's trajectory index. Load older counts on request.
 * Input: Rollout metadata and the controls saved for the current history entry.
 * Output: A bounded results table and links to full-page transcripts.
 */
import {escapeHtml as e, projectKey} from './model.mjs';
import {loadTrajectory} from './trajectories.mjs';

const PAGE_SIZE = 25;
const MAX_SUGGESTIONS = 40;
const DEFAULTS = {
    query:'', status:'', batch:'', group:'', trainingStep:'', minSteps:'', maxSteps:'',
    sort:'reward-low', page:0,
};
const SORTS = [
    ['reward-low', 'Lowest reward'], ['reward-high', 'Highest reward'],
    ['newest', 'Newest logged'], ['name', 'Name A–Z'], ['sample', 'Sample index'],
    ['training', 'Latest training step'], ['training-first', 'Earliest training step'],
    ['steps-low', 'Fewest steps'], ['steps-high', 'Most steps'],
];
const names = new Intl.Collator(undefined, {numeric:true});

function options(choices, value) {
    return choices.map(([key, label]) =>
        `<option value="${e(key)}"${key === value ? ' selected' : ''}>${e(label)}</option>`).join('');
}

function coordinate(data, key) {
    return String(data[key] ?? (key === 'batch_id' ? 'No batch' : 'No prompt group'));
}

function sortValue(row, sort) {
    switch (sort) {
        case 'sample': return row.metadata.sample_index;
        case 'training': case 'training-first': return row.metadata.training_step;
        case 'steps-high': case 'steps-low': return row.stepCount;
        case 'newest': return row.loggedAt;
        default: return row.metadata.reward;
    }
}

/** Sort missing numeric values last in either direction. IDs break ties across refreshes. */
function compare(a, b, sort) {
    if (sort !== 'name') {
        const x = sortValue(a, sort), y = sortValue(b, sort);
        if (Number.isFinite(x) !== Number.isFinite(y)) return Number.isFinite(x) ? -1 : 1;
        if (Number.isFinite(x) && x !== y) {
            return ['reward-high','training','newest','steps-high'].includes(sort) ? y-x : x-y;
        }
    }
    return names.compare(a.label, b.label) || names.compare(a.id, b.id) || a.id.localeCompare(b.id);
}

/** Purpose: Apply all controls to the complete metadata index before slicing the page.
 * Input: Indexed rollouts and the current filter, order, and page values.
 * Output: Matching count, page number, and at most one page of rows.
 */
export function queryRollouts(rows, controls) {
    const {query, status, batch, group, trainingStep, minSteps, maxSteps, sort, page}
        = {...DEFAULTS, ...controls};
    const text = query.trim().toLowerCase();
    const min = minSteps === '' ? -Infinity : Number(minSteps);
    const max = maxSteps === '' ? Infinity : Number(maxSteps);
    const matches = rows.filter(r => {
        const m = r.metadata;
        if (status && (r.finished ? 'finished' : 'live') !== status) return false;
        if (batch && coordinate(m, 'batch_id') !== batch) return false;
        if (group && coordinate(m, 'prompt_group_id') !== group) return false;
        if (trainingStep !== '' && m.training_step !== Number(trainingStep)) return false;
        if (minSteps !== '' || maxSteps !== '') {
            if (!Number.isFinite(r.stepCount) || r.stepCount < min || r.stepCount > max) return false;
        }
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
        <td>${e(row.stepCount ?? '—')}</td>
        <td class="traj-reward">${e(m.reward ?? '—')}</td></tr>`;
}

function results(run, rows, filter) {
    const page = queryRollouts(rows, filter);
    const from = page.number * PAGE_SIZE;
    const count = page.count.toLocaleString();
    const range = page.count ? `${(from+1).toLocaleString()}–${(from+page.rows.length).toLocaleString()} of ${count}` : '0 results';
    const body = page.count ? `<div class="traj-table-scroll" data-view-key="rollout-table"><table aria-label="Trajectories">
        <thead><tr>${['Rollout','Status','Batch','Prompt group','Sample','Training step','Steps','Reward'].map(label=>`<th scope="col">${label}</th>`).join('')}</tr></thead>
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
export function trajectoryBrowser(run, index, saved, onChange, legacy, read) {
    const rows = [...index.values()];
    const filter = {...DEFAULTS, ...saved};
    const counts = legacyCountControl(rows, legacy, read);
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
        <label>Training step<input type="number" data-traj-filter="trainingStep" value="${e(filter.trainingStep)}" placeholder="Any"></label>
        <label>Min steps<input type="number" min="0" data-traj-filter="minSteps" value="${e(filter.minSteps)}" placeholder="Any"></label>
        <label>Max steps<input type="number" min="0" data-traj-filter="maxSteps" value="${e(filter.maxSteps)}" placeholder="Any"></label>
        <label>Sort by<select aria-label="Sort by" data-traj-filter="sort">${options(SORTS, filter.sort)}</select></label>
        <button class="btn small" data-traj-reset>Reset</button></div>
        ${counts.html}
        <div class="traj-results-list">${results(run, rows, filter)}</div></section>`;

    function bind(root) {
        const panel = root.querySelector('.traj-browser');
        const output = panel.querySelector('.traj-results-list');
        function redraw() {
            output.innerHTML = results(run, rows, filter);
            onChange({...filter});
        }
        counts.bind(panel, () => { output.innerHTML = results(run, rows, filter); });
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

function fileKey(row) {
    return row.file.sha256 || JSON.stringify([row.file.dataset_rid, row.file.branch,
        row.file.path ?? row.id]);
}

/** Purpose: Fill absent counts from the run cache or from a user-requested read.
 * Input: Catalog rows, the run cache, and an authenticated transcript reader.
 * Output: A control that can follow an active request across dashboard refreshes.
 */
function legacyCountControl(rows, legacy, read) {
    const imports = rows.filter(row => row.file && row.stepCount == null);
    function updateNotice() {
        let missing = 0;
        for (const row of imports) {
            row.stepCount = legacy.counts.get(fileKey(row));
            if (row.stepCount == null) missing++;
        }
        if (!missing) return '';
        return `<span role="status">${missing.toLocaleString()} ${missing === 1 ? 'trajectory has' : 'trajectories have'} an unknown step count. ${e(legacy.error)}</span>
            <button class="btn small" data-load-counts ${legacy.pending ? 'disabled' : ''}>
            ${legacy.pending ? 'Loading step counts…' : 'Load step counts'}</button>`;
    }
    const content = updateNotice();
    function bind(panel, redraw) {
        const notice = panel.querySelector('.traj-count-notice');
        if (!notice) return;
        async function refresh() {
            notice.innerHTML = updateNotice();
            await legacy.pending;
            if (!notice.isConnected) return;
            notice.innerHTML = updateNotice();
            redraw();
        }
        notice.onclick = event => {
            if (!event.target.closest('[data-load-counts]') || legacy.pending) return;
            legacy.pending = loadMissingCounts(imports, legacy, read)
                .finally(() => { legacy.pending = null; });
            refresh();
        };
        if (legacy.pending) refresh();
    }
    return {html:content ? `<div class="traj-count-notice">${content}</div>` : '', bind};
}

/** Purpose: Count older imports when the user requests their transcript data.
 * Input: Run-local rows, the count cache, and an authenticated reader.
 * Output: One count per immutable file. Failed reads remain available for retry.
 */
async function loadMissingCounts(rows, legacy, read) {
    legacy.error = '';
    const files = new Map(rows.map(row => [fileKey(row), row]));
    for (const [key, row] of files) {
        if (legacy.counts.has(key)) continue;
        try {
            const doc = await loadTrajectory(row, read);
            legacy.counts.set(key, doc.steps.length);
        } catch (error) {
            legacy.error = `Could not count ${row.label}. ${error.message}`;
        }
    }
}
