// Report spend and patch outcomes for every observation. Only a complete,
// verified set of triples can support the renderer comparison.
import { readFileSync as read, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { classify, meter } from './history-protocol.mjs';
import { arms, benchmarkIdentity, digest, plan, readManifest, tasks } from './history-manifest.mjs';

const amount = n => Number.isFinite(n) && n >= 0;
function sum(rows, get) {
  return rows.reduce((v, r) => {
    const n = get(r);
    return amount(n) ? v + n : v;
  }, 0);
}
function totals(rows) {
  const available = (get) => rows.length && rows.every(r => amount(get(r))) ? sum(rows, get) : null;
  return {
    runs: rows.length, graded: rows.filter(r => typeof r.correct === 'boolean').length,
    correct: rows.filter(r => r.correct === true).length,
    invalid: rows.filter(r => r.protocol === 'invalid').length,
    total: sum(rows, r => meter(r.usage).total ?? r.total),
    unmetered: rows.filter(r => meter(r.usage).total == null).length,
    uncached: available(r => meter(r.usage).uncached),
    input: available(r => r.usage?.input_tokens), cached: available(r => r.usage?.cached_input_tokens),
    output: available(r => r.usage?.output_tokens), ms: available(r => r.ms),
    calls: available(r => r.calls?.attempted), toolChars: available(r => r.toolChars),
    costUSD: available(r => r.costUSD), knownCostUSD: sum(rows, r => r.costUSD),
    unknownCostRuns: rows.filter(r => !amount(r.costUSD)).length,
  };
}

export function eligible(row, manifest) {
  const task = plan[row.i];
  if (!manifest || !task || row.id !== task.id || row.arm !== task.arm || row.batch !== digest(manifest) ||
      row.stable !== true || row.settingsMatch !== true || row.guard !== manifest.profile?.guard ||
      !row.variant || !manifest.variants?.[row.arm] || digest(row.variant) !== digest(manifest.variants[row.arm]) ||
      row.verified !== true || !row.eventsHash || !Array.isArray(row.steps) || !row.runtime ||
      (row.runtime.model && row.runtime.model !== manifest.profile.model) ||
      (row.runtime.effort && row.runtime.effort !== manifest.profile.effort)) return false;
  const trace = classify(row.steps);
  const usage = meter(row.usage);
  return row.protocol === 'valid' && row.exposure === 'valid' && trace.protocol === 'valid' &&
    row.steps.filter(s => s.name === 'codegraph_explore' && s.hasArguments).every(s => s.query === task.query) &&
    row.firstResponse === trace.firstResponse && row.toolChars === trace.toolChars &&
    row.calls?.attempted === trace.calls.attempted && row.calls?.succeeded === trace.calls.succeeded &&
    row.exit === 0 && row.success === true && row.control === 'failed assertion' &&
    typeof row.correct === 'boolean' && row.correct === (row.outcome === 'pass') &&
    usage.uncached != null && usage.uncached === row.uncached && usage.total === row.total &&
    amount(row.ms) && !row.guard;
}

export function summarize(rows, manifest) {
  const current = !!manifest && manifest.benchmark === benchmarkIdentity();
  const byArm = Object.fromEntries(Object.values(arms).map(arm => [arm, totals(rows.filter(r => r.arm === arm))]));
  const observations = rows.map(r => ({
    id: r.id, arm: r.arm, total: meter(r.usage).total ?? r.total ?? null, correct: r.correct ?? null,
    exposure: r.exposure ?? 'unverified', protocol: r.protocol ?? 'unverified',
    violations: r.violations ?? [], eligible: !!current && eligible(r, manifest),
  }));
  const complete = rows.length === plan.length && new Set(rows.map(r => r.i)).size === plan.length;
  const matched = complete && observations.every(r => r.eligible);
  const result = {
    status: matched ? 'matched' : !current || rows.some(r => r.batch !== digest(manifest) || !r.verified || !r.protocol) ? 'unverified' : 'excluded',
    spend: totals(rows), byArm, observations, comparison: null,
  };
  if (matched) {
    const byTask = Object.fromEntries(tasks.map(([id]) => [id, Object.fromEntries(rows.filter(r => r.id === id)
      .map(r => [r.arm, { total:r.total, uncached:r.uncached, calls:r.calls.attempted,
        correct:r.correct, firstResponse:r.firstResponse }]))]));
    const same = Object.values(byTask).filter(t => t.baseline.firstResponse === t.adaptive.firstResponse).length;
    result.comparison = { summary: byArm, same, byTask };
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dir = resolve(process.argv[2]);
  const path = join(dir, 'graded.json');
  const rows = existsSync(path) ? JSON.parse(read(path)) : [];
  // Also surface later slices and aborted runs before (re)grading.
  for (const { id, arm } of plan) {
    const file = join(dir, id + '-' + arm, 'metrics.json');
    if (!existsSync(file)) continue;
    const run = JSON.parse(read(file));
    const i = rows.findIndex(r => r.id === id && r.arm === arm);
    if (i < 0) rows.push(run);
    else if (run.eventsHash && rows[i].metricsHash !== digest(run)) rows[i] = run;
  }
  let manifest;
  try { manifest = readManifest(dir); } catch { manifest = null; }
  const result = summarize(rows, manifest);
  console.log(JSON.stringify(result, null, 2));
  if (!result.comparison) process.exitCode = 1;
}
