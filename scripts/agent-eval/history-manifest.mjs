// Private runs can be split across invocations. Compare content, never
// workstation paths, timestamps of the checkout or a user's credentials.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync as read, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { hash } from './history-protocol.mjs';

export const here = dirname(fileURLToPath(import.meta.url));
export const repo = resolve(here, '../..');
export const tasks = JSON.parse(read(join(here, 'history-tasks.json')));
export const orders = ['bac', 'acb', 'cba', 'bca', 'cab', 'abc'];
export const arms = { b: 'baseline', a: 'adaptive', c: 'bounded' };
export const plan = tasks.flatMap(([id, file, names, issue], n) =>
  [...orders[n]].map(key => ({ id, file, query: file + ' ' + names, issue, arm: arms[key] })));
export const digest = value => hash(JSON.stringify(value));
export const artifact = path => existsSync(path) ? hash(read(path)) : null;

export function atomicJSON(path, value) {
  const temp = path + '.tmp';
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
}

export function withLock(dir, run) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, '.writer-lock');
  mkdirSync(lock, { mode: 0o700 });
  try { return run(); } finally { rmSync(lock, { recursive: true }); }
}

function tree(root, omit = []) {
  const files = new Map();
  function visit(relative) {
    for (const name of readdirSync(join(root, relative)).sort()) {
      if (omit.includes(relative ? relative + '/' + name : name)) continue;
      const key = relative ? relative + '/' + name : name;
      const path = join(root, key);
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(key);
      else if (stat.isFile()) files.set(key, hash(read(path)));
      else throw Error('Expected regular files in benchmark inputs');
    }
  }
  visit('');
  return files;
}

// MCP refreshes project_metadata.updated_at on opening an unchanged
// checkout. Hash the schema and logical rows, including FTS, excluding only
// the housekeeping timestamps, SQLite planner statistics and page layout.
function indexIdentity(db, commit) {
  const hasher = createHash('sha256');
  const tables = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for (const { name, sql } of tables) {
    if (!/^\w+$/.test(name)) throw Error('Unexpected index table');
    hasher.update(JSON.stringify([name, sql]));
    const statement = name === 'project_metadata'
      ? db.prepare('SELECT key, value FROM project_metadata ORDER BY key')
      : db.prepare(`SELECT * FROM "${name}"`);
    for (const row of statement.iterate()) {
      if (name === 'project_metadata' && row.key === 'indexed_at_commit' && row.value !== commit) {
        throw Error('Index belongs to another commit');
      }
      hasher.update(JSON.stringify(row)).update('\n');
    }
  }
  return hasher.digest('hex');
}

export function snapshot(root) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 32e6 });
  if (git('rev-parse', '--show-prefix').trim() ||
      git('status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).codegraph').trim()) {
    throw Error('Use a clean checkout at the repository root');
  }
  // Also bind sparse checkout contents and ignored files. Do not follow links
  // outside the controlled public target. An open WAL is not a stable index.
  const source = tree(root, ['.git', '.codegraph']);
  const path = join(root, '.codegraph', 'codegraph.db');
  if (existsSync(path + '-wal') && statSync(path + '-wal').size) throw Error('Close the index writer first');
  const commit = git('rev-parse', 'HEAD').trim();
  const db = new DatabaseSync(path, { readOnly: true });
  let index;
  const required = new Set(tasks.map(([, file]) => file));
  try {
    db.exec('BEGIN');
    for (const row of db.prepare('SELECT path, content_hash FROM files').iterate()) {
      if (source.get(row.path) !== row.content_hash) throw Error('Stale or mismatched index');
      required.delete(row.path);
    }
    if (required.size) throw Error('Missing indexed task files');
    index = indexIdentity(db, commit);
  } finally { db.close(); }
  return {
    commit,
    history: hash(git('log', '--first-parent', '-501', '--format=%H')),
    source: digest([...source]), index,
    indexConfig: artifact(join(root, '.codegraph', 'config.json')),
  };
}

export function buildIdentity(base = repo) {
  const modules = join(base, 'node_modules');
  const inputs = [
    'package.json', 'package-lock.json', 'ui/package.json',
    'codegraph-kernel/prebuilds/' + process.platform + '-' + process.arch + '/codegraph-kernel.node',
    'kernel/codegraph-kernel.node',
  ];
  return {
    node: process.version, platform: process.platform, arch: process.arch, executable: hash(read(process.execPath)),
    dist: digest([...tree(join(base, 'dist')).entries()].filter(([name]) => !name.startsWith('.test-build-'))),
    dependencies: digest([...tree(modules, ['.bin', '.cache', '.vite', '.vite-temp', '@aluscent/agent-tooler-ui'])]),
    inputs: digest(inputs.map(name => artifact(join(base, name)))),
  };
}

export function benchmarkIdentity() {
  const files = readdirSync(here).filter(name => /^history-.*\.(mjs|cjs|json)$/.test(name)).sort();
  return digest(files.map(name => [name, hash(read(join(here, name)))]));
}

export function readManifest(dir) {
  const path = join(dir, 'manifest.json');
  if (!existsSync(path)) return null;
  const manifest = JSON.parse(read(path));
  if (manifest.version !== 1 || !manifest.target?.index || !manifest.target?.commit || !manifest.target?.source ||
      !manifest.build?.dist || !manifest.build?.dependencies || !manifest.profile?.cli ||
      !manifest.profile?.model || !manifest.profile?.effort || !manifest.benchmark || !manifest.variants) {
    throw Error('Incomplete history manifest');
  }
  return manifest;
}

export function bind(dir, inputs) {
  const manifest = readManifest(dir);
  if (!manifest) {
    if (readdirSync(dir).some(f => f !== '.writer-lock')) throw Error('Use an empty batch directory for a new manifest');
    atomicJSON(join(dir, 'manifest.json'), inputs);
  } else if (digest(inputs) !== digest(manifest)) throw Error('Batch inputs changed');
  return digest(inputs);
}

export function verifyGrading(root, dir) {
  const manifest = readManifest(dir);
  if (!manifest) throw Error('Legacy runs have no verified grading snapshot');
  if (manifest.benchmark !== benchmarkIdentity() || digest(manifest.target) !== digest(snapshot(root)) ||
      digest(manifest.build) !== digest(buildIdentity())) throw Error('Grading inputs changed');
  return manifest;
}
