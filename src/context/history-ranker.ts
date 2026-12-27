/**
 * Small, per-project co-edit ranker. Reads committed path metadata only.
 * Models predict which file to examine next. They never authorize source cuts.
 */
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

const WINDOW = 500;
const MAX_FILES = 10;
const MAX_NEIGHBORS = 12;
const MAX_PROJECTS = 4;
const MAX_SEEDS = 8;
const CACHE = new Map<string, { head: string; snapshot: Promise<Snapshot> }>();

export type HistoryMode = 'observe' | 'history' | 'adaptive';
export type HistoryChange = { files: string[]; modified: string[] };
export interface HistoryReport {
  mode: HistoryMode;
  commits: number;
  examples: number;
  validation: number;
  localWeight: number;
  gain: number | null;
  reranked: number;
  suggestions: string[];
}

// Reproduce with scripts/benchmarks/explore-answers/fit-history.py.
// Anchor-only, project-balanced training on the earlier windows of five projects.
// Input order is defined in features(). No repository names are parameters.
const GLOBAL = [-0.5190818, 0.6870217, 0.8320611, 1.3841979, 0.8010261, -0.6834712,
  0.986691, 1.541231, 1.9935064, 2.9778859, 1.4171259];
const TEST = /(?:^|[/._-])(?:__tests__|tests?|specs?|suites?)(?:[/._-]|$)|(?:test|tests|spec|suite)\.\w+$/i;
const SKIP = /(?:^|\/)(?:dist|build|target|node_modules|vendor|generated|third[_-]?party|__snapshots__)\//i;
const CODE = /\.(?:[cm]?[jt]sx?|scala|java|py|go|rs|kt[s]?|swift|cpp|cc|c|h|hpp|cs|rb|php|vue|svelte|dart|ex|exs|lua|sql|sh|m|mm|pl|zig|hs|clj|r|fs|sol|jl|groovy|pas)$/i;
// Keep this partition identical to the lab's numeric corpus.
const family = (ext: string) => {
  if (/^(?:[jt]sx?|svelte|vue|[cm]js)$/.test(ext)) return 'web';
  if (/^(?:java|scala|kt)$/.test(ext)) return 'jvm';
  return ext === 'py' ? 'py' : 'other';
};

function eligible(file: string): boolean {
  return file.length <= 512 && CODE.test(file) && !SKIP.test(file)
    && !/(?:^|\/)\.{1,2}(?:\/|$)|^\/|[\\:\x00-\x1f\x7f\uFFFD]|[.](?:min|bundle|d)[.][jt]s$/.test(file);
}

/** Raw -z keeps tabs, spaces and newlines unambiguous. Large changes age the
 * recency clock but create no links. A deletion is never a recommendation. */
export function parseChanges(raw: string): HistoryChange[] {
  const tokens = raw.split('\0');
  const changes: HistoryChange[] = [];
  let current: HistoryChange | undefined;
  let paths = 0;
  let code = 0;
  for (let i = 0; i < tokens.length; i++) {
    const field = tokens[i]!.trimStart();
    if (!field) continue;
    if (/^![a-f0-9]{40,64}$/.test(field)) {
      current = { files: [], modified: [] };
      changes.push(current);
      paths = code = 0;
      continue;
    }
    const meta = /^:(\d{6}) (\d{6}) \w+ \w+ ([AMDT])$/.exec(field);
    const file = tokens[++i];
    if (!meta || !file || !current) throw new Error('Unrecognized Git record');
    if (++paths > 20) { current.files.length = current.modified.length = 0; continue; }
    if (!eligible(file) || !meta[2]!.startsWith('100')) continue;
    if (++code > MAX_FILES) { current.files.length = current.modified.length = 0; continue; }
    if (meta[3] === 'A' || meta[3] === 'M') current.files.push(file);
    if (meta[3] === 'M') current.modified.push(file);
  }
  return changes.reverse();
}

function describe(file: string) {
  const slash = file.lastIndexOf('/');
  const suffix = file.lastIndexOf('.');
  const name = file.slice(slash + 1, suffix).slice(0, 128);
  const ext = file.slice(suffix + 1).toLowerCase();
  const parts = name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase().split(/[^a-z]+/).filter(t => t.length > 1);
  return { dir: file.slice(0, slash + 1), ext, family: family(ext), terms: new Set(parts), test: TEST.test(file) };
}

class History {
  step = 0;
  readonly stats = new Map<string, { hits: number; last: number; info: ReturnType<typeof describe>; links: Map<string, number> }>();
  readonly recent = new Set<string>();

