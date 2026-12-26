---
title: Your First Graph
description: Build an index and run your first queries against it.
---

Once Agent Tooler is installed, building and exploring a graph takes a few commands.

## Index a project

```bash
cd your-project
agent-tooler init
```

`agent-tooler init` creates the `.codegraph/` directory and builds the full graph in the same step — one command, done. From there a native file watcher keeps the index in sync on every change, so you rarely need to rebuild by hand. When you do want to:

```bash
agent-tooler index          # full re-index
agent-tooler sync           # incremental update of changed files
```

## Check it worked

```bash
agent-tooler status
```

This reports the node/edge/file counts, the active SQLite backend, and the journal mode — a quick health check that the index is ready.

## Run a query

Reach for `agent-tooler explore` first — a natural-language question or a bag of symbol names returns the relevant source plus the call paths between those symbols in a single shot (the same output the `codegraph_explore` tool gives your agent):

```bash
agent-tooler explore "how does login work"
agent-tooler explore "who calls handleRequest?"
```

A question about one symbol, like the second, gets that symbol's source and every line that uses it, each with the function it sits in.

For narrower, scriptable lookups there are focused commands:

```bash
agent-tooler query UserService          # find symbols by name
agent-tooler callers handleRequest      # what calls a function
agent-tooler callees handleRequest      # what a function calls
agent-tooler impact AuthMiddleware      # what a change would affect
```

These four each accept `--json` for machine-readable output. See the full [CLI reference](/agent-tooler/reference/cli/).

## Hand it to your agent

With a `.codegraph/` directory present and an agent configured (see [Installation](/agent-tooler/getting-started/installation/)), your agent uses the [MCP tools](/agent-tooler/reference/mcp-server/) automatically — no extra step.
