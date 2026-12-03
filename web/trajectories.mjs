/**
 * Purpose: Index run-owned ATIF documents and reconstruct live journal parts.
 * Input: Normalized run manifests, trajectory events, and a verified file reader.
 * Output: Small rollout summaries or one validated transcript in recorded order.
 */
import schema from './atif-schema.json' with {type: 'json'};

export function isTrajectoryFile(file) {
    return typeof file?.name === 'string' && !file._backprop_external_reference
        && file.name.split('/').at(-1) === 'trajectory.json';
}

/** Purpose: Assign stable links before mutable artifact metadata edits apply.
 * Input: A run's immutable manifests and live rollout IDs.
 * Output: A run-local rollout ID on each recognized file descriptor.
 */
export function identifyTrajectoryFiles(run) {
    const used = new Set(run.trajectoryParts?.map(p => p.rollout_id));
    for (const artifact of run.artifacts) {
        const files = artifact.files.filter(isTrajectoryFile);
        for (const file of files) {
            const preferred = artifact.metadata?.trajectory?.rollout_id;
            const fallback = [artifact.artifact_id || artifact.name,
                artifact.version ?? artifact.digest, file.name].map(encodeURIComponent).join('/');
            let id = files.length === 1 && typeof preferred === 'string' && preferred ? preferred : fallback;
            if (used.has(id)) id = fallback;
            while (used.has(id)) id = 'artifact/' + id;
            file.rolloutId = id;
            used.add(id);
        }
    }
}

/** Purpose: Group immutable references without opening transcript files.
 * Input: One run's deduplicated dashboard events and artifact versions.
 * Output: A run-local map keyed by stable rollout ID.
 */
export function indexTrajectories(run) {
    const index = new Map();
    for (const artifact of run.artifacts) {
        for (const file of artifact.files.filter(isTrajectoryFile)) {
            const id = file.rolloutId;
            index.set(id, {id, metadata: artifact.metadata?.trajectory || artifact.metadata || {},
                file, finished: true, label: artifact.metadata?.trajectory?.rollout_id || artifact.name});
        }
    }
    for (const part of run.trajectoryParts || []) {
        const id = part.rollout_id;
        if (!index.has(id)) index.set(id, {id, label: id, metadata: {}, steps: [], results: []});
        const rollout = index.get(id);
        switch (part.kind) {
            case 'start':
                rollout.metadata = {...part.metadata, ...rollout.metadata};
                rollout.header = part.file;
                break;
            case 'step': rollout.steps.push(part); break;
            case 'observation': rollout.results.push(part); break;
            case 'finish':
                rollout.file = part.file;
                rollout.finished = true;
                if (part.reward != null) rollout.metadata.reward = part.reward;
                break;
        }
    }
    return index;
}

/** Purpose: Fetch only the selected rollout with bounded concurrent file reads.
 * Input: Its index entry and an authenticated JSON reader.
 * Output: An independent ATIF document. Cached parts stay immutable.
 */
export async function loadTrajectory(rollout, read) {
    if (rollout.file) {
        const doc = await read(rollout.file);
        validateTrajectory(doc);
        return doc;
    }
    if (!rollout.header) throw Error('The start record has not arrived yet.');
    const steps = rollout.steps.toSorted((a, b) => a.step_id - b.step_id);
    const results = rollout.results.toSorted((a, b) => a.result_index - b.result_index);
    const files = [rollout.header, ...steps.map(p => p.file), ...results.map(p => p.file)];
    const bodies = [];
    for (let start = 0; start < files.length; start += 8) {
        bodies.push(...await Promise.all(files.slice(start, start + 8).map(read)));
    }
    const doc = {...bodies[0], steps: structuredClone(bodies.slice(1, 1 + steps.length))};
    for (const [i, part] of results.entries()) {
        const step = doc.steps[part.step_id - 1];
        if (!step) throw Error(`Observation is waiting for step ${part.step_id}.`);
        step.observation ??= {results: []};
        step.observation.results.push(bodies[1 + steps.length + i]);
    }
    validateTrajectory(doc, {live: true});
    return doc;
}

/** Purpose: Correlate parallel calls without relying on result order.
 * Input: One validated step.
 * Output: A result list per call and the step's independent observations.
 */
