# Git-assisted Explore and contribution evaluation

All new behavior is opt-in. Restart the MCP server after changing the environment. The prototype uses the existing index and the installed Git executable. It downloads no models, runs locally, and leaves no model files in the repository.

| Setting | Effect |
| --- | --- |
| `CODEGRAPH_EXPLORE_HISTORY` unset or `off` | Standard Explore. No Git history scan. |
| `observe` | Compute adaptive proposals. The answer remains unchanged. |
| `history` | Score repeatedly co-edited paths using log(1 + count). |
| `adaptive` | Use shared coefficients, plus a local adjustment if it passes validation. |
| `CODEGRAPH_EXPLORE_REFERENCE_GUARD=1` | Independently allow a short prefix of same-file constant definitions in a pinned, compact section. |
| `CODEGRAPH_EXPLORE_DEBUG=/private/path/trace.jsonl` | Write query diagnostics, including proposed history hints. Traces can contain private paths and queries. |

## How it works

The first eligible query in a worker checks the repository root and reads at most 500 first-parent Git records. Raw NUL-delimited paths, file modes and status flags supply the evidence. No commit messages, author names, diffs or historical file contents are needed. A worker caches up to four project snapshots in memory. Each eligible query checks HEAD and a changed HEAD rebuilds the bounded window. Uncommitted edits are not training data. An indexed subdirectory of a larger checkout, missing Git, unsupported flags, an oversized log or a Git timeout falls back to ordinary graph retrieval. Linked worktrees must be indexed at their own root. There is no rename tracking. A large change ages the window but contributes no links.

A history example uses one modified file to predict its modified companions. Each row uses only earlier commits. The candidate pool combines up to 12 neighbors and 24 recent files. It never injects the label. Training keeps rows with at least one reachable companion and more than five candidates. The 11 features encode test role, shared directory, test versus implementation, filename overlap, extension and language-family matches, frequency, recency, co-edit count and two conditional co-edit rates. The shared weights come from earlier, project-balanced training windows for Agent Tooler, Spark, Spark RAPIDS, 3Dmol.js and Lucide. No library is needed at runtime.

The local optimizer minimizes listwise cross-entropy, regularized toward the shared weights. Below 80 supported rows it uses the shared model. Otherwise the most recent quarter of supported rows is set aside. The local adjustment is multiplied by n / (n + 100), where n is the training count. It must gain more than two percentage points in recall@5 on the reserved rows. The accepted coefficients stay frozen until the next rebuild. This gate is conditional on reachable positives. It measures a different quantity from unconditional two-path recall. It never estimates the probability of a successful edit or a saved read.

History uses only explicitly pinned files or named anchors. Two prior co-edits are required. The model can move optional files within consecutive groups of at most 12, with a penalty of 0.35 per original rank. Named, direct, central, generated and flow evidence is protected. Up to two additional indexed paths can appear as leads within the existing target. A proposed hint in diagnostics need not fit the final answer. These paths never count as delivered source.

The independent reference guard looks for up to three earlier one-line constants reached by reference edges from a delivered named body. It skips lines held by the session and uses at most 320 spare characters within the file and response ceilings. It only adds to intact cluster sections in tiers without the detailed completeness signal. Disable it for strictly comparable runs against the original renderer.

## Reproduce

Use Node 22.12 through 24 and Git. Build the patched tool and create a separate source-only target at the tested revision. Use a fresh checkout for each study. These commands assume Bash from the tool root.

```bash
npm ci
npm run build
git clone --local --no-checkout . ../target
git -C ../target sparse-checkout init --no-cone
git -C ../target sparse-checkout set --no-cone '/src/'
git -C ../target checkout --detach a925b25e38f6a2a2e3c4734f1b682669d3d63246
CODEGRAPH_NO_DAEMON=1 node dist/bin/codegraph.js init -y --local-only ../target
node scripts/benchmarks/explore-answers/history-replay.mjs ../target > ../replay.json
node scripts/benchmarks/explore-answers/history-coverage.mjs ../target > ../coverage.json
```

Replay predicts two paths from up to 500 earlier changes for each eligible commit among the last 300. Misses and changes with no predictions remain in the denominator. This is path prediction before current-file filtering. The coverage probe deliberately selects indexed paths with repeated co-edits and asks two query shapes per path. It checks activation and answer changes, not relevance. Use the existing Explore sweep for broader compatibility. Refit the shared coefficients with Python and NumPy using `python3 scripts/benchmarks/explore-answers/fit-history.py /path/to/numeric-lab`. The inputs are the five numeric matrices in the accompanying research bundle. They are unnecessary for production use.

## Live benchmark

The next command uses the signed-in Codex CLI, transmits the selected context to the configured model and consumes usage. Only use a disposable, approved public-code target, a clean profile and a private output directory. The working directory should be outside the target. CLI profiles may expose other tools. This runner requests read-only operation with shell tools off and an MCP allowlist of Explore and Node. It requests `gpt-6.3-astra` with `max`. The six tasks are deliberately small, single-file TypeScript edits. Every prompt specifies the first Explore query and permits a follow-up Node read.

```bash
node scripts/agent-eval/history-live.mjs ../target ../private-runs
```

The runner uses all six permutations of the three arms, in task order. Each arm gets a fresh process. Baseline uses ordinary Explore, adaptive enables history at the same target, and bounded adds the existing 8,000-character target. The target allows bounded overshoot up to 12,000. Index building, grading and calibration are outside the measured turn. Optional zero-based start and exclusive stop positions select part of a run. For the separate diagnostic use `node scripts/agent-eval/history-live.mjs ../target ../private-guard 17 18 --guard`.

Review the generated edits before executing them. Grade only in a disposable isolated environment. The grader uses a restricted Node child process with an empty environment and a timeout. Node permissions alone are insufficient isolation for hostile input. Neither the target nor this checkout is patched by the grader.

```bash
node scripts/agent-eval/history-grade.mjs ../target ../private-runs --reviewed
node scripts/agent-eval/history-summary.mjs ../private-runs
```

Every unpatched control must fail a behavioral assertion. Every candidate must apply via unique exact replacements, pass syntax and semantic checks for the edited file, and satisfy its independent assertions. The supplied monitor reads final turn usage. Total tokens include cached inputs and output. Uncached input subtracts cached input once. Reasoning tokens are already part of output. Do not equate characters, cached tokens, elapsed time, cost and contribution correctness. Preserve failures and report incomplete triples separately. Keep raw prompts, event streams and CLI state private.
