import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const monitor = fileURLToPath(new URL('./codex-monitor.mjs', import.meta.url));
const events = [
  { type: 'turn.started' },
  { type: 'item.started', item: { id: 'command', type: 'command_execution' } },
  { type: 'item.completed', item: {
    id: 'command', type: 'command_execution', command: 'rg private-query',
    aggregated_output: 'secret source ??', exit_code: 2,
  } },
  { type: 'item.completed', item: {
    id: 'mcp', type: 'mcp_tool_call', server: 'codegraph',
    arguments: { path: 'private-path' }, result: { content: [] }, status: 'completed',
  } },
  { type: 'item.completed', item: {
    id: 'answer', type: 'agent_message', text: 'Expected test selected',
  } },
  { type: 'turn.completed', usage: { input_tokens: 120, cached_input_tokens: 90, output_tokens: 20 } },
];

function replay(input = events.map(event => JSON.stringify(event)).join('\r\n'), ...checks) {
  const result = spawnSync(process.execPath, [
    monitor, 'report', '--phase', 'exploration', '--log', '-', ...checks,
  ], { input, encoding: 'utf8' });
  assert.equal(result.stderr, '');
  return { code: result.status, report: JSON.parse(result.stdout), output: result.stdout };
}

test('replays Codex events and emits only numeric activity and safe metadata', () => {
  const { code, report, output } = replay(undefined, '--require', 'Expected test', '--max-tokens', '140');
  assert.equal(code, 0);
  assert.equal(report.totalTokens, 140);
  assert.equal(report.uncachedInputTokens, 30);
  assert.equal(report.usage.reasoning_output_tokens, null);
  assert.equal(report.elapsedMs, null);
  assert.deepEqual(report.activity.repository_read_command, {
    count: 1, failed: 1, argumentBytes: Buffer.byteLength('rg private-query'),
    resultBytes: Buffer.byteLength('secret source ??'),
    timedCount: 0, totalDurationMs: null, maxDurationMs: null,
  });
  assert.equal(report.activity.codegraph.count, 1);
  assert.doesNotMatch(output, /private-query|private-path|secret source|Expected test/);
});

test('flags token and answer regressions', () => {
  const { code, report } = replay(undefined, '--max-tokens', '139', '--require', 'missing',
    '--forbid', 'Expected test');
  assert.equal(code, 1);
  assert.equal(report.checks.withinTokenBudget, false);
  assert.deepEqual(report.checks.requiredMatches, [false]);
  assert.deepEqual(report.checks.forbiddenAbsent, [false]);
});

test('requires a successful CodeGraph call for the on arm and zero attempts for the off arm', () => {
  const call = events.find(event => event.item?.server === 'codegraph').item;
  const withCalls = (...calls) => [
    ...events.filter(event => event.item?.server !== 'codegraph').slice(0, -2),
    ...calls,
    ...events.slice(-2),
  ].map(event => JSON.stringify(event)).join('\n');
  const goodCall = { type: 'item.completed', item: call };
  const started = { type: 'item.started', item: { ...call, status: 'in_progress', result: null } };
  const updated = { ...started, type: 'item.updated' };
  const failed = item => ({ type: 'item.completed', item: { ...call, ...item } });
  const invalid = [
    started,
    updated,
    failed({ status: 'failed' }),
    failed({ error: { message: 'tool failed' } }),
    failed({ result: null }),
    failed({ result: { content: [], isError: true } }),
    failed({ result: { content: [], is_error: true } }),
  ];
  const otherMcp = { ...goodCall, item: { ...call, server: 'other' } };
  for (const [calls, attempted, succeeded] of [
    [[], 0, 0],
    [[otherMcp], 0, 0],
    [[started, goodCall], 1, 1],
    ...invalid.map(event => [[event], 1, 0]),
  ]) {
    for (const [arm, expected] of [['on', succeeded > 0], ['off', attempted === 0]]) {
      const { code, report } = replay(withCalls(...calls), '--codegraph-arm', arm,
        '--require', 'Expected test', '--max-tokens', '140');
      assert.deepEqual(report.codegraphCalls, { attempted, succeeded });
      assert.equal(report.codegraphArm, arm);
      assert.equal(report.checks.codegraphArmMatches, expected);
      assert.equal(report.passed, expected);
      assert.equal(code, Number(!expected));
    }
  }
});

test('fails on malformed, incomplete, usage-free, or multi-turn streams', () => {
  assert.equal(replay('malformed\n{}').report.malformedLines, 2);
  assert.equal(replay(JSON.stringify({ type: 'turn.started' })).report.outcome, 'incomplete');
  assert.equal(replay(JSON.stringify({ type: 'turn.completed' })).report.totalTokens, null);
  const twoTurns = [...events, ...events].map(event => JSON.stringify(event)).join('\n');
  const { code, report } = replay(twoTurns);
  assert.equal(code, 1);
  assert.equal(report.completedTurns, 2);
  assert.equal(report.totalTokens, 140);
});
