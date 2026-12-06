/**
 * Purpose: Render the run-defined canvas with the dashboard's metric model.
 * Input: Validated widget bindings, current telemetry, and historical rows.
 * Output: Escaped HTML, chart specifications, and applied-change markers.
 */
import {COLORS, escapeHtml as e, instant, seriesFor, valueAtKey} from './model.mjs';
import {chartSpec, renderChart} from './charts.mjs';
import {splitRunWriters} from './chart-series.mjs';

export const emptyCanvas = () => ({
    schema_version: 1, title: 'Mission Control', refresh_interval_s: 5,
    layout: {columns: 12, row_height_px: 72}, widgets: [],
});

export function changeLabel(event) {
    return 'v' + event.desired_version + ' · ' + Object.keys(event.patch).map(name =>
        name + ' ' + event.previous_values[name] + ' → ' + event.full_values[name]).join(', ');
}

/** Map a single receipt to its recorded coordinate on the selected chart axis. */
export function knobMarkers(run, axis, events = run.knobEvents || []) {
    return events.filter(event => event.status === 'applied').flatMap(event => {
        let x = event.applied_at_step;
        if (axis === '_timestamp' || axis === '_runtime') {
            x = Date.parse(event.applied_at_utc) / 1000;
            if (axis === '_runtime') x -= Date.parse(run.created_at) / 1000;
        } else if (axis !== '_step') {
            const row = run.history.find(row => row._step === event.applied_at_step);
            x = row && valueAtKey(row, axis);
        }
        return Number.isFinite(x) ? [{x, label: changeLabel(event)}] : [];
    });
}

/**
 * Purpose: Fill the interval between full workspace refreshes with recent metrics.
 * Input: The canonical run and the API's scoped chronological history tail.
 * Output: A chart run with newer steps and metric patches from the same writer.
 */
export function withRecentMetrics(run, tail = []) {
    const cutoff = instant(run.updated_at);
    const recent = tail.filter(row => instant(row.timestamp) > cutoff);
    if (!recent.length) return run;
    const history = [...run.history];
    const key = row => JSON.stringify([row._writer ?? null, row._step]);
    const indices = new Map(history.map((r, i) => [key(r), i]));
    for (const event of recent) {
        const row = {...event.metrics, _step: event.step,
            _timestamp: event.metrics?._timestamp ?? Date.parse(event.timestamp) / 1000};
        if (event._writer?.id) row._writer = event._writer.id;
        const id = key(row);
        if (indices.has(id)) {
            const i = indices.get(id);
            history[i] = {...history[i], ...row};
        } else {
            indices.set(id, history.length);
            history.push(row);
        }
    }
    return {...run, history};
}

