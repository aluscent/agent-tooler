import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const TOKEN_FIELDS = [
  'input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
  'output_tokens', 'reasoning_output_tokens',
];

function activity(item) {
  switch (item.type) {
    case 'command_execution': {
      const command = item.command ?? '';
      if (/\b(?:vitest|pytest|cargo test|go test|npm test|dotnet test|sbt test)\b/i.test(command)) {
        return 'test_command';
      }
      if (/\b(?:rg|grep|find|ls|cat|sed|Get-Content|Get-ChildItem|Select-String|git (?:log|show|diff))\b/i.test(command)) {
        return 'repository_read_command';
      }
      return 'other_command';
    }
    case 'mcp_tool_call':
      return item.server === 'codegraph' ? 'codegraph' : 'other_mcp';
    case 'agent_message':
    case 'reasoning':
    case 'plan_update':
    case 'todo_list':
    case 'file_change':
    case 'web_search':
    case 'context_compaction':
    case 'error':
      return item.type;
    default:
      return 'other_item';
  }
}

function bytes(value) {
  if (value == null) return 0;
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value));
}

async function observe(stream, elapsed) {
  const active = new Map();
  const codegraphCalls = new Set();
  const successfulCodegraphCalls = new Set();
  const groups = {};
  let answer = '';
  let usage = null;
  let outcome = 'incomplete';
  let completedTurns = 0;
  let malformedLines = 0;
  let streamErrors = 0;
  let firstEventMs = null;
  let firstAnswerMs = null;

  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
      if (typeof event?.type !== 'string') throw new Error();
    } catch {
      malformedLines++;
      continue;
    }
    const now = elapsed();
    firstEventMs ??= now;
    if (event.type === 'turn.started') {
      outcome = 'incomplete';
      answer = '';
      usage = null;
    } else if (event.type === 'turn.completed') {
      completedTurns++;
      outcome = 'completed';
      usage = Object.fromEntries(TOKEN_FIELDS.map(field => {
        const value = event.usage?.[field];
        return [field, Number.isSafeInteger(value) && value >= 0 ? value : null];
      }));
    } else if (event.type === 'turn.failed') {
      outcome = 'failed';
      usage = null;
    } else if (event.type === 'error') {
      streamErrors++;
    }

    const item = event.item;
    if (typeof item?.id !== 'string') continue;
    if (event.type === 'item.started' && !active.has(item.id)) active.set(item.id, now);
    const isCodeGraph = item.type === 'mcp_tool_call' && item.server === 'codegraph';
    if (isCodeGraph && ['item.started', 'item.updated', 'item.completed'].includes(event.type)) {
      codegraphCalls.add(item.id);
    }
    if (event.type !== 'item.completed') continue;

    const category = activity(item);
    const group = groups[category] ??= {
      count: 0, failed: 0, argumentBytes: 0, resultBytes: 0,
      timedCount: 0, totalDurationMs: null, maxDurationMs: null,
    };
    group.count++;
    const failed = item.status === 'failed' || Boolean(item.error) ||
      item.exit_code > 0 || item.exit_code < 0 || category === 'error' ||
      (item.type === 'mcp_tool_call' && (item.result?.isError === true || item.result?.is_error === true));
    if (failed) {
      group.failed++;
    }
    if (isCodeGraph && !failed && item.status === 'completed' && Array.isArray(item.result?.content)) {
      successfulCodegraphCalls.add(item.id);
    }
    group.argumentBytes += bytes(item.command ?? item.arguments ?? item.query);
    group.resultBytes += bytes(item.aggregated_output ?? item.result ?? item.text ?? item.error);
    const start = active.get(item.id);
    active.delete(item.id);
    if (start != null && now != null) {
      const duration = now - start;
      group.timedCount++;
      group.totalDurationMs += duration;
      group.maxDurationMs = Math.max(group.maxDurationMs ?? 0, duration);
    }
    if (category === 'agent_message' && typeof item.text === 'string') {
      answer = item.text;
      firstAnswerMs ??= now;
    }
  }

  return {
    answer, usage, outcome, completedTurns, malformedLines, streamErrors,
    firstEventMs, firstAnswerMs, unfinishedItems: active.size, activity: groups,
    codegraphCalls: { attempted: codegraphCalls.size, succeeded: successfulCodegraphCalls.size },
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      phase: { type: 'string' },
      log: { type: 'string' },
      prompt: { type: 'string' },
      repo: { type: 'string' },
      codex: { type: 'string', default: 'codex' },
      model: { type: 'string' },
      require: { type: 'string', multiple: true, default: [] },
      forbid: { type: 'string', multiple: true, default: [] },
      'codegraph-arm': { type: 'string' },
      'max-tokens': { type: 'string' },
      'timeout-ms': { type: 'string' },
    },
  });
  const [mode] = positionals;
  if (positionals.length !== 1 || !['run', 'report'].includes(mode) ||
      !['exploration', 'design', 'implementation', 'validation', 'mixed'].includes(values.phase) ||
      (mode === 'run' && (!values.prompt || !values.repo || values.log)) ||
      (mode === 'report' && (!values.log || values.prompt || values.repo || values.model || values['timeout-ms']))) {
    throw new Error('Use run --phase PHASE --repo PATH --prompt FILE or report --phase PHASE --log FILE (or -).');
  }
  if ([...values.require, ...values.forbid].some(value => !value.trim())) {
    throw new Error('Answer checks require nonempty strings.');
  }
  const codegraphArm = values['codegraph-arm'] ?? null;
  if (codegraphArm !== null && !['on', 'off'].includes(codegraphArm)) {
    throw new Error('Invalid --codegraph-arm: expected on or off.');
  }
  for (const name of ['max-tokens', 'timeout-ms']) {
    const value = values[name];
    if (value !== undefined && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 2_147_483_647)) {
      throw new Error(`Invalid --${name}: expected an integer from 1 to 2147483647.`);
    }
  }

  let trace;
  let elapsedMs = null;
  let processExitCode = null;
  let processSignal = null;
  let stderrBytes = null;
  let timedOut = false;
  let launchFailed = false;
  if (mode === 'report') {
    trace = await observe(values.log === '-' ? process.stdin : createReadStream(values.log), () => null);
  } else {
    const prompt = await readFile(values.prompt);
    if (!prompt.toString().trim()) throw new Error('Prompt file is empty.');
    const args = ['exec', '--json', '--ephemeral', '--sandbox', 'read-only', '--cd', values.repo];
    if (values.model) args.push('--model', values.model);
    args.push('-');
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const child = spawn(values.codex, args, { windowsHide: true });
    const closed = new Promise(resolve => {
      child.on('error', () => { launchFailed = true; });
      child.once('close', (code, signal) => resolve([code, signal]));
    });
    stderrBytes = 0;
    child.stderr.on('data', chunk => { stderrBytes += chunk.length; });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') launchFailed = true;
    });
    child.stdin.end(prompt);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, Number(values['timeout-ms'] ?? 300_000));
    try {
      [trace, [processExitCode, processSignal]] = await Promise.all([observe(child.stdout, elapsed), closed]);
      elapsedMs = elapsed();
    } finally {
      clearTimeout(timer);
    }
  }

  const { answer, ...metrics } = trace;
  const { usage } = metrics;
  const totalTokens = usage?.input_tokens != null && usage?.output_tokens != null
    ? usage.input_tokens + usage.output_tokens
    : null;
  const uncachedInputTokens = usage?.cached_input_tokens != null && usage?.input_tokens != null &&
      usage.cached_input_tokens <= usage.input_tokens
    ? usage.input_tokens - usage.cached_input_tokens
    : null;
  const checks = {
    completed: metrics.outcome === 'completed' && metrics.completedTurns === 1,
    validJsonLines: metrics.malformedLines === 0,
    usageAvailable: totalTokens != null,
    processSucceeded: mode === 'report' || (!timedOut && !launchFailed && processExitCode === 0),
    requiredMatches: values.require.map(fragment => answer.includes(fragment)),
    forbiddenAbsent: values.forbid.map(fragment => !answer.includes(fragment)),
    codegraphArmMatches: codegraphArm === 'on' ? metrics.codegraphCalls.succeeded > 0
      : codegraphArm === 'off' ? metrics.codegraphCalls.attempted === 0 : null,
    withinTokenBudget: values['max-tokens'] === undefined ? null
      : totalTokens != null && totalTokens <= Number(values['max-tokens']),
  };
  const passed = checks.completed && checks.validJsonLines && checks.usageAvailable && checks.processSucceeded &&
    checks.requiredMatches.every(Boolean) && checks.forbiddenAbsent.every(Boolean) &&
    checks.codegraphArmMatches !== false && checks.withinTokenBudget !== false;
  console.log(JSON.stringify({
    schemaVersion: 1, mode, phase: values.phase, requestedModel: values.model ?? null, codegraphArm,
    ...metrics, totalTokens, uncachedInputTokens, elapsedMs, processExitCode, processSignal,
    stderrBytes, timedOut, launchFailed, checks, passed,
  }, null, 2));
  process.exitCode = passed ? 0 : 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
