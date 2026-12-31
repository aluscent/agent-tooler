// Offline only. No Codex installation, model credentials or network needed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, writeFileSync as write, readFileSync as read, rmSync } from 'node:fs';
import { join, delimiter, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { audit, hash } from './history-protocol.mjs';
import { benchmarkIdentity, digest, here, plan, withLock, bind } from './history-manifest.mjs';
import { summarize } from './history-summary.mjs';

const first = plan[0];
const message = (item, type = 'item.completed') => ({ type, item });
const explore = (query = first.query) => ({
  id: 'one', type: 'mcp_tool_call', server: 'codegraph', tool: 'codegraph_explore',
  arguments: { query }, status: 'completed', result: { content: [{ type: 'text', text: 'source' }] },
});
const node = { ...explore(), id: 'two', tool: 'codegraph_node', arguments: { symbol: 'Foo' } };
const turn = { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 8 }, cost_usd: 0.02 };
const raw = events => [...events, message({ type:'agent_message', id:'answer' }), turn].map(e => JSON.stringify(e)).join('\n');

test('only usable first Explore qualifies, independently of a later successful Node', () => {
  for (const change of [
    { status: 'failed' }, { error: 'failed' }, { result: { ...explore().result, isError: true } },
    { result: { ...explore().result, is_error: true } }, { result: { content: [] } }, { result: null },
    { tool: 'codegraph_node' }, { server: 'other' }, { arguments: { query: first.query, extra: 1 } },
    { arguments: { query: 'wrong' } }, ...['', '  \n', 'No relevant code found for "x"'].map(text =>
      ({ result: { content: [{ type: 'text', text }] } })),
  ]) {
    const report = audit(raw([message({ ...explore(), ...change }), message(node)]), first.query);
    assert.equal(report.protocol, 'invalid');
    assert.equal(report.firstResponse, null);
    assert.equal(report.total, 108);
    assert.equal(report.costUSD, 0.02);
    assert.ok(report.toolChars === null || Number.isFinite(report.toolChars));
  }
});

test('record all attempts, including failed, incomplete, duplicate and foreign tool use', () => {
  const valid = [message({ type: 'reasoning', id: 'thinking' }),
    message({ ...explore(), status: 'in_progress', result: null }, 'item.started'),
    message({ ...explore(), status: 'in_progress', result: null }, 'item.updated'), message(explore())];
  for (const extra of [[], [message(node)]]) {
    const r = audit(raw([...valid, ...extra]), first.query);
    assert.equal(r.protocol, 'valid');
    assert.equal(r.calls.attempted, 1 + extra.length);
    assert.equal(r.steps.length, 3 + extra.length);
  }
  for (const event of [
    message({ ...node, server:'reference', tool:'lookup' }), message({ ...node, server:'reference' }),
    message({ ...explore(), id: 'two' }), message({ ...node, status: 'failed' }),
    message(node, 'item.started'), message({ ...node, tool:'codegraph_search' }, 'item.attempted'),
    message({ id:'two', type:'command_execution', status:'failed' }, 'item.updated'),
    message({ type:'web_search', id:'two' }, 'item.started'), message({ type:'file_change', id:'two' }),
    message({ type:'unknown_tool' }), message(explore()),
  ]) {
    const r = audit(raw([...valid,event]), first.query);
    assert.equal(r.protocol, 'invalid', JSON.stringify(event));
    assert.equal(r.exposure, 'valid');
    assert.equal(r.total, 108);
    assert.equal(r.steps.at(-1).phase, event.type);
  }
});