export function matchCalls(step) {
    const calls = (step.tool_calls || []).map(call => ({call, results: []}));
    const byId = new Map(calls.map(row => [row.call.tool_call_id, row]));
    const observations = [];
    for (const result of step.observation?.results || []) {
        const row = byId.get(result.source_call_id);
        (row ? row.results : observations).push(result);
    }
    return {calls, observations};
}

export function validateTrajectory(doc, {live = false, path = 'trajectory'} = {}) {
    checkSchema(doc, schema, path);
    if (!live && !doc.steps.length) throw Error(`${path}.steps must contain a step`);
    for (const [i, step] of doc.steps.entries()) {
        const at = `${path}.steps[${i}]`;
        if (step.step_id !== i + 1) throw Error(`${at}.step_id must be ${i + 1}`);
        if (step.source !== 'agent') {
            for (const key of ['tool_calls','metrics','reasoning_content','reasoning_effort','model_name']) {
                if (step[key] != null) throw Error(`${at}.${key} requires an agent step`);
            }
        }
        if (step.timestamp != null && !Number.isFinite(Date.parse(step.timestamp))) throw Error(`${at}.timestamp must be ISO 8601`);
        if (step.source === 'agent' && step.llm_call_count === 0) {
            for (const key of ['metrics', 'reasoning_content']) {
                if (step[key] != null) throw Error(`${at}.${key} requires an LLM call`);
            }
        }
        if (step.source === 'user' && step.observation != null) throw Error(`${at}.observation requires an agent or system step`);
        const ids = new Set((step.tool_calls || []).map(c => c.tool_call_id));
        if (ids.size !== (step.tool_calls?.length || 0)) throw Error(`${at}.tool_calls contains a duplicate tool_call_id`);
        for (const [j, result] of (step.observation?.results || []).entries()) {
            const field = `${at}.observation.results[${j}]`;
            if (result.source_call_id != null && !ids.has(result.source_call_id)) throw Error(`${field}.source_call_id has no matching call`);
            if (result.content == null && !result.subagent_trajectory_ref?.length) throw Error(`${field} requires content or subagent_trajectory_ref`);
            for (const ref of result.subagent_trajectory_ref || []) {
                if (!ref.trajectory_id && !ref.trajectory_path) throw Error(`${field}.subagent_trajectory_ref requires trajectory_id or trajectory_path`);
            }
        }
    }
    const children = new Set();
    for (const [i, child] of (doc.subagent_trajectories || []).entries()) {
        const at = `${path}.subagent_trajectories[${i}]`;
        if (!child.trajectory_id || children.has(child.trajectory_id)) throw Error(`${at}.trajectory_id must be present and unique`);
        children.add(child.trajectory_id);
        validateTrajectory(child, {path: at});
    }
}

/** Purpose: Apply the structural keywords used in the shared ATIF schema.
 * Input: JSON data, a trusted local schema rule, and its diagnostic path.
 * Output: A field-specific error on the first structural mismatch.
 */
function checkSchema(value, rule, path) {
    if (rule.$ref) return checkSchema(value, schema.$defs[rule.$ref.split('/').at(-1)], path);
    if (rule.anyOf) {
        let first;
        for (const choice of rule.anyOf) {
            try { return checkSchema(value, choice, path); }
            catch (error) { first ??= error; }
        }
        throw first;
    }
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const types = [rule.type].flat();
    if (rule.type && !types.includes(type) && !(types.includes('integer') && Number.isInteger(value))) {
        throw Error(`${path} must be ${types.join(' or ')}`);
    }
    if ('const' in rule && value !== rule.const) throw Error(`${path} must be ${rule.const}`);
    if (rule.enum && !rule.enum.includes(value)) throw Error(`${path} must be one of ${rule.enum.join(', ')}`);
    if (rule.minimum != null && value != null && value < rule.minimum) throw Error(`${path} must be at least ${rule.minimum}`);
    if (type === 'object') {
        for (const key of rule.required || []) {
            if (!Object.hasOwn(value, key)) throw Error(`${path}.${key} is required`);
        }
        for (const [key, child] of Object.entries(rule.properties || {})) {
            if (Object.hasOwn(value, key)) checkSchema(value[key], child, `${path}.${key}`);
        }
    }
    if (type === 'array' && rule.items) {
        value.forEach((item, i) => checkSchema(item, rule.items, `${path}[${i}]`));
    }
}
