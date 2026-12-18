# DocRelay CLI Reference

The CLI is available as both `doc-relay` and `docrelay` (identical binaries).
All commands operate on the current project (the nearest directory containing
`.docrelay/config.yaml`, or `DOCRELAY_PROJECT_ROOT` if set).

## Setup

### `init [--no-hooks] [--no-scan] [--no-integrate] [--force]`
One-step setup: config, database, git hooks, agent integration, first scan.
`--force` overwrites existing config and hooks.

### `install-hooks [--force]`
Install (or reinstall) the git hooks in `.git/hooks/` without the other
init steps.

### `integrate [--agent <name>] [--dry-run] [--list]`
Detect your AI coding agent (claude-code, codex, cursor, opencode, hermes,
gemini, antigravity, kiro, oh-my-pi) and write its DocRelay configuration
(`.mcp.json` plus a rules-file section). `--list` shows detected agents;
`--dry-run` previews without writing. See
[mcp-integration.md](mcp-integration.md).

## Inspection

### `status [--format json|markdown]`
Health dashboard backed by `docrelayStatus`: total and strong-link coverage, monitored-doc percentage,
per-type monitored coverage, sync state, and watch state. Strong links are
confirmed mappings or automatic mappings with confidence ≥ 0.7; weak
suggestions do not count as monitored. `docCoverage` reports `inline`,
`standalone`, `generated`, and `architecture` totals and monitored counts
separately, so inline coverage cannot hide sparse standalone documentation.
Counts use the latest complete observation, excluding historical DB rows from
older extractor results.
When watch mode has recorded a failure, status surfaces it: `watch.failed`
(last scan failure, cleared by the next successful scan) and
`watch.crashed` (the filesystem watcher died — restart `doc-relay watch`).

### `health [--format json|markdown|ci]`
14-point system check implemented by `docrelayHealth`. It covers config existence/parse/validation, DB queryability and
file/directory writability, schema version (a newer-than-supported database
fails with upgrade guidance), codegraph availability, symbol/doc counts,
stale-doc ratio, scan freshness, pending unsynced changes, git-hook
installation, orphaned-mapping integrity (with `gc` guidance), and the durable
accepted baseline. `formatHealthCI` and `formatHealthMarkdown` render its report
for CI annotations and human-readable summaries. Each failing check includes
its remediation command. Exits 1 when unhealthy.

### `check [--strict] [--fresh] [--accept] [--file <file>] [--format json|markdown|ci|shields]`
Compare the current scan against `.docrelay/baseline.json` through `docrelayCheck`.
`filterCheckReport` scopes the returned report for `--file` while retaining
`globalPassed` and `globalDrift`. A missing or malformed baseline is unverified, never "all in sync". `--fresh` scans code and
docs before checking and is used by the pre-commit/pre-push hooks. `--strict`
exits 1 for drift, stale sections, or a missing baseline (exit 2 is an
infrastructure failure). With `--file`, `passed` describes that file's scope;
`globalPassed` and `globalDrift` preserve the project-wide result. Resolve mechanical updates with `sync`, then use
`ack` for reviewed sections whose prose remains accurate.

`--accept` scans and accepts a clean, reviewed tree as the durable baseline.
Review automatic mappings with `review` first, then commit both
`.docrelay/config.yaml` and `.docrelay/baseline.json`. Once a baseline exists,
acceptance requires confirmed mappings: automatic relationships cannot replace
accepted or rejected review decisions, even after the local database is deleted.
Ordinary scans restore those durable decisions after auto-linking, but never move
this acceptance boundary.

### `impact <paths...> [--format json|markdown|ci]`
Show which documentation sections are affected by the given changed files through `docrelayImpact`.
`--format ci` emits GitHub warning/error annotations.
Accepts multiple paths (e.g. from `git diff --name-only`).

