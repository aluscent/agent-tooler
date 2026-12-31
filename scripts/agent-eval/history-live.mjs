// Run from a built checkout. See history-eval.md for isolation and cost.
import { readFileSync as read, writeFileSync as write, mkdirSync, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, join, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { artifact, atomicJSON, benchmarkIdentity, bind, buildIdentity, digest, plan, repo, snapshot, withLock } from './history-manifest.mjs';
import { audit } from './history-protocol.mjs';

const [source, results, start = '0', end = String(plan.length), guard, ...extra] = process.argv.slice(2);
if (!source || !results || !/^\d+$/.test(start) || !/^\d+$/.test(end) || +start >= +end || +end > plan.length ||
    (guard && guard !== '--guard') || extra.length) throw Error('Expected TARGET RESULTS [START END [--guard]]');
const root = resolve(source);
const target = resolve(results);
const binary = join(repo, 'dist/bin/codegraph.js');
if (!existsSync(binary)) throw Error('Build the benchmark checkout first');
const schema = {
  type: 'object', additionalProperties: false, required: ['edits'],
  properties: { edits: { type: 'array', items: {
    type: 'object', additionalProperties: false, required: ['before', 'after'],
    properties: { before: {type: 'string'}, after: {type: 'string'} }
  } } }
};

const model = 'gpt-6.3-astra';
const effort = 'max';
const tools = ['codegraph_explore', 'codegraph_node'];
const settings = {
  project_doc_max_bytes: 0, 'features.shell_tool': false, 'features.shell_snapshot': false,
  'features.apps': false, 'features.multi_agent': false, web_search: 'disabled',
  model, model_reasoning_effort: effort, 'mcp_servers.codegraph.enabled_tools': tools,
  'mcp_servers.codegraph.required': true,
};
const variants = {
  baseline: { history: 'off', maxChars: '' },
  adaptive: { history: 'adaptive', maxChars: '' },
  bounded: { history: 'adaptive', maxChars: '8000' },
};
const serverArgs = ['--no-warnings', '--liftoff-only', binary, 'serve', '--mcp', '--no-watch', '--no-telemetry', '--path', root];
const config = Object.entries({
  ...settings, 'mcp_servers.codegraph.command': process.execPath, 'mcp_servers.codegraph.args': serverArgs,
}).flatMap(([k,v]) => ['-c', k + '=' + JSON.stringify(v)]);
const cli = process.env.PATH.split(delimiter).map(dir => resolve(dir, process.platform === 'win32' ? 'codex.exe' : 'codex'))
  .find(path => existsSync(path) && statSync(path).isFile());
if (!cli) throw Error('Missing Codex executable');

// Use a dedicated authenticated profile, with no inherited model, provider,
// instructions, skills or plugin settings. Never copy or hash auth material.
const home = process.env.CODEX_HOME || join(homedir(), '.codex');
const env = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TMP', 'TEMP', 'TMPDIR',
  'CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
function preflight() {
  const profile = join(home, 'config.toml');
  if ((existsSync(profile) && read(profile,'utf8').trim()) ||
      ['AGENTS.md', 'AGENTS.override.md', 'instructions.md'].some(file => existsSync(join(home, file)))) {
    throw Error('Use a clean dedicated Codex profile');
  }
  const probe = args => {
    const result = spawnSync(cli, args, { cwd: target, env, timeout: 20000, encoding: 'utf8' });
    if (result.status !== 0) throw Error('Cannot verify Codex CLI profile');
    return result.stdout.trim();
  };
  const version = probe(['--version']);
  if (!/^codex-cli [\w.+-]+$/.test(version)) throw Error('Cannot identify CLI version');
  const servers = JSON.parse(probe(['mcp','list','--json', ...config])).filter(s => s.enabled !== false);
  const server = servers[0];
  if (servers.length !== 1 || server.name !== 'codegraph' || server.transport?.type !== 'stdio' ||
      server.transport.command !== process.execPath || digest(server.transport.args) !== digest(serverArgs)) {
    throw Error('Unexpected MCP profile');
  }
  return { cli: version, executable: artifact(cli), model, effort, settings, sandbox: 'read-only', guard: !!guard };
}

// Keep numeric ranker diagnostics. Suggestions themselves may be paths.
// A damaged diagnostic stream must not prevent recording a paid attempt.
function diagnostics(file) {
  if (!existsSync(file)) return [];
  try {
    return read(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => {
      const row = JSON.parse(line).history;
      if (!row) return null;
      const { mode, commits, examples, validation, localWeight, gain, reranked } = row;
      return { mode, commits, examples, validation, localWeight, gain, reranked, suggestions: row.suggestions?.length ?? 0 };
    });
  } catch { return null; }
}

function run(i, batch, inputs) {
  const { id, file, query, issue, arm } = plan[i];
  const folder = join(target, id + '-' + arm);
  mkdirSync(folder, { mode: 0o700 }); // Atomic reservation, including crashed/partial runs.
  const path = name => join(folder, name);
  const prompt = 'Produce a minimal TypeScript patch to ' + file + ' in the indexed project. ' + issue +
    ' First use codegraph_explore once with query exactly ' + JSON.stringify(query) +
    ' and no other arguments. If the necessary lines are missing, use codegraph_node for the file or symbol. Use no other tools. ' +
    'Return only the JSON object with edits, each an exact unique non-empty substring before and its replacement after, without line numbers. ' +
    'Keep changes small, do not rewrite the entire file. The harness applies the replacements in order and runs tests independently.';
  write(path('format.json'), JSON.stringify(schema));
  const variant = variants[arm];
  const serverEnv = {
    CODEGRAPH_EXPLORE_HISTORY: variant.history, CODEGRAPH_EXPLORE_MAX_CHARS: variant.maxChars,
    CODEGRAPH_EXPLORE_REFERENCE_GUARD: guard ? '1' : '0', CODEGRAPH_EXPLORE_DEBUG: path('trace.jsonl'),
    CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1',
    CODEGRAPH_MCP_TOOLS: 'explore,node', DO_NOT_TRACK: '1',
  };
  const args = ['exec','--ephemeral','--skip-git-repo-check','--ignore-user-config','--strict-config','--json',
    '-s','read-only','-m',model,'--output-schema',path('format.json'),'-o',path('answer.json'), ...config,
    '-c','log_dir=' + JSON.stringify(folder), '-c','sqlite_home=' + JSON.stringify(folder),
    '-c','mcp_servers.codegraph.env={' + Object.entries(serverEnv).map(([k,v]) => k+'='+JSON.stringify(v)).join(',') + '}', prompt];
  const t = performance.now();
  const result = spawnSync(cli, args, {cwd:folder,timeout:150000,maxBuffer:16000000,
    env:{ ...env,CODEX_SQLITE_HOME:folder },input:'', encoding:'utf8'});
  const ms = Math.round(performance.now()-t);
  const raw = result.stdout ?? '';
  write(path('events'),raw);
  write(path('health.log'),result.stderr ?? '');
  const trace = audit(raw, query);
  const runtime = trace.runtime;
  const settingsMatch = (!runtime.model || runtime.model === model) && (!runtime.effort || runtime.effort === effort);
  let stable = false;
  try { stable = digest(snapshot(root)) === digest(inputs.target); } catch { /* retain spend */ }
  const success = result.status === 0 && trace.protocol === 'valid' && trace.uncached != null && stable && settingsMatch;
  const metrics = {
    i, id, arm, variant, guard: !!guard, batch, stable, settingsMatch, ms, exit: result.status,
    answerHash: artifact(path('answer.json')), history: diagnostics(path('trace.jsonl')), ...trace, success,
  };
  atomicJSON(path('metrics.json'), metrics);
  console.log(i, id, arm, ms, trace.total, trace.protocol, trace.violations);
  if (!success) throw Error('Invalid run saved. Inspect the private results before continuing');
}

withLock(target, () => {
  for (let i = +start; i < +end; i++) {
    const inputs = { version: 1, target: snapshot(root), build: buildIdentity(), benchmark: benchmarkIdentity(),
      profile: preflight(), variants };
    run(i, bind(target, inputs), inputs);
  }
});
