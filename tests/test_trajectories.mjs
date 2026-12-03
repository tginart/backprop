/** Verify ATIF file discovery, partial journal replay, and call-ID matching. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeEvents} from '../web/model.mjs';
import {indexTrajectories, loadTrajectory, matchCalls} from '../web/trajectories.mjs';

import {validateTrajectory} from '../web/atif.mjs';

const header = {schema_version: 'ATIF-v1.8', agent: {name: 'counter', version: '1'}};
const calls = ['a','b','c'].map(id => ({tool_call_id: id, function_name: 'get', arguments: {id}}));
const step = {step_id: 1, source: 'agent', message: '', tool_calls: calls};
const results = [{source_call_id: 'b', content: ''}, {content: 'unbound'}, {source_call_id: 'a', content: '3'}];
const doc = {...header, steps: [{...step, observation: {results}}]};

test('parallel results keep their call IDs, including empty and pending outputs', () => {
    const {calls, observations} = matchCalls(doc.steps[0]);
    assert.deepEqual(calls.map(c => c.results.map(r => r.content)), [['3'], [''], []]);
    assert.deepEqual(observations, [results[1]]);
});

test('duplicate replay, missing metadata, lazy reads, and incremental equivalence', async () => {
    const base = {timestamp: '2026-04-18T00:00:00Z', project: 'test', run_id: 'r'};
    const journal = [
        {kind: 'start', file: 'header'}, {kind: 'step', step_id: 1, file: 'step'},
        ...results.map((_, i) => ({kind: 'observation', result_index: i, step_id: 1, file: i})),
    ].map((part, i) => ({...base, type: 'trajectory', event_id: String(i),
        payload: {rollout_id: 'live', ...part}}));
    const file = {name: 'nested/trajectory.json', path: 'blob'};
    const artifact = {...base, type: 'artifact', event_id: 'artifact',
        payload: {artifact_id: 'original', name: 'sample', version: 'v0', files: [file]}};
    const run = normalizeEvents([artifact, ...journal.toReversed(), ...journal]).runs[0];
    const index = indexTrajectories(run);
    assert.equal(index.size, 2);
    const [imported] = [...index.values()].filter(r => r.file);
    let reads = 0;
    assert.deepEqual(await loadTrajectory(imported, () => { reads++; return doc; }), doc);
    assert.equal(reads, 1);
    const parts = new Map([['header', header], ['step', step], ...results.entries()]);
    assert.deepEqual(await loadTrajectory(index.get('live'), key => parts.get(key)), doc);
    assert.equal(step.observation, undefined);
    const partial = indexTrajectories(normalizeEvents(journal.slice(0, 2)).runs[0]);
    assert.deepEqual(await loadTrajectory(partial.get('live'), key => parts.get(key)),
        {...header, steps: [step]});
});

test('raw artifacts identify malformed data before rendering', () => {
    assert.throws(() => validateTrajectory({...doc, schema_version: 'unknown'}), /schema_version/);
    assert.throws(() => validateTrajectory({...doc, steps: [{...step, tool_calls: [{}]}]}), /tool_call_id/);
    assert.throws(() => validateTrajectory({...doc, steps: [{...step, step_id: 2}]}), /step_id/);
});

test('artifact metadata edits and ID collisions preserve independently openable files', () => {
    const base = {timestamp: '2026-04-18T00:00:00Z', project: 'p', run_id: 'r'};
    const artifact = {artifact_id: 'immutable', name: 'inventory', version: 'v0',
        metadata: {trajectory: {rollout_id: 'sample'}}, files: [{name: 'trajectory.json'}]};
    const events = [
        {type: 'artifact', payload: artifact},
        {type: 'artifact_update', payload: {artifact_id: 'immutable', values: {metadata: {}}}},
    ].map((record, i) => ({...base, ...record, event_id: String(i)}));
    assert(indexTrajectories(normalizeEvents(events).runs[0]).has('sample'));
    events.push({...base, event_id: 'live', type: 'trajectory',
        payload: {kind: 'step', rollout_id: 'sample', step_id: 1, file: 'step'}});
    const index = indexTrajectories(normalizeEvents(events).runs[0]);
    assert.equal(index.size, 2);
    assert.equal(index.get('sample').steps.length, 1);
});