### `diff <symbol_id> [--format json|markdown]`
Show the changelog for a symbol (signature changes, renames, sync events).
`<symbol_id>` may be the full ID or a unique bare symbol name.

### `history [--limit n] [--symbol <id>] [--format json|markdown]`
Show the review history: an append-only audit trail of every confirm/reject
decision, with actor attribution (`cli` or `mcp`). Newest first, `--limit`
defaults to 50 (max 1000). Entries survive deletion of the referenced
mapping, symbol, or doc section — deleted entries fall back to raw IDs.

### `review [--format markdown|json|detailed] [-S|--side-by-side] [--cleanup]`
Audit mapping quality: unlinked symbols, orphaned doc sections, implied
references. `--cleanup` deletes orphaned sections (whose files are gone),
their cascaded mappings, and rejected mappings older than 30 days.

## Mutation

### `scan [--no-docs] [--dry-run] [--incremental]`
Scan code and docs with `scanProject`, update the database, and run the auto-linker.
`--incremental` skips files unchanged since the last scan, including doc
ingest and auto-linking (both delta-filtered the same way), so an unchanged
project re-scans in a fraction of the full-scan time. If changed files suggest
a rename/move or overload, incremental mode retries as a complete scan to
preserve identity. `--dry-run` performs read-only extraction and parsing: it
writes no symbols, docs, mappings, exports, watermarks, or baseline. Normal
scans exit 1 when code extraction or document traversal is incomplete.

### `sync --symbol <id>` | `sync --all-stale`
Apply CASCADE updates with `syncSymbol` or `syncAllStale` to documentation linked to a symbol (or every stale
section). `--symbol` accepts the full ID or a unique bare symbol name. Behavior per doc type is configured via `strategies` in
[config.yaml](configuration.md). If a standalone section has no mechanically
recoverable signature, it remains stale for explicit review; file timestamps
are not treated as semantic approval. Externally edited sections that already
contain the new signature also require `ack` before their prose is accepted.

### `link <create|delete> --symbol <id> --doc <id> [--type <rel>]`
Create or delete a symbol↔doc mapping manually with `docrelayLink`. `--symbol` accepts the full
ID or a unique bare name; `--doc` accepts the full ID, `file#anchor`, or a
unique bare anchor (ambiguous input prints a candidate list). Relationship types:
`describes` (default), `references`, `generates`, `contracts`.
Creating the same mapping twice is an idempotent upsert. Manual links are
recorded as `confirmed` (user-asserted evidence), so the auto-linker's
prune pass never removes them and staleness cascades may flow through
them; mappings created by `link create` before v0.3.1 are still `auto` —
re-run the command to confirm them.

### `confirm [--symbol <id> --doc <id> [--type <rel>]] [--all]`
Mark auto-generated mappings as human-confirmed with `docrelayConfirm` and publish that decision to
an existing accepted baseline.

### `reject [--symbol <id> --doc <id> [--type <rel>]] [--all] [--pattern <text>]`
Mark auto-generated mappings as rejected with `docrelayReject` and remove that relationship from an
existing accepted baseline. Other mappings to the same section are unaffected.
Rejections are stored in the baseline and survive fresh clones.
`--pattern` rejects every mapping whose symbol name contains the given substring.

### `ack --doc <id>` | `ack --removed <id>` | `ack --all`
Acknowledge stale doc sections as accurate after manual review with `docrelayAck`. `--doc`
accepts the full ID, `file#anchor` (e.g. `docs/api.md#login`), or a unique
bare anchor, and sets their status back to `in_sync`. Use this when a linked
symbol change marks a section stale, but the text needs no edits (for example
a loose auto-link to a symbol the section never quotes). `confirm` and
`reject` operate on mappings and do not clear section staleness; `ack`
completes the sync workflow: run `sync`, review what it could not rewrite,
then `ack` the sections that are already accurate. `ack` never accepts a new
mapping implicitly; use `confirm` or `reject` for that decision.

