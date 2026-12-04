/**
 * Purpose: Validate ATIF document structure and step-local references.
 * Input: An imported document or an assembled live prefix.
 * Output: A field-specific error for malformed producer data.
 */
import schema from './atif-schema.json' with {type: 'json'};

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