export function renderWidget(widget, state, run, controls, charts) {
    const live = state.live_state || {};
    const metric = path => run.history.findLast(row => valueAtKey(row, path) !== undefined);
    const read = path => !path ? undefined : valueAtKey(
        widget.source === 'metrics' ? metric(path) : live, path);
    const value = read(widget.value_path);
    switch (widget.type) {
        case 'stat_card': {
            const delta = read(widget.delta_path);
            const values = widget.source === 'metrics' && widget.sparkline_path
                ? run.history.map(row => valueAtKey(row, widget.sparkline_path))
                : read(widget.sparkline_path);
            return '<strong class="mc-stat">' + display(value) + '</strong>' +
                (delta == null ? '' : '<small>Δ ' + display(delta) + '</small>') + sparkline(values);
        }
        case 'progress_bar': {
            const target = read(widget.target_path), phase = read(widget.subtitle_path);
            const fraction = Number.isFinite(value) && target > 0 ? value / target : null;
            return '<div class="mc-progress"><strong>' + display(value) + ' / ' + display(target) +
                '</strong><span>' + display(phase ?? '') + '</span></div><progress aria-label="' +
                e(widget.title) + '" max="1" ' + (fraction === null ? '' : 'value="' +
                Math.max(0, Math.min(1, fraction)) + '"') + '></progress>';
        }
        case 'timeseries': {
            const events = mergeEvents(run.knobEvents, state.knob_events);
            const show = widget.show_knob_annotations !== false;
            const wall = show && events.some(v => v.status === 'applied' && v.applied_at_step == null);
            const axis = wall ? '_timestamp' : '_step';
            const streams = splitRunWriters(run);
            const lines = [];
            for (const key of widget.keys) {
                for (const stream of streams) {
                    const points = seriesFor(stream, key, {xAxis: axis});
                    if (stream.writerLabel && !points.length) continue;
                    const name = stream.writerLabel ? key + ' / ' + stream.writerLabel : key;
                    lines.push({key: JSON.stringify([key, stream.key]), name, points,
                        color: COLORS[lines.length % COLORS.length]});
                }
            }
            const spec = chartSpec(lines, {title: widget.title, xLabel: wall ? 'Time' : 'Step',
                timeAxis: wall, annotations: show ? knobMarkers(run, axis, events) : []});
            charts.set(widget.id, spec);
            return '<div class="chart-plot" data-mc-chart="' + e(widget.id) + '">' +
                renderChart(spec, 'mc-' + widget.id) + '</div><div class="mc-legend">' +
                lines.map(line => '<span><i style="background:' + line.color + '"></i>' +
                    e(line.name) + '</span>').join('') + '</div>';
        }
        case 'table':
        case 'node_grid': {
            const data = widget.source === 'tables' ? run.rich?.[widget.items_path]?.value ??
                valueAtKey(run.summary, widget.items_path) : read(widget.items_path);
            return renderTable(data, widget.columns);
        }
        case 'event_log': {
            const recent = mergeEvents(run.knobEvents, state.knob_events).map(event => ({
                timestamp: event.timestamp, message: event.status +
                    (event.status === 'applied' && event.applied_at_step != null ?
                        ' at step ' + event.applied_at_step : '') +
                    ' · ' + changeLabel(event) + (event.author ? ' · ' + event.author : '') +
                    (event.reason ? ' · ' + event.reason : '') +
                    (event.rejected_reason ? ' · ' + event.rejected_reason : ''),
            }));
            const items = read(widget.items_path || 'events');
            const messages = [...(run.missionEvents || []), ...(Array.isArray(items) ? items : [])];
            const unique = new Map(messages.map(item => [
                JSON.stringify([item?.timestamp, item?.id, item?.kind, item?.message ?? item]), item,
            ]));
            const events = [...recent, ...unique.values()].sort((a, b) =>
                (Date.parse(b?.timestamp) || 0) - (Date.parse(a?.timestamp) || 0));
            return events.length ? '<ol class="mc-events">' + events.slice(0, 150).map(item =>
                '<li><time>' + e(item?.timestamp || '') + '</time>' +
                display(item?.message ?? item) + '</li>').join('') + '</ol>' : 'No events yet.';
        }
        case 'markdown':
            return markdown(widget.text);
        case 'control_panel':
            return controls();
    }
}

export function mergeEvents(history = [], recent = []) {
    return [...new Map([...history, ...recent].map(v => [v.commit_id + v.status, v])).values()];
}

function display(value) {
    return e(value == null ? '—' : typeof value === 'object' ? JSON.stringify(value) : value);
}

function sparkline(values) {
    if (!Array.isArray(values)) return '';
    const points = values.filter(Number.isFinite).slice(-128);
    if (points.length < 2) return '';
    const lo = Math.min(...points), span = Math.max(...points) - lo || 1;
    const coords = points.map((v, i) => (i * 160 / (points.length - 1)) + ',' +
        (24 - 22 * (v - lo) / span)).join(' ');
    return '<svg class="mc-spark" viewBox="0 0 160 26" aria-label="Trend">' +
        '<polyline fill="none" stroke="currentColor" points="' + coords + '"/></svg>';
}

function renderTable(data, selected) {
    let rows = data;
    if (Array.isArray(data?.columns) && Array.isArray(data?.data)) {
        rows = data.data.map(row => Object.fromEntries(data.columns.map((c, i) => [c, row[i]])));
    }
    if (!Array.isArray(rows) || !rows.length) return 'No rows yet.';
    const columns = selected || Object.keys(rows[0] || {});
    return '<table><thead><tr>' + columns.map(c => '<th>' + e(c) + '</th>').join('') +
        '</tr></thead><tbody>' + rows.slice(0, 1000).map(row => '<tr>' +
            columns.map(c => '<td>' + display(row?.[c]) + '</td>').join('') + '</tr>').join('') +
        '</tbody></table>';
}

function markdown(text) {
    // Parse the link URL before escaping. Only complete HTTP(S) links are active.
    return text.split('\n').map(line => {
        const parts = line.split(/(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))/g);
        const html = parts.map(part => {
            const link = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(part);
            return link ? '<a href="' + e(link[2]) + '" target="_blank" rel="noopener noreferrer">' +
                e(link[1]) + '</a>' : e(part).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
                .replace(/`([^`]+)`/g, '<code>$1</code>');
        }).join('');
        if (/^#{1,6} /.test(html)) return '<h4>' + html.replace(/^#{1,6} /, '') + '</h4>';
        return '<p>' + html + '</p>';
    }).join('');
}