`ack --removed docs/api.md#login` explicitly accepts a removed section and any
linked code relationships absent from the last complete observation. Use it
for deleted docs or deleted inline docstrings. It is mutually exclusive with
`--doc`. Removal decisions appear in the baseline diff for review.

### `gc [--dry-run] [--force]`
Garbage-collect symbols no longer found in the codebase with `docrelayGc`. GC requires a complete,
successful full scan; failed, partial, incremental, or truncated scans refuse
to run even with `--force`. Two-pass: stale first, delete on the next
consecutive complete miss — nothing disappears without a warning period.

**Scan-collapse guard**: if the pre-GC scan re-discovered fewer than half of
the tracked symbols (and the database tracks at least 20), GC assumes the
extractor saw a broken or stale view of the repo — not a real mass
deletion — and refuses to run (exit 1, no changes, dry runs included).
Re-run `doc-relay scan` (or `codegraph sync` when using Codegraph) and
retry; pass `--force` only when the mass deletion was intentional.

## Automation

### `watch [--debounce <ms>] [--daemon]`
Watch code and doc directories with `startWatch`; re-scan and re-link on change. `--daemon`
writes `.docrelay/watch.pid` for process managers.

### `annotate-commit <commit-msg-file>`
Append a DocRelay summary line to a commit message (used by the
prepare-commit-msg hook).

### `export-mappings`
Write `.docrelay/mappings.json` for CodeGraph's `doc_refs` integration.
Once the file exists it is kept fresh automatically: every `scan` (and
watch-mode scan) plus `link` / `confirm` / `reject` mutations rewrite it,
so the consumer never reads a silently stale snapshot.

## Maintenance

### `backup [--output <path>] [--keep <n>]`
Snapshot the database to `.docrelay/backup-<timestamp>.db`. Afterwards, older
backups in the same directory are pruned to the `n` most recent
(default 10; `--keep 0` disables pruning). Only `backup-*.db` files are ever
pruned.

### `restore <backup-path> [--force]`
Restore the database from a backup. The current database is first copied to
`<db>.pre-restore` as a safety net. The backup path must be inside the
project.

### `config show` | `config validate`
`show` prints the resolved config (defaults merged with your overrides);
`validate` pre-flights `.docrelay/config.yaml` for common misconfigurations.

### `reset [--force]`
Delete the DocRelay database and re-run migrations (destructive).

### `update`
Update the globally-installed DocRelay to the latest npm release. Works
outside an initialized project (it wraps `npm install -g` and touches
nothing project-local). For safety it refuses to run when the resolved
`npm` binary lives in an unexpected location or the configured registry
is not the default npm registry.

### `mcp`
Start the MCP server on stdio. Agent configs invoke this for you — see
[mcp-integration.md](mcp-integration.md).

## Environment variables

- `DOCRELAY_PROJECT_ROOT` — operate on a different project directory than
  the current working directory.
- `DOCRELAY_NO_UPDATE_CHECK` / `NO_UPDATE_NOTIFIER` — disable the background
  npm update check (useful for CI and offline environments).
- `DOCRELAY_DB_TIMEOUT` — SQLite busy timeout in milliseconds (how long a
  DocRelay process waits for `.git/docrelay.db` when another process —
  watch mode, an MCP server, or a git hook — holds the write lock).
  Defaults to 5000.
- `DOCRELAY_DEBUG=1` — include stack traces in error output. By default the
  CLI prints one sanitized line for unexpected failures
  (`DocRelay: unexpected error: …`); the flag adds the full stack for
  debugging and bug reports.

## Exit codes

- `0` — success (or, for `check`/`health`, everything healthy)
- `1` — failure; for `check --strict`: stale docs, baseline drift, or a missing/invalid accepted baseline
- `2` — `check` could not run at all (infrastructure error, e.g. a locked
  database). The git hooks use this to print retry/diagnosis guidance
  instead of the stale-docs message
