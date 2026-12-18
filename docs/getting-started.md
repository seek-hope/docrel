# Getting Started with DocRelay

DocRelay keeps code and documentation in sync by treating their relationship
like a database: symbols are rows, doc sections are rows, and the mappings
between them are foreign keys with CASCADE behavior.

## Prerequisites

- **Node.js ≥ 22.12**; CI verifies the current Node 22, 24, and 26 release lines
- A git repository (DocRelay stores its database at `.git/docrelay.db`)
- Optional: [Codegraph](https://github.com/colbymchenry/codegraph) for
  richer symbol tracking. Without it, DocRelay falls back to its builtin
  regex-based extractor automatically.

## Install

```bash
npm install -g doc-relay
# Both binaries are provided: doc-relay and docrelay
```

On npm >= 12, install scripts are blocked by default. This is not a problem on
major platforms — `better-sqlite3` v13 bundles N-API prebuilds (Linux, macOS,
Windows, musl; x64 and arm64) that need no build step. On platforms without a
prebuild, DocRelay detects the missing binding at startup and prints
remediation steps; the short fix is
`npm install -g doc-relay --allow-scripts=better-sqlite3`.

## Initialize a project

```bash
cd your-project
doc-relay init
```

`init` performs these steps:

1. Creates the `.docrelay/` directory
2. Writes `.docrelay/config.yaml` (edit `doc_dirs`/`code_dirs` if needed)
3. Creates the SQLite database at `.git/docrelay.db`
4. Installs git hooks (pre-commit, post-commit, pre-push, prepare-commit-msg)
5. Detects your AI coding agent and writes its DocRelay integration in the
   agent's own format (`.mcp.json` + rules file, or `.codex/config.toml` +
   `AGENTS.md` for Codex) — skip with `--no-integrate`
6. Runs the first scan of code symbols
7. Runs the first scan of documentation and auto-links

After `init`, review the first scan's mappings with `doc-relay review`, then
accept the starting point:

```bash
doc-relay check --accept
# Commit .docrelay/config.yaml and .docrelay/baseline.json.
```

The baseline makes verification independent of the local SQLite database.
DocRelay detects signature changes, implementation-only edits, documentation
edits, and strong-mapping additions. Mechanical rewrites run through `sync`;
semantic prose still requires a human or agent review before `ack`.

## The daily loop

```bash
doc-relay status    # linked and strongly-linked coverage, docs, sync %
doc-relay check --fresh --strict   # current worktree vs accepted baseline
doc-relay sync --all-stale         # mechanical CASCADE updates
doc-relay ack --doc docs/api.md#login  # reviewed prose needs no edit
doc-relay review    # audit unlinked symbols and mapping evidence
```

After you refactor code, ask what broke:

```bash
doc-relay impact src/auth.ts
```

DocRelay reports exactly which doc sections reference the changed symbols —
and `sync` can rewrite inline docstrings and standalone sections for you.

## With an AI agent

If you use Claude Code, Codex, OpenCode, or another MCP-capable agent, the
MCP server exposes the same operations as tools the agent can call on your
behalf. See [mcp-integration.md](mcp-integration.md).

## Housekeeping

```bash
doc-relay gc --dry-run      # preview removal of symbols gone from the code
doc-relay gc                # garbage-collect them (two-pass, safe)
doc-relay backup            # snapshot the database (auto-rotates old backups)
doc-relay health            # 14-point system check (config, DB, hooks, ...)
```

## Next steps

- [CLI reference](cli-reference.md) — every command and flag
- [Configuration](configuration.md) — `.docrelay/config.yaml` options
- [Architecture](architecture.md) — how the relational model works
