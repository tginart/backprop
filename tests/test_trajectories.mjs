/** Verify ATIF file discovery, partial journal replay, and call-ID matching. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeEvents} from '../web/model.mjs';
import {indexTrajectories, loadTrajectory, matchCalls} from '../web/trajectories.mjs';
import {createTrajectoryViewer} from '../web/trajectory-view.mjs';
import {queryRollouts} from '../web/trajectory-browser.mjs';

import {validateTrajectory} from '../web/atif.mjs';

const header = {schema_version: 'ATIF-v1.8', agent: {name: 'counter', version: '1'}};
const calls = ['a','b','c'].map(id => ({tool_call_id: id, function_name: 'get', arguments: {id}}));
const step = {step_id: 1, source: 'agent', message: '', tool_calls: calls};
const results = [{source_call_id: 'b', content: ''}, {content: 'unbound'}, {source_call_id: 'a', content: '3'}];
const doc = {...header, steps: [{...step, observation: {results}}]};

test('trajectory filters combine before pagination and numeric sorts keep absent values last', () => {
    const rows = Array.from({length:70}, (_, i) => ({id:String(i), label:`sample-${i}`,
        finished:i % 2 === 0, loggedAt:i, metadata:{reward:i, sample_index:i, training_step:i,
            batch_id:i < 10 ? 'a' : 'b', prompt_group_id:'stock'}}));
    rows.push({id:'missing', label:'unknown', metadata:{}, finished:true});
    const result = queryRollouts(rows, {status:'finished', batch:'b', group:'stock', query:'sample', sort:'reward-high', page:1});
    assert.equal(result.count, 30);
    assert.deepEqual(result.rows.map(r=>r.metadata.reward), [18,16,14,12,10]);
    for (const sort of ['reward-low','reward-high','training','newest','sample']) {
        assert.equal(queryRollouts(rows, {sort, page:99}).rows.at(-1).id, 'missing');
    }
    assert.equal(queryRollouts(rows, {sort:'newest'}).rows[0].id, '69');
    assert.equal(queryRollouts(rows, {batch:'No batch'}).rows[0].id, 'missing');
    assert.equal(queryRollouts(rows, {query:'absent'}).count, 0);
    assert.equal(queryRollouts(rows, {sort:'name'}).rows[2].id, '2');
});

test('a run renders a browser or an individual transcript, including missing deep links', () => {
    const run = {key:'key', id:'run', name:'Inventory', project:'test', artifacts:[], trajectoryParts:[
        {kind:'start', rollout_id:'<alpha>', metadata:{batch_id:'batch'}},
    ]};
    const viewer = createTrajectoryViewer({});
    const list = viewer.render(run);
    assert.match(list, /Search trajectories/);
    assert.match(list, /data-select-rollout="&lt;alpha&gt;"/);
    assert.doesNotMatch(list, /class="traj-reader"/);
    for (const id of ['<alpha>', 'missing']) {
        const detail = viewer.render(run, id);
        assert.match(detail, /Back to trajectories/);
        assert.doesNotMatch(detail, /data-traj-filter|<alpha>/);
    }
});

test('training iterations and transcript lengths are independent within each run', () => {
    const entries = [
        ['r1', 'shared', 0, 12], ['r1', 'empty', 0, 0], ['r1', 'short', 0, 2],
        ['r1', 'later', 10, 1], ['r2', 'shared', 0, 1],
    ];
    const base = {project:'test', timestamp:'2026-04-18T00:00:00Z'};
    const events = entries.flatMap(([run_id, rollout_id, training_step, length]) => {
        const parts = [{kind:'start', metadata:{training_step}, file:'header'}];
        for (let i = 1; i <= length; i++) parts.push({kind:'step', step_id:i});
        return parts.map((part, i) => ({...base, run_id, type:'trajectory',
            event_id:`${run_id}/${rollout_id}/${i}`, payload:{rollout_id, ...part}}));
    });
    events.push({...base, run_id:'r1', type:'artifact', event_id:'old', payload:{
        name:'old', files:[{name:'trajectory.json'}], metadata:{training_step:0},
    }});
    const {runs} = normalizeEvents(events);
    const rows = id => [...indexTrajectories(runs.find(run => run.id === id)).values()];
    assert.deepEqual(rows('r2').map(r => [r.id, r.stepCount]), [['shared', 1]]);
    for (const [sort, lengths] of [['steps-low', [0, 2, 12]], ['steps-high', [12, 2, 0]]]) {
        const result = queryRollouts(rows('r1'), {trainingStep:'0', sort});
        assert.deepEqual(result.rows.map(r => r.stepCount), [...lengths, undefined]);
    }
    const filter = {trainingStep:'0', minSteps:'2', maxSteps:'2'};
    assert.deepEqual(queryRollouts(rows('r1'), filter).rows.map(r => r.id), ['short']);
    assert.deepEqual(queryRollouts(rows('r1'), {maxSteps:'0'}).rows.map(r => r.id), ['empty']);
    assert.equal(queryRollouts(rows('r1'), {sort:'training'}).rows[0].id, 'later');
    assert.equal(queryRollouts(rows('r1'), {sort:'training-first'}).rows.at(-1).id, 'later');
});

test('parallel results keep their call IDs, including empty and pending outputs', () => {
    const {calls, observations} = matchCalls(doc.steps[0]);
    assert.deepEqual(calls.map(c => c.results.map(r => r.content)), [['3'], [''], []]);
    assert.deepEqual(observations, [results[1]]);
});

test('a partial journal uses recorded step IDs and the final step count', () => {
    const step = {kind:'step', rollout_id:'sample', step_id:5};
    const finish = {kind:'finish', rollout_id:'sample', step_count:8, file:'transcript'};
    for (const [parts, count] of [[[step], 5], [[finish], 8], [[finish, step], 8]]) {
        const row = indexTrajectories({artifacts:[], trajectoryParts:parts}).get('sample');
        assert.equal(row.stepCount, count);
    }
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
    assert.equal(index.get('live').stepCount, 1);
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

test('a long live transcript exposes its validated prefix before later reads finish', async () => {
    const steps = Array.from({length:20}, (_, i) => ({step_id:i+1, file:{...step, step_id:i+1}}));
    const result = {source_call_id:'b', content:'recorded'};
    const results = [3, 19].map((step_id, i) => ({step_id, result_index:i, file:result}));
    const blocked = Promise.withResolvers(), release = Promise.withResolvers();
    let preview, active = 0, peak = 0, reads = 0;
    const read = async file => {
        reads++;
        peak = Math.max(peak, ++active);
        if (file === steps.at(-1).file) { blocked.resolve(); await release.promise; }
        await Promise.resolve();
        active--;
        return file;
    };
    const loading = loadTrajectory({header, steps, results}, read, {onPreview:doc => { preview = doc; }});
    await blocked.promise;
    assert.equal(preview.steps.length, 8);
    assert.deepEqual(preview.steps[2].observation.results, [result]);
    release.resolve();
    const complete = await loading;
    assert.equal(complete.steps.length, steps.length);
    assert.deepEqual(complete.steps[18].observation.results, [result]);
    assert.equal(preview.steps.length, 8);
    assert.equal(reads, 1 + steps.length + results.length);
    assert(peak <= 8);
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
