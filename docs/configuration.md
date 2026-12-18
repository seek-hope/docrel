# Configuration Reference

DocRelay is configured through `.docrelay/config.yaml` in your project root and loaded by `loadConfig`.
Every field is optional; missing fields fall back to the defaults shown below.

```yaml
# Schema version — bump only when DocRelay asks you to (used for migrations)
version: 1

# Project name (defaults to the directory name)
project: my-project

# Documentation paths — directories (walked recursively) or single files
doc_dirs:
  - docs
  - README.md

# Optional document classes: file paths or directory prefixes. Unlisted
# documents remain standalone; generated takes precedence for overlaps.
generated_docs: []
architecture_docs: []

# Code directories scanned recursively for symbols
code_dirs:
  - src

# What to do when linked code changes, per documentation type:
strategies:
  inline: auto_update       # docstrings/JSDoc in source files
  standalone: auto_update   # markdown/rst/adoc/html sections
  generated: auto_update    # TypeDoc/OpenAPI output (re-runs the generator)
  architecture: mark_stale  # ADRs and design docs

# Optional Codegraph backend tuning
codegraph:
  command: codegraph   # binary name or path (must pass safety validation)
  maxFiles: 50         # deprecated — symbol enumeration now reads the codegraph
                       # index directly; retained for config compatibility
```

## Document classes

`generated_docs` and `architecture_docs` accept project-relative file paths or
directory prefixes. `scanDocs` applies these classifications before `ingestDocSections` persists the
sections. Every parsed section below a listed path receives that
`doc_type` during each scan; no filename convention is guessed. Paths outside
these lists remain `standalone`. Generator-backed sections use the `generated`
strategy and architecture/ADR sections use the `architecture` strategy.
Generated paths take precedence if both lists match.

## Strategies

| Strategy | Behavior when linked code changes |
|----------|-----------------------------------|
| `auto_update` | Rewrite the doc section automatically |
| `mark_stale` | Flag the section as stale; a human (or agent) reviews |
| `prompt` | Suggest the change without applying it (`standalone` only) |
| `ignore` | Leave the doc type alone entirely: exclude it from ingestion, stale cascades, review queues, coverage, and baseline verification |

Ignored types remain local database history only. Their pre-existing stale rows and mappings cannot block acceptance. Re-enable a type and run a fresh scan to resume monitoring.

Per doc-type allowed values:

- `inline`: `auto_update`, `mark_stale`, `ignore`
- `standalone`: `auto_update`, `mark_stale`, `prompt`, `ignore`
- `generated`: `auto_update`, `mark_stale`, `ignore`
- `architecture`: `mark_stale`, `ignore`

## Validation

Run `doc-relay config validate` to pre-flight your config with `validateConfig`. It reports:

- **errors** for code directories that don't exist or escape the project root
- **warnings** for doc paths that don't exist (many projects have no `docs/`
  directory — scanning treats missing paths as `skippedMissing`, not failures)
- a **warning** when `version` is newer than the installed DocRelay supports

Configs with an *older* schema version are migrated automatically: the stale
`version` field is stripped and the remaining fields are merged over defaults
(with a warning telling you to update the file when convenient).

Invalid YAML or schema-invalid values never crash a run — DocRelay logs a
warning and falls back to defaults for that file.

## What DocRelay writes where

| Path | Contents |
|------|----------|
| `.git/docrelay.db` | the SQLite database (WAL mode) — delete with `doc-relay reset` |
| `.docrelay/config.yaml` | your configuration |
| `.docrelay/baseline.json` | accepted code/doc/mapping snapshot, explicit confirmed and rejected relationships, raw signatures, body hashes, and identity aliases — commit this; updated by `check --accept`, mapping decisions, sync, and `ack` |
| `.docrelay/mappings.json` | export for CodeGraph's `doc_refs` (`export-mappings`; auto-refreshed once present) |
| `.docrelay/backup-*.db` | database snapshots (`backup`, auto-rotated) |
| `.docrelay/watch.pid` | watch daemon PID (`watch --daemon`) |
| `.docrelay/watch-failed` | marker written when a watch scan fails (cleared by the next successful scan; surfaced by `status`) |
| `.docrelay/watch-crashed` | marker written when the filesystem watcher dies (cleared when a new watch starts; surfaced by `status`) |

The database lives inside `.git/` deliberately: it is local state, never
something to commit. Ignore the `.docrelay/` directory while allowing the two
repository-owned files:

```gitignore
.docrelay/*
!.docrelay/config.yaml
!.docrelay/baseline.json
```

Generated backups, PID files, watch markers, and temporary files remain local.
The baseline is an auditable acceptance record: review its changes in pull
requests, and protect who may update it in high-assurance workflows. It is
not a semantic proof for unlinked docs or weak fuzzy mappings; `status`
reports the monitored coverage explicitly.
