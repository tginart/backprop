/**
 * Purpose: Index run-owned ATIF documents and reconstruct live journal parts.
 * Input: Normalized run manifests, trajectory events, and a verified file reader.
 * Output: Small rollout summaries or one validated transcript in recorded order.
 */

const MAX_PART_READS = 8;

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
            index.set(id, {id, stepCount: file.trajectory_step_count,
                metadata: artifact.metadata?.trajectory || artifact.metadata || {},
                file, loggedAt: Date.parse(artifact.timestamp), finished: true, label: artifact.metadata?.trajectory?.rollout_id || artifact.name});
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
                rollout.loggedAt = Date.parse(part.timestamp);
                break;
            case 'step':
                rollout.steps.push(part);
                rollout.stepCount = Math.max(rollout.stepCount ?? 0, part.step_id);
                break;
            case 'observation': rollout.results.push(part); break;
            case 'finish':
                rollout.file = part.file;
                rollout.finished = true;
                rollout.stepCount = part.step_count ?? rollout.stepCount;
                if (part.reward != null) rollout.metadata.reward = part.reward;
                break;
        }
    }
    for (const rollout of index.values()) {
        if (!rollout.finished && rollout.header) rollout.stepCount ??= 0;
    }
    return index;
}

/** Purpose: Fetch only the selected rollout with bounded concurrent file reads.
 * Input: Its index entry and an authenticated JSON reader.
 * Output: An independent ATIF document. Cached parts stay immutable.
 */
export async function loadTrajectory(rollout, read, {onPreview, signal} = {}) {
    if (rollout.file) {
        const [doc, {validateTrajectory}] = await Promise.all([read(rollout.file), import('./atif.mjs')]);
        signal?.throwIfAborted();
        validateTrajectory(doc);
        return doc;
    }
    if (!rollout.header) throw Error('The start record has not arrived yet.');
    const steps = rollout.steps.toSorted((a, b) => a.step_id - b.step_id);
    const results = rollout.results.toSorted((a, b) => a.result_index - b.result_index);
    const doc = {steps:[]};
    const preview = onPreview && steps.length > MAX_PART_READS
        && steps.slice(0, MAX_PART_READS).every((part, i) => part.step_id === i + 1);
    const end = preview ? MAX_PART_READS : steps.length;
    const [{validateTrajectory}] = await Promise.all([
        import('./atif.mjs'),
        appendParts(doc, rollout.header, steps.slice(0, end),
            preview ? results.filter(part => part.step_id <= end) : results, read, signal),
    ]);
    if (preview) {
        validateTrajectory(doc, {live:true});
        onPreview({...doc, steps:doc.steps.slice()});
        await appendParts(doc, null, steps.slice(end), results.filter(part => part.step_id > end), read, signal);
    }
    validateTrajectory(doc, {live: true});
    return doc;
}

/** Purpose: Fetch a set of live steps and attach their recorded observations.
 * Input: The document, optional header, ordered parts, reader and abort signal.
 * Output: A longer transcript. Each free worker takes the next file immediately.
 */
async function appendParts(doc, header, steps, results, read, signal) {
    const files = [...(header ? [header] : []), ...steps.map(p => p.file), ...results.map(p => p.file)];
    const bodies = new Array(files.length);
    let next = 0;
    async function worker() {
        while (next < files.length) {
            signal?.throwIfAborted();
            const index = next++;
            bodies[index] = await read(files[index]);
        }
    }
    try {
        await Promise.all(Array.from({length:Math.min(MAX_PART_READS, files.length)}, worker));
    } finally {
        next = files.length;
    }
    signal?.throwIfAborted();
    if (header) Object.assign(doc, bodies[0], {steps:[]});
    const offset = header ? 1 : 0;
    for (let i = 0; i < steps.length; i++) doc.steps.push(structuredClone(bodies[offset + i]));
    for (const [i, part] of results.entries()) {
        const step = doc.steps[part.step_id - 1];
        if (!step) throw Error(`Observation is waiting for step ${part.step_id}.`);
        step.observation ??= {results: []};
        step.observation.results.push(bodies[offset + steps.length + i]);
    }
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