test('a complete 18-row comparison requires provenance, control, protocol and metering', () => {
  const manifest = { benchmark: benchmarkIdentity(), profile: { guard:false }, variants: { baseline:{}, adaptive:{}, bounded:{} } };
  const rows = plan.map(({ id, arm, query }, i) => ({
    ...audit(raw([message(explore(query))]), query), i, id, arm, batch:digest(manifest), verified:true,
    stable:true, settingsMatch:true, variant:{}, guard:false, success:true, exit:0, ms:10,
    control:'failed assertion', outcome:'pass', correct:true,
  }));
  const r = summarize(rows, manifest);
  assert.equal(r.comparison.same, 6);
  assert.equal(r.comparison.summary.baseline.total, 648);
  for (const change of [
    { batch:'another' }, { batch:undefined }, { verified:false }, { protocol:undefined },
    { control:'pass' }, { uncached:81 }, { steps:[] }, { firstResponse:null },
    audit(raw([message(explore()), message({ ...node, server:'reference' })]), first.query),
    audit(raw([message({ ...explore(), status:'failed' }), message(node)]), first.query),
  ]) {
    const out = summarize([{ ...rows[0], ...change }, ...rows.slice(1)], manifest);
    assert.equal(out.comparison, null);
    assert.equal(out.spend.correct, 18);
    assert.equal(out.spend.total, 1944);
    assert.equal(out.spend.unknownCostRuns, 0);
  }
  const legacy = summarize(rows.map(r => ({ ...r, protocol:undefined, verified:undefined, batch:undefined })), null);
  assert.equal(legacy.status, 'unverified');
  assert.equal(legacy.spend.total, 1944);
  assert.equal(legacy.comparison, null);
  assert.equal(summarize(rows.slice(1), manifest).comparison, null);
});

