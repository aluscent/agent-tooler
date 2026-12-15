# Codex evaluation and monitoring

Run the monitor from a CodeGraph checkout with Node 22 or newer and an authenticated
Codex CLI. Create a plain-text prompt file for each task. The live runner starts a
fresh, single-turn, read-only Codex process. It leaves the user's Codex configuration
in effect, including CodeGraph MCP if installed. That lets you evaluate the same
setup you use locally.

```sh
node scripts/agent-eval/codex-monitor.mjs run --phase exploration --repo ./target --prompt explore.txt --require 'PriceSpec.scala' --max-tokens 50000 > explore-report.json
node scripts/agent-eval/codex-monitor.mjs run --phase design --repo ./target --prompt design.txt > design-report.json
node scripts/agent-eval/codex-monitor.mjs report --phase mixed --log existing-run.jsonl
```

The phase is a label for the whole run. Use a focused prompt for each phase. For
a design task that needs the findings of exploration, include a fixed exploration
summary in the design prompt. Each run pays its own startup and context costs. Use
`mixed` for one run with multiple phases. Replay expects JSONL from one fresh
`codex exec --json` run. Resumed usage can include earlier turns, and a raw JSONL
file can contain source code or sensitive tool output.

| Metric | What it shows |
| --- | --- |
| Input, cached input, cache-write input, output and reasoning tokens | Counts reported by Codex where available. Cached input and reasoning are breakdowns of input and output respectively. Total is input plus output. |
| Uncached input tokens | Input minus cached input when both are reported. |
| Elapsed time, first event and first answer | Live process timing. First answer is the first completed agent message, which can be a progress message. |
| Activity counters | CodeGraph calls, other MCP, shell reads, test commands, other commands, plans, reasoning items, file changes and other visible events. Shell categories use command text heuristics. |
| Argument and result bytes | UTF-8 bytes visible in completed events. These indicate which calls return lots of context. Actual model context, tokenization and truncation can differ. |
| Tool failures, stream errors and unfinished items | Signals for retries or interrupted work. |
| Item duration | Time between observed start and completion. Replay has no timing. Parallel item durations can overlap. |

Codex supplies aggregate usage for the run. Its stream has no exact token allocation
for individual tools, repo exploration inside a mixed run, or hidden reasoning
steps. Optional counts that Codex omits appear as `null`. The output contains
metrics and check outcomes only. The monitor keeps prompts, command text, tool
payloads and final answers out of its reports.

For a comparison, use the same prompt, target commit, Codex version, model, and
answer checks for both arms. Set `--model` on both live runs. Enable the MCP server
named `codegraph` for the on arm and disable it for the off arm. Pass
`--codegraph-arm on` and `--codegraph-arm off` respectively in either live or
replay mode. The monitor validates the observed trace and leaves server
configuration to the runner. The on arm requires a successful, completed
CodeGraph MCP result. The off arm fails on any observed CodeGraph MCP attempt,
including failed and unfinished calls. This check covers calls to the MCP
server named `codegraph`. Keep the standalone CodeGraph CLI unavailable in the
off environment as well if it would otherwise be accessible.

Compare tool payload bytes, cached and uncached input, output, wall time, and
answer checks together. Use repeated runs if you need to estimate variance in
live model behavior.

The command exits nonzero on incomplete runs, missing usage, malformed JSONL,
process failures and failed checks. Repeat `--require` or `--forbid` to check
case-sensitive substrings in the final agent message. These are deterministic
checks for evidence such as expected paths and symbols. Use the test selection
suite to validate graph behavior directly. `--max-tokens` checks reported usage
after the run has finished. Exceeding it fails the report, and the run can
already have spent those tokens. The live timeout defaults to five minutes and
is configurable with `--timeout-ms`.

The pull request workflow runs the multilingual test selection suites and
replays synthetic Codex events to check aggregation, privacy and budgets. CI
uses no Codex account or model calls. Live runs are initiated on demand.
