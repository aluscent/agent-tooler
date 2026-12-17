---
title: Troubleshooting
description: Fixes for the most common Agent Tooler issues.
---

## "Agent Tooler not initialized"

Run `agent-tooler init` in your project directory first.

## Indexing is slow

Check that `node_modules` and other large directories are excluded (they are, if gitignored). Use `--quiet` to reduce output overhead.

## MCP hits `database is locked`

Current builds shouldn't: Agent Tooler bundles its own Node runtime and uses Node's built-in `node:sqlite` in WAL mode, where concurrent reads never block on a writer. If you still see it:

- **You're on an old (pre-0.9) install.** Reinstall to get the bundled runtime — `curl -fsSL https://raw.githubusercontent.com/aluscent/agent-tooler/main/install.sh | sh` (macOS/Linux), `irm https://raw.githubusercontent.com/aluscent/agent-tooler/main/install.ps1 | iex` (Windows), or `npm i -g @aluscent/agent-tooler@latest`.
- **`agent-tooler status` shows `Journal:` other than `wal`** — WAL couldn't be enabled on this filesystem (common on network shares and WSL2 `/mnt`), so reads can block on writes. Move the project (with its `.codegraph/` folder) onto a local disk.

## MCP server not connecting

Your agent starts the server itself, so you don't launch it by hand. Make sure the project is initialized and indexed (`agent-tooler status`) and that the path in your MCP config is correct. If it still won't connect, re-run `agent-tooler install` to rewrite the config.

## Missing symbols

The MCP server auto-syncs on save (wait a couple of seconds). Run `agent-tooler sync` manually if needed. Check that the file's language is [supported](/agent-tooler/reference/languages/) and isn't inside a `.gitignore`d or default-excluded directory (e.g. `node_modules`, `dist`). `agent-tooler status` names indexed files whose symbols are missing, with what to run, and `agent-tooler files --json` shows the error for a file that couldn't be parsed. After an upgrade, an index built by the older version can lack what the new one finds: run `agent-tooler index` ([After an upgrade](/agent-tooler/guides/indexing/#after-an-upgrade)).

## Sharing one checkout between Windows and WSL

Don't point both at the same `.codegraph/`: the background-server lock and the SQLite index are tied to the OS that wrote them, and SQLite locking across the WSL2/Windows filesystem boundary is unreliable (WSL reports it as a `disk I/O error`). For a project on a Windows drive (a `/mnt/c/…` path), WSL keeps its own index automatically: an index first built from WSL goes in `.codegraph-wsl/`, leaving `.codegraph/` to Windows. An index already in `.codegraph/` stays where it is, so if Windows built that one, give WSL its own by setting `CODEGRAPH_DIR=.codegraph-wsl` in WSL and running `agent-tooler init` there. `CODEGRAPH_DIR` always picks the name when set, on either side. Agent Tooler skips any sibling `.codegraph-*` directory when indexing and watching, so the two never trip over each other.
