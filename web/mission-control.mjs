/**
 * Purpose: Poll a scoped run and stage operator edits against a fixed version.
 * Input: The active run, its dashboard container, and the operator name.
 * Output: A responsive canvas and explicit commit, conflict, and receipt states.
 */
import {escapeHtml as e} from './model.mjs';
import {bindChart, renderChart} from './charts.mjs';
import {emptyCanvas, mergeEvents, renderWidget, withRecentMetrics} from './mission-widgets.mjs';
import {editCanvas} from './mission-editor.mjs';

export class MissionView {
    constructor(run, author) {
        this.run = run;
        this.author = author;
        this.root = document.createElement('section');
        this.root.className = 'mission-control';
        this.root.textContent = 'Loading Mission Control…';
        this.view = '';
        this.controller = new AbortController();
        this.reset();
        this.root.oninput = event => this.input(event.target);
        this.root.onclick = event => this.click(event.target.closest('button'));
        this.root.onchange = event => {
            if (event.target.matches('[data-view-id]')) {
                this.view = event.target.value;
                this.refresh();
            }
        };
        this.refresh();
    }

    reset() {
        this.base = null;
        this.draft = new Map();
        this.reason = '';
        this.message = '';
    }

    destroy() {
        clearTimeout(this.timer);
        this.controller.abort();
        this.editor?.close();
    }

    async request(action, body, view = '') {
        const query = new URLSearchParams({project: this.run.project, entity: this.run.entity || ''});
        if (view) query.set('canvas_id', view);
        const path = '/api/runs/' + encodeURIComponent(this.run.id) + '/' + action + '?' + query;
        const response = await fetch(path, {method: body ? 'POST' : 'GET',
            headers: body ? {'Content-Type': 'application/json'} : {}, body: JSON.stringify(body),
            signal: this.controller.signal});
        const result = await response.json();
        if (!response.ok) {
            throw new Error(result.message || 'Mission Control HTTP ' + response.status);
        }
        return result;
    }

    async refresh() {
        clearTimeout(this.timer);
        const generation = this.generation = (this.generation || 0) + 1;
        try {
            const data = await this.request('mission-control', undefined, this.view);
            if (generation !== this.generation) return;
            this.data = data;
            this.run.knobEvents = mergeEvents(this.run.knobEvents, data.knob_events);
            this.fetchError = '';
        } catch (error) { this.fetchError = error.message; }
        if (this.controller.signal.aborted || generation !== this.generation) return;
        this.draw();
        this.timer = setTimeout(() => this.refresh(), (this.data?.canvas?.refresh_interval_s || 5) * 1000);
    }

    input(field) {
        if (field.matches('[data-reason]')) { this.reason = field.value; return; }
        if (!field.matches('[data-knob]')) return;
        const spec = this.data.knob_specs.specs.find(s => s.name === field.dataset.knob);
        let value = spec.kind === 'bool' ? field.checked : spec.kind === 'enum' ?
            field.value : field.value === '' ? null : Number(field.value);
        if (spec.kind === 'int' && field.value &&
            (!Number.isSafeInteger(value) || !/^[+-]?\d+$/.test(field.value))) {
            value = field.value;
        }
        this.stage(spec.name, value);
        field.closest('label').classList.toggle('dirty', this.draft.has(spec.name));
        this.updatePreview();
    }

    stage(name, value) {
        const active = this.data.knobs_applied.active_values;
        if (value === active[name]) this.draft.delete(name);
        else {
            this.base ??= this.data.version;
            this.draft.set(name, value);
        }
        if (!this.draft.size) this.base = null;
    }

    async click(button) {
        if (!button || this.busy || !this.data) return;
        const data = this.data;
        if (button.hasAttribute('data-edit-canvas')) {
            this.editor = editCanvas(this.canvas(), this.view, async (spec, view) => {
                await this.request('canvas', spec, view);
                this.view = view;
                await this.refresh();
            });
            return;
        }
        if (button.hasAttribute('data-discard')) {
            this.reset(); this.draw(); return;
        }
        if (button.hasAttribute('data-stage')) {
            const choice = button.parentElement.querySelector('select').value;
            const values = choice === 'defaults' ? data.knob_specs.initial_values :
                this.versions().find(event => String(event.applied_version) === choice)?.active_values;
            if (values) {
                this.reset();
                Object.entries(values).forEach(([name, value]) => this.stage(name, value));
                this.draw();
            }
            return;
        }
        if (!button.matches('[data-commit], [data-retry]')) return;
        this.busy = true;
        this.updatePreview();
        try {
            if (button.hasAttribute('data-retry')) {
                await this.request('knobs/retry', {commit_id: data.knobs_desired.commit_id});
            } else {
                await this.request('knobs/commit', {expected_version: this.base,
                    patch: Object.fromEntries(this.draft), author: this.author, reason: this.reason});
            }
            this.reset();
        } catch (error) { this.message = error.message; }
        finally { this.busy = false; await this.refresh(); }
    }

