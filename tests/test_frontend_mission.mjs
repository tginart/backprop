/**
 * Purpose: Verify canvas bindings, safe notes, and effective chart coordinates.
 * Input: A run with live state, logged rows, a table, and an applied receipt.
 * Output: Rendered widget content and vertical annotation assertions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {knobMarkers, renderWidget} from '../web/mission-widgets.mjs';
import {splitRunWriters, visibleChartRuns} from '../web/chart-series.mjs';
import {groupRuns} from '../web/run-analysis.mjs';

const receipt = {status: 'applied', desired_version: 1, commit_id: 'one',
    patch: {batch: 4}, previous_values: {batch: 2}, full_values: {batch: 4},
    applied_at_step: 8, timestamp: '2026-01-01T00:00:10Z', applied_at_utc: '2026-01-01T00:00:10Z'};
const run = {created_at: '2026-01-01T00:00:00Z', definitions: {}, history: [
    {_step: 6, loss: 0.45, tokens: 40}, {_step: 8, loss: 0.3, tokens: 80}],
    rich: {results: {value: {columns: ['rank'], data: [[7]]}}}, knobEvents: [receipt]};
const data = {live_state: {current_step: 8, target: 10, phase: 'Eval',
    workers: [{rank: 3}], delta: -1, trend: [3, 2, 1]}, knob_events: [receipt]};
const widget = (type, fields) => renderWidget({type, id: 'w', title: 'Test', ...fields},
    data, run, () => 'controls here', new Map());

test('all canvas widgets bind to telemetry, metrics, or accumulated table rows', () => {
    assert.match(widget('stat_card', {source:'metrics', value_path:'loss'}), /0.3/);
    assert.match(widget('stat_card', {value_path:'current_step', delta_path:'delta', sparkline_path:'trend'}), /Δ -1.*polyline/);
    assert.match(widget('progress_bar', {value_path:'current_step',target_path:'target', subtitle_path:'phase'}), /8 \/ 10.*Eval.*value="0.8"/);
    assert.match(widget('timeseries', {keys:['loss']}), /knob-marker.*batch 2 → 4/s);
    assert.doesNotMatch(widget('timeseries', {keys:['loss'], show_knob_annotations:false}), /knob-marker/);
    assert.match(widget('table', {source:'tables', items_path:'results'}), /<th>rank<\/th>.*<td>7<\/td>/);
    assert.match(widget('node_grid', {items_path:'workers'}), /<td>3<\/td>/);
    assert.match(widget('event_log', {}), /applied at step 8 · v1/);
    assert.equal(widget('control_panel', {}), 'controls here');
    const notes = widget('markdown', {text:'# Runbook\n**Read** [guide](https://example.org) <img>'});
    assert.match(notes, /<h4>Runbook<\/h4>.*<strong>Read<\/strong>.*href="https:\/\/example.org"/);
    assert.doesNotMatch(notes, /<img/);
});

test('timeseries keeps writer-local steps on separately labeled curves', () => {
    const charts = new Map();
    const shared = {...run, writers: {a: {label: 'Alpha'}, b: {label: 'Beta'}}, history: [
        {_writer: 'a', _step: 0, loss: 1}, {_writer: 'b', _step: 0, loss: 100},
        {_writer: 'a', _step: 1, loss: 0.5}, {_writer: 'b', _step: 1, loss: 90},
    ]};
    const html = renderWidget({type: 'timeseries', id: 'loss', keys: ['loss']},
        data, shared, null, charts);
    assert.match(html, /loss \/ Alpha/);
    assert.match(html, /loss \/ Beta/);
    assert.deepEqual(charts.get('loss').series.map(line => line.points.map(p => p.y)),
        [[1, 0.5], [100, 90]]);
});

test('receipts map to recorded step, timestamp, runtime, and custom metric axes', () => {
    for (const [axis, x] of [['_step', 8], ['_runtime', 10], ['tokens', 80],
        ['_timestamp', Date.parse(receipt.applied_at_utc) / 1000]]) {
        assert.equal(knobMarkers(run, axis)[0].x, x);
    }
    assert.deepEqual(knobMarkers(run, '_step', [{...receipt, status:'rejected'}]), []);
    assert.deepEqual(knobMarkers(run, '_step', [{...receipt, applied_at_step:null}]), []);
});

test('group limits and hidden curves exclude receipts from the chart domain', () => {
    const shown = {...run, key: 'a', group: 'shown'};
    const hidden = {...run, key: 'b', group: 'hidden'};
    const excluded = {...run, key: 'c', group: 'excluded',
        knobEvents: [{...receipt, applied_at_step: 100000}]};
    const runs = [shown, hidden, excluded];
    const groups = groupRuns(runs, 'run:group').slice(0, 2);
    const visible = visibleChartRuns(groups, [{groupKey: groups[0].key}], runs);
    assert.deepEqual(visible, [shown]);
    assert.deepEqual(visible.flatMap(item => knobMarkers(item, '_step')).map(m => m.x), [8]);
    const shared = {...shown, writers: {one: {}, two: {}}};
    const streams = groupRuns(splitRunWriters(shared), '');
    assert.deepEqual(visibleChartRuns(streams, streams.map(g => ({groupKey: g.key})), [shared]), [shared]);
});

test('live history patches a writer step without duplicating an archived row', async () => {
    const {withRecentMetrics} = await import('../web/mission-widgets.mjs');
    const base = {...run, updated_at:'2026-01-01T00:00:10Z'};
    const merged = withRecentMetrics(base, [
        {timestamp:'2026-01-01T00:00:09Z', step:1, metrics:{loss:4}},
        {timestamp:'2026-01-01T00:00:11Z', step:8, metrics:{extra:7}},
        {timestamp:'2026-01-01T00:00:12Z', step:8, metrics:{extra:5}, _writer:{id:'worker'}},
    ]);
    assert.equal(merged.history.length, 3);
    assert.equal(merged.history[1].loss, 0.3);
    assert.equal(merged.history[1].extra, 7);
    assert.equal(merged.history[2]._writer, 'worker');
    assert.equal(base.history[1].extra, undefined);
});
