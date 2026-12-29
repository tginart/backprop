/**
 * Purpose: Check dashboard replay and deterministic revision selection.
 * Input: Synthetic events from two projects in mixed order.
 * Output: Assertions for history, missing pins, and the selected snapshot.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {normalizeEvents} from '../web/model.mjs';
import {selectDashboard} from '../web/dashboards.mjs';

const SCHEMA = 'rounds@v1';
const OLD = 'sha256-' + 'a'.repeat(64);
const NEW = 'sha256-' + 'b'.repeat(64);

function event(id, type, payload, run = 'run') {
    return {event_id: String(id), entity: 'team', project: 'demo', run_id: run,
        type, payload, timestamp: new Date(id * 1000).toISOString()};
}

function register(id, revision, schema = SCHEMA, dataFile = 'report.json') {
    return event(id, 'dashboard_register', {
        schema, revision, data_file: dataFile, template: {sha256: revision.slice(7)},
    }, '__project__');
}

test('replay preserves scope and never turns registrations into runs', () => {
    const first = register(1, OLD);
    const second = register(2, NEW);
    const model = normalizeEvents([
        second, {...register(4, NEW), entity: 'other'}, first, first, event(3, 'run_start', {}),
    ]);
    assert.deepEqual(model.issues, []);
    assert.deepEqual(model.runs.map(run => run.id), ['run']);
    const dashboard = model.dashboards.get('team/demo').get(SCHEMA);
    assert.deepEqual([...dashboard.revisions.keys()], [OLD, NEW]);
    assert.equal(dashboard.latest, NEW);
    assert.equal(model.dashboards.get('other/demo').get(SCHEMA).revisions.size, 1);
});

test('a preview overrides the pin without changing the run or the data', () => {
    const model = normalizeEvents([
        register(1, OLD), event(2, 'dashboard_pin', {schema: SCHEMA, revision: OLD}),
        event(3, 'file', {name: 'report.json', file: {path: 'before'}}),
        register(4, NEW), event(5, 'file', {name: 'report.json', file: {path: 'after'}}),
    ]);
    const [run] = model.runs;
    const project = model.dashboards.get('team/demo');
    const preview = selectDashboard(run, project, SCHEMA, NEW);
    assert.equal(preview.revision, NEW);
    assert.equal(preview.file.path, 'after');
    assert.equal(selectDashboard(run, project).revision, OLD);
    assert.equal(selectDashboard({...run, dashboardPins: undefined}, project).revision, NEW);
});

test('a missing pin waits for the exact revision and ignores incompatible files', () => {
    const model = normalizeEvents([
        register(1, NEW, 'other@v2', 'other.json'), register(2, NEW),
        event(3, 'dashboard_pin', {schema: SCHEMA, revision: OLD}),
        event(4, 'file', {name: 'report.json', file: {path: 'report'}}),
    ]);
    const project = model.dashboards.get('team/demo');
    const [run] = model.runs;
    const missing = selectDashboard(run, project);
    assert.equal(missing.dashboard.schema, SCHEMA);
    assert.equal(missing.template, undefined);
    assert.equal(selectDashboard(run, project, 'other@v2').file, undefined);
    assert.equal(selectDashboard(run, new Map()), null);
});

test('invalid descriptors or conflicting data paths cannot replace a registration', () => {
    const invalid = register(2, NEW);
    invalid.payload.template.sha256 = OLD.slice(7);
    const model = normalizeEvents([
        register(1, OLD), invalid, register(3, NEW, SCHEMA, 'unexpected.json'),
    ]);
    assert.equal(model.issues.length, 2);
    assert.equal(model.dashboards.get('team/demo').get(SCHEMA).latest, OLD);
});