    versions() {
        return [...new Map([...(this.run.knobEvents || []), ...this.data.knob_events]
            .filter(a => a.status === 'applied').map(a => [a.applied_version, a])).values()];
    }

    canvas() {
        if (this.data.canvas) return this.data.canvas;
        const canvas = emptyCanvas();
        if (this.data.knob_specs) {
            canvas.widgets.push({id: 'knobs', type: 'control_panel', title: 'Live knobs',
                grid: {x: 0, y: 0, w: 12, h: 6}});
        }
        return canvas;
    }

    controls() {
        const data = this.data, registration = data.knob_specs;
        if (!registration) return '<p>This run has no registered knobs.</p>';
        const active = data.knobs_applied?.active_values || registration.initial_values;
        const groups = new Map();
        for (const spec of registration.specs) {
            const group = spec.group || 'Runtime';
            if (!groups.has(group)) groups.set(group, []);
            groups.get(group).push(spec);
        }
        const fields = [...groups].map(([name, specs]) => '<fieldset><legend>' + e(name) +
            '</legend>' + specs.map(spec => knobField(spec, this.draft.has(spec.name) ?
                this.draft.get(spec.name) : active[spec.name], this.draft.has(spec.name))).join('') +
            '</fieldset>').join('');
        return fields + '<label>Reason <input data-reason value="' + e(this.reason) +
            '" placeholder="Optional"></label><div class="mc-diff" data-diff></div>' +
            '<div class="mc-tools"><button class="btn primary" data-commit>Commit</button>' +
            '<button class="btn" data-discard>Discard edits</button></div>' +
            '<div class="mc-tools"><select aria-label="Restore values"><option value="defaults">Defaults</option>' +
            this.versions().map(v => '<option value="' + v.applied_version + '">Version ' +
                v.applied_version + '</option>').join('') +
            '</select><button class="btn" data-stage>Stage restore</button></div>';
    }

    updatePreview() {
        const active = this.data?.knobs_applied?.active_values || {};
        const stale = this.base !== null && this.base !== this.data.version;
        const invalidInt = this.data.knob_specs?.specs.some(spec =>
            spec.kind === 'int' && typeof this.draft.get(spec.name) === 'string');
        const preview = [...this.draft].map(([k, v]) => k + '  ' + active[k] + ' → ' + v).join('\n');
        for (const el of this.root.querySelectorAll('[data-diff]')) {
            el.textContent = (stale ? 'Version changed. Discard edits and review the new values.\n' : '') +
                (invalidInt ? 'Enter a whole number in digits between −9007199254740991 and 9007199254740991.\n' : '') + preview;
        }
        for (const btn of this.root.querySelectorAll('[data-commit]')) {
            btn.disabled = this.busy || this.pending() || stale || invalidInt || !this.draft.size ||
                [...this.draft.values()].some(v => v === null || typeof v === 'number' && !Number.isFinite(v));
        }
    }

    pending() {
        return this.data.version > (this.data.knobs_applied?.resolved_version || 0);
    }

