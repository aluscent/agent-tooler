// Run from a built checkout. See history-eval.md for isolation and cost.
import { readFileSync as read, writeFileSync as write, mkdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const tasks = JSON.parse(read(join(here, 'history-tasks.json')));
const [source, results, start = '0', end = '18', guard] = process.argv.slice(2);
if (!source || !results || !existsSync(resolve(source, '.codegraph'))) throw Error('Expected indexed target and private results folder');
const root = resolve(source);
const target = resolve(results);
const binary = resolve(here, '../../dist/bin/codegraph.js');
const schema = {
  type: 'object', additionalProperties: false, required: ['edits'],
  properties: { edits: { type: 'array', items: {
    type: 'object', additionalProperties: false, required: ['before', 'after'],
    properties: { before: {type: 'string'}, after: {type: 'string'} }
  } } }
};
const orders = ['bac','acb','cba','bca','cab','abc'];
const arms = { b: 'baseline', a: 'adaptive', c: 'bounded' };
const json = JSON.stringify;
for (let i = +start; i < Math.min(tasks.length * 3, +end); i++) {
  const idx = Math.floor(i / 3);
  const [id, file, names, issue] = tasks[idx];
  const arm = arms[orders[idx][i % 3]];
  const folder = join(target, id + '-' + arm);
  mkdirSync(folder, {recursive:true, mode:0o700});
  const path = name => join(folder, name);
  if (existsSync(path('events'))) throw Error('Choose a fresh folder to avoid overwriting runs');
  const prompt = 'Produce a minimal TypeScript patch to ' + file + ' in the indexed project. ' + issue +
    ' First use codegraph_explore once with query exactly ' + json(file + ' ' + names) +
    ' and no other arguments. If the necessary lines are missing, use codegraph_node for the file or symbol. Use no other tools. ' +
    'Return only the JSON object with edits, each an exact unique non-empty substring before and its replacement after, without line numbers. ' +
    'Keep changes small, do not rewrite the entire file. The harness applies the replacements in order and runs tests independently.';
  write(path('format.json'),json(schema));
  const env = {
    CODEGRAPH_EXPLORE_HISTORY: arm === 'baseline' ? 'off' : 'adaptive',
    CODEGRAPH_EXPLORE_REFERENCE_GUARD: guard === '--guard' ? '1' : '0',
    CODEGRAPH_EXPLORE_DEBUG: path('trace.jsonl'), CODEGRAPH_NO_DAEMON:'1', CODEGRAPH_TELEMETRY:'0',
    CODEGRAPH_MCP_TOOLS:'explore,node', DO_NOT_TRACK:'1',
    CODEGRAPH_EXPLORE_MAX_CHARS: arm === 'bounded' ? '8000' : ''
  };
  const config = {
    project_doc_max_bytes:0, 'features.shell_tool':false, log_dir:target, sqlite_home:target,
    model_reasoning_effort:'max', 'mcp_servers.codegraph.command':process.execPath,
    'mcp_servers.codegraph.args':['--no-warnings','--liftoff-only',binary,'serve','--mcp','--no-watch','--no-telemetry','--path',root],
    'mcp_servers.codegraph.required':true
  };
  const args = ['exec','--ephemeral','--skip-git-repo-check','--disable','shell_snapshot','--json','-s','read-only',
    '-m','gpt-6.3-astra','--output-schema',path('format.json'), '-o',path('answer.json')];
  for (const [k,v] of Object.entries(config)) args.push('-c', k+'='+json(v));
  args.push('-c','mcp_servers.codegraph.env={'+Object.entries(env).map(([k,v])=>k+'='+json(v)).join(',')+'}',prompt);
  const t = performance.now();
  const result = spawnSync('codex',args, {cwd:folder,timeout:150000,maxBuffer:16000000,
    env:{ ...process.env,CODEX_SQLITE_HOME:target },input:'', encoding:'utf8'});
  const ms = Math.round(performance.now()-t);
  write(path('events'),result.stdout ?? '');
  write(path('health.log'),result.stderr ?? '');
  const report = spawnSync(process.execPath,[join(here,'codex-monitor.mjs'),'report','--phase','mixed',
    '--codegraph-arm','on','--log',path('events')],{encoding:'utf8'});
  const m = JSON.parse(report.stdout);
  const events = (result.stdout || '').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s));
  const calls = events.filter(e=>e.type==='item.completed' && e.item.type==='mcp_tool_call').map(e=>e.item);
  const traces = existsSync(path('trace.jsonl')) ? read(path('trace.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)) : [];
  const summary = { i,id,arm,guard:guard === '--guard',ms,exit:result.status,success:m.passed && result.status===0,
    usage:m.usage,total:m.totalTokens,uncached:m.uncachedInputTokens,calls:m.codegraphCalls,
    tools:calls.map(c=>({name:c.tool,query:c.arguments?.query,chars:c.result?.content?.[0]?.text?.length,
      digest:createHash('sha256').update(c.result?.content?.[0]?.text ?? '').digest('hex').slice(0,16)})),
    history:traces.map(t=>t.history ?? null) };
  write(path('metrics.json'),json(summary,null,2));
  console.log(i,id,arm,ms,summary.total,summary.success,summary.calls,summary.tools.map(t=>[t.name,t.chars]));
  if (!m.usage) process.exit(1); // Don't spend more on infrastructure errors.
}