  learn(files: string[]): void {
    for (const f of files) {
      let rec = this.stats.get(f);
      if (!rec) {
        rec = { hits: 0, last: 0, links: new Map(), info: describe(f) };
        this.stats.set(f, rec);
      }
      rec.hits++;
      rec.last = this.step;
      for (const g of files) if (f !== g) rec.links.set(g, (rec.links.get(g) ?? 0) + 1);
      this.recent.delete(f);
      this.recent.add(f);
      if (this.recent.size > 24) this.recent.delete(this.recent.values().next().value!);
    }
    this.step++;
  }

  neighbors(seed: string): string[] {
    const s = this.stats.get(seed);
    return s ? [...s.links].sort((a, b) => b[1] - a[1]).slice(0, MAX_NEIGHBORS).map(([f]) => f) : [];
  }

  features(seed: string, file: string): number[] {
    const a = this.stats.get(seed)!;
    const b = this.stats.get(file)!;
    const together = a.links.get(file) ?? 0;
    let shared = 0;
    for (const t of a.info.terms) if (b.info.terms.has(t)) shared++;
    return [
      +b.info.test, +(a.info.dir === b.info.dir), +(a.info.test !== b.info.test),
      shared / Math.max(1, a.info.terms.size + b.info.terms.size - shared),
      +(a.info.ext === b.info.ext), +(a.info.family === b.info.family),
      Math.min(1, Math.log1p(b.hits) / 5), 1 / (1 + (this.step - b.last) / 100),
      Math.min(1, Math.log1p(together) / 3), together / (3 + a.hits), together / (3 + b.hits),
    ];
  }
}

interface Example { x: number[][]; y: boolean[]; positives: number }
const dot = (x: number[], w: number[]) => x.reduce((s, v, j) => s + v * w[j]!, 0);

/** Fit a small listwise model with regularization toward the shared weights. */
function fit(rows: Example[]): number[] {
  const weights = [...GLOBAL];
  for (let epoch = 0; epoch < 24; epoch++) {
    const grad = weights.map((v, j) => 0.02 * (v - GLOBAL[j]!));
    for (const { x, y, positives } of rows) {
      const scores = x.map(f => dot(f, weights));
      const max = Math.max(...scores);
      const exp = scores.map(s => Math.exp(s - max));
      const sum = exp.reduce((a, b) => a + b, 0);
      x.forEach((f, i) => {
        const err = (exp[i]! / sum - (y[i] ? 1 / positives : 0)) / rows.length;
        for (let j = 0; j < grad.length; j++) grad[j]! += f[j]! * err;
      });
    }
    for (let j = 0; j < weights.length; j++) weights[j]! -= 1.5 * grad[j]!;
  }
  return weights;
}

function recall(rows: Example[], weights: number[]): number {
  return rows.reduce((acc, r) => {
    const scores = r.x.map((f, i) => ({ index: i, score: dot(f, weights) }));
    const found = scores.sort((a, b) => b.score - a.score).slice(0, 5).filter(e => r.y[e.index]).length;
    return acc + found / r.positives;
  }, 0) / rows.length;
}

interface Snapshot { history: History; rows: Example[]; model?: ReturnType<typeof calibrate> }

/** Features and the candidate pool are frozen BEFORE observing the next commit.
 * One example per change, with no positives injected into the candidate pool. */
export function replayHistory(changes: HistoryChange[]): Snapshot {
  const history = new History();
  const rows: Example[] = [];
  for (const { files, modified } of changes.slice(-WINDOW)) {
    if (modified.length >= 2 && modified.length <= 8) {
      const seed = modified[history.step % modified.length]!;
      if (history.stats.has(seed)) {
        const choices = [...new Set([...history.neighbors(seed), ...history.recent])].filter(f => f !== seed);
        const y = choices.map(f => modified.includes(f));
        const positives = y.filter(Boolean).length;
        if (positives && choices.length > 5) rows.push({ x: choices.map(f => history.features(seed, f)), y, positives });
      }
    }
    history.learn(files);
  }
  return { history, rows };
}

export function calibrate(rows: Example[]) {
  const fallback = { weights: GLOBAL, localWeight: 0, validation: 0, gain: null as number | null };
  if (rows.length < 80) return fallback;
  const validation = Math.floor(rows.length / 4);
  const train = rows.slice(0, -validation);
  const later = rows.slice(-validation);
  const localWeight = train.length / (train.length + 100);
  const weights = fit(train).map((w, j) => GLOBAL[j]! + localWeight * (w - GLOBAL[j]!));
  const gain = recall(later, weights) - recall(later, GLOBAL);
  // Keep the exact tested coefficients. No refit on the validation examples.
  return gain > 0.02 ? { weights, localWeight, validation, gain } : { ...fallback, validation, gain };
}

