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

## Repeat the Red Meridian exploration comparison

From standalone PowerShell 7, with the local CodeGraph build registered in
Codex under `codegraph` and the Red Meridian checkout indexed, run:

```powershell
pwsh -NoProfile -File ./scripts/agent-eval/red-meridian-ab.ps1 -Pairs 2
```

By default the script looks for a sibling `RedMeridian` checkout. It requires a
clean working tree and checks the commit before and after runs. Use `-RepoPath`
for a different checkout. The default model is `gpt-6.2-sol`. Two pairs make
four model calls. The first pair runs CodeGraph on first so startup problems
surface before spending a run on the off arm. The second reverses that order. Use
`-CheckOnly` to verify local setup without a model call. Use
`-ExploreMaxChars 8000` for a separate experiment that caps the on arm's explore
output budget. A capped run uses direct mode so its setting reaches the engine
and requires that the checkout have no active CodeGraph writer. Default runs
use normal shared-daemon mode and can reuse the checkout's running server.
The server can return more characters than the budget, up to 1.5 times that
value, and the override applies to explore responses only.

The script checks both MCP configurations and toggles the server per process.
Keep the standalone CodeGraph CLI off PATH for both arms. Every run gets the
same prompt and answer checks, and is timed by the same wrapper. The prompt
asks the agent to start with CodeGraph explore when available. This measures
assisted retrieval. On runs require a live CodeGraph connection at startup and
a successful tool call during the turn. Approvals are set to `never` for both
arms and the agent's shell remains in the read-only sandbox. Every run
starts a fresh `--ephemeral` session, disables memory reads and generation,
and disables Codex history persistence through per-invocation settings.
These settings are recorded in the manifest. Server-side prompt caching
can still affect cached token counts and timing.

A failed comparison check stops the experiment. An otherwise valid run above
`-MaxTokens` is recorded and still included in the paired comparison. The
threshold does not limit live usage.

The output directory defaults to a new folder under the system temp directory.
It contains a manifest with the target commit and model, a CSV row for every
run, a CSV with on-minus-off deltas for each pair, and JSON reports with
CodeGraph tool names and result sizes. Raw JSONL and stderr stay in that
directory and may contain source code. Share the CSVs or JSON reports when
comparing results.

## Benchmark the test selector

On the machine with the prepared Red Meridian fixture at `505d184`, run:

```powershell
pwsh -NoProfile -File ./scripts/agent-eval/red-meridian-ab.ps1 -Task test-selection -Pairs 1
```

The script uses the indexed checkout in
`node_modules/.cache/red-meridian-benchmark-505d184/snapshot` by default.
The fixture has one unstaged comment change inside `CompleteConstruction`.
Both arms answer the same question about that diff. The baseline uses Git
and repository reads. The treatment is instructed to run the fork's
`select-tests` command, and its trace must show a successful invocation
that returns `TimedConstruction`. Both arms run with CodeGraph MCP disabled.
Add `-CheckOnly` to validate the fixture and CLI without a live model call.
The first pair is a smoke test for selector-assisted evaluation.
The benchmark supplies an invocation-scoped Git ownership exception for the
verified fixture so Windows sandbox ownership does not add Git retries.

Summarize a completed run locally without making another model call:

```powershell
./scripts/agent-eval/read-benchmark-trace.ps1 -RunDirectory $reportFolder | Format-Table -Wrap
```

The summary lists completed commands and MCP calls in completion order,
with status and result size. Commands can contain repository paths or
arguments, so keep the summary local when those are sensitive.