    draw() {
        const data = this.data;
        if (!data) { this.root.textContent = this.fetchError; return; }
        const canvas = this.canvas();
        const chartRun = withRecentMetrics(this.run, data.history);
        const charts = new Map();
        const focus = this.root.contains(document.activeElement) ? document.activeElement : null;
        const knob = focus?.dataset.knob, reason = focus?.hasAttribute('data-reason');
        const caret = reason ? [focus.selectionStart, focus.selectionEnd] : null;
        const scroll = [...this.root.querySelectorAll('[data-widget]')].map(el =>
            [el.dataset.widget, el.scrollTop, el.scrollLeft]);
        const notice = [this.fetchError, this.message].filter(Boolean).map(e).join(' · ');
        const receipt = data.knobs_applied, pending = this.pending();
        const status = !data.version ? '' : pending ? 'Pending' : receipt.rejected_reason ?
            'Rejected · ' + receipt.rejected_reason : receipt.applied_at_step == null ?
                'Applied at ' + receipt.applied_at_utc : 'Applied at step ' + receipt.applied_at_step;
        this.root.innerHTML = '<header class="mc-head"><div><h2>' + e(canvas.title) +
            '</h2><div class="mc-meta"><span class="mc-heart ' + e(data.heartbeat) + '">' +
            e(data.heartbeat) + '</span><span>' + e(data.live_state?.phase || '') + '</span>' +
            (data.live_state ? '<span>Step ' + e(data.live_state.current_step) + '</span>' : '') +
            '</div></div><div class="mc-tools"><select data-view-id aria-label="Canvas view">' +
            '<option value="">Run canvas</option>' + data.project_canvases.map(v =>
                '<option ' + (this.view === v ? 'selected' : '') + ' value="' + e(v) + '">' + e(v) +
                '</option>').join('') + '</select><button class="btn" data-edit-canvas>Edit canvas</button>' +
            '</div></header>' + (status ? '<p class="mc-receipt" role="status">v' + data.version +
                ' · ' + e(status) + (pending && data.knobs_desired?.delivery === 'webhook' ?
                ' <button class="btn" data-retry>Retry delivery</button>' : '') + '</p>' : '') +
            (notice ? '<p class="notice error" role="alert">' + notice + '</p>' : '') +
            '<div class="mc-grid" style="--mc-cols:' + canvas.layout.columns + ';--mc-row:' +
            canvas.layout.row_height_px + 'px">' + canvas.widgets.map(w =>
                '<article class="mc-widget" data-widget="' + e(w.id) + '" style="grid-column:' +
                (w.grid.x + 1) + '/span ' + w.grid.w + ';grid-row:' + (w.grid.y + 1) +
                '/span ' + w.grid.h + '"><h3>' + (w.pinned ? '<span aria-label="Pinned">◆</span> ' : '') +
                e(w.title) + '</h3>' + renderWidget(w, data, chartRun, () => this.controls(), charts) +
                '</article>').join('') + '</div>' +
            (!canvas.widgets.length ? '<p>Add a widget with Edit canvas, or publish a layout with run.define_canvas().</p>' : '');
        for (const el of this.root.querySelectorAll('[data-mc-chart]')) {
            const id = el.dataset.mcChart, spec = charts.get(id);
            const zoom = range => {
                const view = range ? {...spec, xMin: range[0], xMax: range[1]} : spec;
                el.innerHTML = renderChart(view, 'mc-' + id);
                bindChart(el, view, zoom);
            };
            bindChart(el, spec, zoom);
        }
        for (const [id, top, left] of scroll) {
            const el = this.root.querySelector('[data-widget="' + CSS.escape(id) + '"]');
            if (el) {
                el.scrollTop = top;
                el.scrollLeft = left;
            }
        }
        if (knob || reason) this.root.querySelector(knob ? '[data-knob="' + CSS.escape(knob) + '"]' :
            '[data-reason]')?.focus({preventScroll: true});
        if (caret) this.root.querySelector('[data-reason]')?.setSelectionRange(...caret);
        this.updatePreview();
    }
}

function knobField(spec, value, dirty) {
    const attrs = ' data-knob="' + e(spec.name) + '" aria-label="' + e(spec.name) + '"';
    let input;
    if (spec.kind === 'bool') input = '<input type="checkbox"' + attrs + (value ? ' checked>' : '>');
    else if (spec.kind === 'enum') input = '<select' + attrs + '>' + spec.choices.map(v =>
        '<option ' + (v === value ? 'selected' : '') + '>' + e(v) + '</option>').join('') + '</select>';
    else input = '<input type="number"' + attrs + ' step="' + (spec.step ?? (spec.kind === 'int' ? 1 : 'any')) +
        '" ' + (spec.min != null ? 'min="' + spec.min + '" ' : '') +
        (spec.max != null ? 'max="' + spec.max + '" ' : '') + 'value="' + e(value ?? '') + '">';
    return '<label class="mc-field ' + (dirty ? 'dirty' : '') + '"><span>' + e(spec.name) +
        (spec.unit ? ' <small>' + e(spec.unit) + '</small>' : '') + '</span>' + input +
        (spec.description ? '<small>' + e(spec.description) + '</small>' : '') + '</label>';
}