async function git(root: string, args: string[]): Promise<string> {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
  // An inherited pre-commit environment must not redirect a different project's query.
  for (const k of Object.keys(env)) if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(k)) delete (env as NodeJS.ProcessEnv)[k];
  return new Promise<string>((resolveOutput, reject) => {
    execFile('git', ['--no-pager', '-c', 'core.fsmonitor=false', ...args], {
      cwd: root, env, timeout: 1500, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', windowsHide: true,
    }, (error, stdout) => error ? reject(error) : resolveOutput(stdout));
  });
}

async function load(root: string): Promise<Snapshot | undefined> {
  const key = await realpath(root);
  // Never mine the parent repository of an indexed subdirectory.
  const revision = (await git(key, ['rev-parse', '--show-toplevel', '--verify', 'HEAD'])).trimEnd();
  const split = revision.lastIndexOf('\n');
  const head = revision.slice(split + 1);
  if (split < 0 || !/^[0-9a-f]{40,64}$/.test(head) || resolve(revision.slice(0, split).trimEnd()) !== resolve(key)) return;
  const previous = CACHE.get(key);
  if (previous?.head === head) return previous.snapshot;
  const snapshot = git(key, ['log', '--no-show-signature', '--first-parent', '--diff-merges=first-parent', '--no-renames',
    '--no-ext-diff', '--no-textconv', '--no-color', '--raw', '-z', '--format=!%H', '-n', String(WINDOW), head, '--'])
    .then(raw => replayHistory(parseChanges(raw)));
  CACHE.set(key, { head, snapshot });
  if (CACHE.size > MAX_PROJECTS) CACHE.delete(CACHE.keys().next().value!);
  try { return await snapshot; }
  catch (error) {
    if (CACHE.get(key)?.snapshot === snapshot) CACHE.delete(key);
    throw error;
  }
}

export interface HistoryCandidate { path: string; protected: boolean }
export interface HistoryPlan { order: number[]; report: HistoryReport }

export function planHistory(
  snapshot: Snapshot, mode: HistoryMode, seeds: readonly string[], candidates: HistoryCandidate[],
  canSuggest: (path: string) => boolean,
): HistoryPlan {
  const { history, rows } = snapshot;
  const model = mode === 'history' ? undefined : (snapshot.model ??= calibrate(rows));
  const strength = new Map<string, number>();
  for (const seed of seeds.slice(0, MAX_SEEDS)) {
    const source = history.stats.get(seed);
    if (!source) continue;
    for (const path of history.neighbors(seed)) {
      if (seeds.includes(path)) continue;
      const count = source.links.get(path)!;
      if (count < 2) continue;
      const score = model ? dot(history.features(seed, path), model.weights) : Math.log1p(count);
      strength.set(path, Math.max(strength.get(path) ?? 0, score));
    }
  }
  const order = candidates.map((_, i) => i);
  // Only reorder consecutive optional slots. Never cross a protected slot.
  // Limit how far history alone can override the existing graph ordering.
  for (let start = 0; start < candidates.length;) {
    if (candidates[start]!.protected) { start++; continue; }
    let end = start + 1;
    while (end < candidates.length && end - start < MAX_NEIGHBORS && !candidates[end]!.protected) end++;
    const score = (i: number) => (strength.get(candidates[i]!.path) ?? 0) - 0.35 * (i - start);
    const sorted = order.slice(start, end).sort((a, b) => score(b) - score(a));
    order.splice(start, sorted.length, ...sorted);
    start = end;
  }
  const known = new Set(candidates.map(c => c.path));
  const suggestions = [...strength].sort((a, b) => b[1] - a[1]).slice(0, MAX_NEIGHBORS)
    .map(([path]) => path).filter(f => !known.has(f) && /^[\w./+@-]{1,140}$/.test(f) && canSuggest(f)).slice(0, 2);
  return { order, report: {
    mode, commits: history.step, examples: rows.length, localWeight: model?.localWeight ?? 0,
    validation: model?.validation ?? 0, gain: model?.gain ?? null,
    reranked: order.filter((v, i) => i !== v).length, suggestions,
  } };
}

export async function historyPlan(
  root: string, seeds: readonly string[], candidates: HistoryCandidate[], canSuggest: (path: string) => boolean,
): Promise<HistoryPlan | undefined> {
  const mode = process.env.CODEGRAPH_EXPLORE_HISTORY;
  if (!seeds.length || !['history', 'observe', 'adaptive'].includes(mode ?? '')) return;
  try {
    const snapshot = await load(root);
    if (snapshot) return planHistory(snapshot, mode as HistoryMode, seeds, candidates, canSuggest);
  } catch { /* Missing Git, oversized log, unsupported Git, or an inaccessible checkout: preserve Explore. */ }
  return;
}
