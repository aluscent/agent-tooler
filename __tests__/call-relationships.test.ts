/**
 * #3: registering a callback and calling it are independent relationships.
 * Use real Lua, reindex the same file, and check each interface against the
 * source rather than deriving the expected labels from the graph.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { formatCallGroups, relationshipLabel } from '../src/mcp/call-relationships';
import { ToolHandler } from '../src/mcp/tools';
import type { Edge } from '../src/types';

const root = mkdtempSync(join(tmpdir(), 'cg-call-reference-'));
const file = join(root, 'main.lua');
let cg: CodeGraph;

function source(invoked: string): string {
  return `local function save() end
local function cancel() end

local function click()
    local handlers = {}
    handlers.first = save
    handlers.second = cancel
    ${invoked}()
end

local function registerOnly()
    local handlers = {}
    handlers.first = save
end

local function invokeOnly()
    cancel()
end
`;
}

beforeAll(async () => {
  writeFileSync(file, source('cancel'));
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  rmSync(root, { recursive: true, force: true });
});

function cli(...args: string[]): string {
  const result = spawnSync(process.execPath, [resolve(__dirname, '../dist/bin/codegraph.js'), ...args, '-p', root], {
    encoding: 'utf8',
    env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', NO_COLOR: '1', DO_NOT_TRACK: '1' },
    timeout: 30_000,
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

async function tool(name: string, symbol: string): Promise<string> {
  const args = name === 'explore' ? { query: symbol } : { symbol };
  const result = await new ToolHandler(cg).execute(`codegraph_${name}`, args);
  expect(result.isError).not.toBe(true);
  return result.content[0]!.text ?? '';
}

function section(text: string, heading: string): string | undefined {
  return text.split('\n').find(line => line.startsWith(`**${heading}** `));
}

it('moves the call when only the invocation changes, keeping both registrations', async () => {
  for (const [called, other, site] of [['cancel', 'save', 7], ['save', 'cancel', 6]] as const) {
    if (called === 'save') {
      writeFileSync(file, source(called));
      expect((await cg.sync()).filesModified).toBe(1);
    }
    const json = JSON.parse(cli('callees', 'click', '--json'));
    for (const rows of [json.callees, json.definitions[0].callees]) {
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: called, relationships: expect.arrayContaining(['calls', 'references']), lines: [site, 8] }),
        expect.objectContaining({ name: other, relationships: ['references'] }),
      ]));
    }
    const list = cli('callees', 'click');
    expect(list).toContain(`${called} [calls, references]`);
    expect(list).toContain(`${other} [references]`);
    expect(cli('callers', called)).toContain('click [calls, references]');

    const callees = await tool('callees', 'click');
    expect(callees).toMatch(new RegExp(`- ${called} .* — via call, callback registration$`, 'm'));
    expect(callees).toMatch(new RegExp(`- ${other} .* — via callback registration$`, 'm'));
    expect(await tool('callers', called)).toContain(`click (function) - main.lua:${site}, 8 — via call, callback registration`);

    const trail = await tool('node', called);
    expect(section(trail, 'Called by ←')).toContain('click (main.lua:8)');
    expect(section(trail, 'Referenced by ←')).toContain(`click (main.lua:${site})`);
    const outgoing = await tool('node', 'click');
    expect(section(outgoing, 'Calls →')).toContain(`${called} (`);
    expect(section(outgoing, 'Calls →')).not.toContain(`${other} (`);
    expect(section(outgoing, 'References →')).toContain('save (');
    expect(section(outgoing, 'References →')).toContain('cancel (');

    const checkExplore = (text: string) => {
      expect(section(text, 'Calls')).toBe(`**Calls** \`${called}\` (\`main.lua:${called === 'cancel' ? 2 : 1}\`)`);
      expect(section(text, 'References')).toContain('`save`');
      expect(section(text, 'References')).toContain('`cancel`');
    };
    checkExplore(cli('explore', 'click'));
    checkExplore(await tool('explore', 'click'));
    // The adaptive branch uses the same one-symbol renderer. On main this
    // opt-in setting is inert until the history feature lands.
    try {
      vi.stubEnv('CODEGRAPH_EXPLORE_HISTORY', 'adaptive');
      checkExplore(await tool('explore', 'click'));
    } finally {
      vi.unstubAllEnvs();
    }
  }
}, 60_000);

it('does not turn a lone registration into a call or vice versa', async () => {
  const registered = await tool('explore', 'registerOnly');
  expect(section(registered, 'Calls')).toBeUndefined();
  expect(section(registered, 'References')).toContain('`save`');
  const invoked = await tool('explore', 'invokeOnly');
  expect(section(invoked, 'Calls')).toContain('`cancel`');
  expect(section(invoked, 'References')).toBeUndefined();
  expect(cli('callees', 'registerOnly')).toContain('save [references]');
  expect(cli('callees', 'invokeOnly')).toMatch(/function\s+cancel\n/);
});

it('keeps both kinds in a single neighbour slot in either edge order', () => {
  const node = cg.getNodesInFile('main.lua').find(n => n.name === 'save')!;
  const call: Edge = { source: 'click', target: node.id, kind: 'calls', line: 8 };
  const ref: Edge = { ...call, kind: 'references', line: 6, metadata: { fnRef: true } };
  for (const edges of [[call, ref, ref], [ref, ref, call]]) {
    expect(relationshipLabel(edges)).toBe('call, callback registration');
    const rows = [{ node, edges, recursive: false }];
    expect(formatCallGroups(rows, 1, 'explore', r => r.node.name, e => e === call ? 'dynamic' : null)).toEqual([
      '**Calls** save [dynamic]',
      '**References** save [callback registration]',
    ]);
  }
});

it('only marks a self-reference as recursive when it also has a call edge', () => {
  // Seed the two sites explicitly because the Lua resolver can leave a
  // function passed to itself unlinked. Exercise the real SQLite reader.
  const node = cg.getNodesInFile('main.lua').find(n => n.name === 'registerOnly')!;
  const self = { source: node.id, target: node.id };
  const row = () => cg.getCallSites(node.id, 'callers').find(r => r.node.id === node.id);
  cg['queries'].insertEdge({ ...self, kind: 'references', line: 12 });
  expect(row()?.recursive).toBe(false);
  cg['queries'].insertEdge({ ...self, kind: 'calls', line: 13 });
  expect(row()?.recursive).toBe(true);
});
