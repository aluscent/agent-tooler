// The renderer experiment has a stricter protocol than a general agent run.
// Keep only evidence needed for replay. Tool output and commands stay private.
import { createHash } from 'node:crypto';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const ordinary = new Set(['agent_message', 'reasoning', 'plan_update', 'todo_list', 'context_compaction']);
const phases = new Set(['item.attempted', 'item.started', 'item.updated', 'item.completed']);
const count = n => Number.isSafeInteger(n) && n >= 0;
const money = n => Number.isFinite(n) && n >= 0;

export function meter(usage) {
  const { input_tokens: input, output_tokens: output, cached_input_tokens: cached } = usage ?? {};
  return {
    total: count(input) && count(output) ? input + output : null,
    uncached: count(input) && count(cached) && cached <= input ? input - cached : null,
  };
}

function evidence(event, expected) {
  const item = event.item ?? {};
  const data = item.result;
  const parts = data?.content;
  const usable = Array.isArray(parts) && parts.length > 0 &&
    parts.every(p => p?.type === 'text' && typeof p.text === 'string');
  const text = usable ? parts.map(p => p.text).join('') : null;
  const query = item.arguments?.query;
  const category = item.type === 'mcp_tool_call'
    ? (item.server === 'codegraph' ? 'codegraph' : 'other_mcp') : item.type ?? 'unknown';
  return {
    phase: event.type, id: item.id ?? null, category,
    server: item.server ?? null, name: item.tool ?? item.type ?? null, status: item.status ?? null,
    error: !!(event.error || item.error || item.isError || item.is_error ||
      data?.error || data?.isError || data?.is_error || ['failed', 'cancelled', 'canceled'].includes(item.status)),
    hasArguments: item.arguments != null,
    query: query === expected ? query : null,
    exact: query === expected && Object.keys(item.arguments).length === 1,
    chars: text?.length ?? null, digest: text?.trim() ? hash(text) : null,
    noMatch: !!text && /^\s*No (?:relevant code found|results found|files indexed|matches found)\b/i.test(text),
  };
}

// A no-match result is a legitimate retrieval miss. It provided no context
// for this controlled comparison. It is still a paid attempt.
export function classify(steps) {
  const items = new Map();
  let first;
  const violations = new Set();
  for (const step of steps) {
    if (!step || typeof step !== 'object') { violations.add('missing tool evidence'); continue; }
    if (!step.id || typeof step.id !== 'string' || !phases.has(step.phase)) violations.add('missing tool identity');
    let call = items.get(step.id);
    if (!call) {
      call = { first: step, failed: false };
      items.set(step.id, call);
      first ??= call;
    }
    if (step.category !== 'codegraph' || step.server !== 'codegraph' ||
        step.name !== (call === first ? 'codegraph_explore' : 'codegraph_node')) violations.add('unexpected tool');
    if (call.completed || step.name !== call.first.name || step.server !== call.first.server ||
        step.category !== call.first.category) violations.add('inconsistent tool lifecycle');
    if (call !== first && !first.completed) violations.add('premature follow-up');
    if (call === first && step.hasArguments && !step.exact) call.badArguments = true;
    if (step.error) call.failed = true;
    if (step.phase === 'item.completed') call.completed = step;
  }
  const calls = [...items.values()];
  const response = first?.completed;
  const valid = call => !call.failed && call.completed?.status === 'completed' &&
    count(call.completed.chars) && call.completed.chars > 0 && !!call.completed.digest;
  const exposure = !first ? 'missing' : first.first.category !== 'codegraph' ||
      first.first.name !== 'codegraph_explore' || first.badArguments || !response?.exact ? 'wrong or incomplete Explore'
    : !valid(first) ? 'failed or empty Explore' : response.noMatch ? 'no match' : 'valid';
  if (exposure !== 'valid') violations.add(exposure);
  if (calls.slice(1).some(call => !valid(call))) violations.add('failed or incomplete follow-up');
  return {
    exposure, protocol: violations.size ? 'invalid' : 'valid', violations: [...violations],
    firstResponse: exposure === 'valid' ? response.digest : null,
    calls: { attempted: calls.length, succeeded: calls.filter(valid).length },
    toolChars: calls.every(c => count(c.completed?.chars)) ? calls.reduce((n, c) => n + c.completed.chars, 0) : null,
  };
}

export function audit(raw, expected) {
  const steps = [];
  const usageRows = [];
  const costs = [];
  let failed = false;
  let completed = 0;
  let started = 0;
  // Preserve the difference between requested flags and observed metadata.
  const runtime = { model: null, effort: null };
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { failed = true; continue; }
    if (typeof event?.type !== 'string') { failed = true; continue; }
    if (event.type === 'turn.started') started++;
    if (event.type === 'turn.completed') completed++;
    if (['error', 'turn.failed'].includes(event.type) || event.item?.type === 'error') failed = true;
    if (['turn.completed', 'turn.failed'].includes(event.type)) {
      usageRows.push(event.usage);
      costs.push(event.cost_usd ?? event.usage?.cost_usd);
    }
    for (const [k, value] of [['model', event.model], ['effort', event.reasoning_effort ?? event.model_reasoning_effort]]) {
      if (typeof value !== 'string') continue;
      if (runtime[k] && runtime[k] !== value) failed = true;
      runtime[k] = value;
    }
    if (event.type.startsWith('item.') && !ordinary.has(event.item?.type)) {
      steps.push(evidence(event, expected));
    } else if (!['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'error'].includes(event.type)
        && !ordinary.has(event.item?.type)) {
      // Unknown tool formats must not silently establish a valid exposure.
      failed = true;
    }
  }
  const usage = {};
  for (const field of ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'cache_write_input_tokens']) {
    const values = usageRows.map(u => u?.[field]);
    usage[field] = values.length && values.every(count) ? values.reduce((a,b) => a+b, 0) : null;
  }
  const costUSD = costs.length && costs.every(money) ? costs.reduce((a,b) => a+b, 0) : null;
  const trace = classify(steps);
  if (failed || completed !== 1 || started > 1) {
    trace.protocol = 'invalid';
    trace.violations.push('invalid or incomplete turn');
  }
  return { ...trace, steps, usage, ...meter(usage), costUSD, runtime, eventsHash: hash(raw) };
}