test('input changes and overlapping writers fail before a model can start', t => {
  const dir = mkdtempSync(join(tmpdir(), 'history-lock-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const inputs = { version:1, target:{source:'src',index:'idx',commit:'rev'}, build:{dist:'js',dependencies:'deps'},
    benchmark:'suite', profile:{cli:'cli', model:'model', effort:'max'}, variants:{} };
  const run = m => withLock(dir, () => bind(dir,m));
  assert.equal(run(inputs),run(inputs));
  assert.throws(() => withLock(dir, () => run(inputs)), /EEXIST/);
  for (const [k,v] of [['target',{index:'changed'}],['build',{dist:'changed'}],['build',{dependencies:'changed'}],
    ['target',{source:'changed'}],['profile',{effort:'low'}],['profile',{cli:'other'}]]) {
    assert.throws(() => run({...inputs, [k]:{...inputs[k], ...v}}), /inputs changed/);
  }
});

// Exercise the actual commands and a real Git checkout. Only Codex is a test
// double. Its empty stand-in executable cannot invoke a model if the mock fails.
test('resume, changed checkout, changed CLI, profile, index, grading and offline spend', {timeout: 120000}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'history-slice-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const target = join(dir,'target');
  const results = join(dir,'results');
  mkdirSync(join(target,'.codegraph'), {recursive:true});
  const db = new DatabaseSync(join(target,'.codegraph','codegraph.db'));
  db.exec('CREATE TABLE files (path TEXT, content_hash TEXT)');
  db.exec("CREATE TABLE project_metadata (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER); INSERT INTO project_metadata VALUES ('sync', 'same', 1)");
  const original = 'export function isJavaScriptBlock(attrs:string) { return !!attrs || true; }\n';
  for (const file of new Set(plan.map(p => p.file))) {
    const path = join(target,file);
    mkdirSync(dirname(path), {recursive:true});
    write(path, original);
    db.prepare('INSERT INTO files VALUES (?,?)').run(file,hash(original));
  }
  db.close();
  const git = (...args) => execFileSync('git',['-C',target,...args],{stdio:'pipe'});
  git('init','-q');
  git('add','src');
  git('-c','user.name=Fixture','-c','user.email=test@example.com','commit','-qm','input');
  const exe = join(dir,process.platform === 'win32' ? 'codex.exe' : 'codex');
  write(exe, 'test double');
  const stub = join(dir,'mock.mjs');
  const extra = message({ ...node, server:'reference' });
  const reply = raw([message(explore()), extra]);
  const answer = { edits:[{before:'!!attrs || true', after:String.raw`!/^\s*type\s*=\s*["']?\s*(?:application\/(?:ld\+)?json|importmap|text\/plain)/i.test(attrs)`}] };
  write(stub, `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync, writeFileSync } from 'node:fs';
const real = child.spawnSync;
child.spawnSync = (command, args, options) => {
  if(command !== ${JSON.stringify(exe)}) return real(command, args, options);
  if(args[0] === '--version') return {status:0,stdout:'codex-cli 1.0'};
  if(args[0] === 'mcp') {
    const read = key => JSON.parse(args.find(a => a.startsWith(key+'=')).slice(key.length+1));
    const transport = {type:'stdio',command:read('mcp_servers.codegraph.command'),args:read('mcp_servers.codegraph.args')};
    return {status:0,stdout:JSON.stringify([{name:'codegraph',transport}])};
  }
  if(args[0] !== 'exec' || !args.includes('--ignore-user-config') || !args.includes('features.shell_tool=false')) throw Error('profile');
  appendFileSync(${JSON.stringify(join(dir,'count'))},'x');
  writeFileSync(args[args.indexOf('-o')+1], ${JSON.stringify(JSON.stringify(answer))});
  return {status:0,stdout:args[args.indexOf('-o')+1].includes('adaptive') ? ${JSON.stringify(reply)} : ${JSON.stringify(raw([message(explore())]))}};
};
syncBuiltinESMExports();`);
  const invoke = (script, ...args) => spawnSync(process.execPath, ['--import',pathToFileURL(stub).href,
    join(here,'history-'+script+'.mjs'), ...args], {encoding:'utf8', env:{...process.env, CODEX_HOME:dir,
      PATH:dir+delimiter+process.env.PATH}});
  const slice = (...args) => invoke('live',target,results,...args);
  const ok = r => assert.equal(r.status, 0, r.stderr);
  ok(slice('0','1'));
  assert.doesNotMatch(read(join(results,'manifest.json'),'utf8'), /history-slice-/);
  const touched = new DatabaseSync(join(target,'.codegraph','codegraph.db'));
  touched.exec('UPDATE project_metadata SET updated_at=2');
  touched.close();
  const invalid = slice('1','2');
  assert.match(invalid.stderr, /Invalid run saved/);
  assert.equal(read(join(dir,'count'),'utf8'), 'xx');
  ok(invoke('grade',target,results,'--reviewed'));
  const graded = JSON.parse(read(join(results,'graded.json')));
  assert.equal(graded.length, 2);
  assert.ok(graded.every(r => r.correct));
  assert.equal(graded[1].protocol, 'invalid');
  const report = JSON.parse(invoke('summary',results).stdout);
  assert.equal(report.comparison, null);
  assert.equal(report.spend.correct, 2);
  assert.equal(report.spend.total, 216);
  const file = join(target,first.file);
  write(file, 'changed');
  assert.match(slice('2','3').stderr, /clean checkout/);
  assert.match(invoke('grade',target,results,'--reviewed').stderr, /clean checkout/);
  write(file, original);
  write(join(target,'extra.ts'),'change');
  assert.match(slice('2','3').stderr, /clean checkout/);
  rmSync(join(target,'extra.ts'));
  write(join(dir,'config.toml'),'[mcp_servers.unknown]');
  assert.match(slice('2','3').stderr,/clean dedicated/);
  rmSync(join(dir,'config.toml'));
  write(exe,'changed');
  assert.match(slice('2','3').stderr,/inputs changed/);
  write(exe,'test double');
  const changed = new DatabaseSync(join(target,'.codegraph','codegraph.db'));
  changed.exec('CREATE TABLE other (id INT)');
  changed.close();
  assert.match(slice('2','3').stderr,/inputs changed/);
  assert.equal(read(join(dir,'count'),'utf8'),'xx');
});
