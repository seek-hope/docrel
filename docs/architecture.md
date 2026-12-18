# DocRelay Architecture

DocRelay applies relational-database concepts to code↔documentation
synchronization. This document explains the model and the major components.

## The relational model

| Database concept | DocRelay equivalent |
|------------------|---------------------|
| Primary key | Location-based symbol ID — `SHA256(lang:fqn:kind)`; conservative rename/move migration preserves relationships and retains an old-ID alias |
| Foreign key | `mappings` join table linking symbols to doc sections |
| ON UPDATE CASCADE | Signature or implementation change → automatic mechanical update or explicit review (per-type strategy) |
| CHECK constraint | Git hooks scan the current worktree and compare against the committed accepted baseline |
| WAL log | `changelog` table recording every symbol mutation |

The ID deliberately contains `file::name`, so the hash alone is not an
identity-tracking mechanism. `planSymbolIdentityMigrations` and
`applySymbolIdentityMigration` consider only one-to-one evidence on a complete scan: a unique same-location rename with the same normalized
body, a same-signature move, or a unique normalized implementation
fingerprint. A match transfers mappings,
review history, changelog, and inline sections in one deferred-FK transaction
and records a `symbol_aliases` entry. Ambiguous candidates remain independent
symbols; no links are guessed.

## Durable accepted baseline

`.docrelay/baseline.json` is repository state: commit it together with
`.docrelay/config.yaml`. It stores current signature/body hashes, doc content
hashes, and cascade-eligible mappings. Explicit `confirmed` and `rejected`
relationship arrays preserve review decisions, including weak confirmed links.
The SQLite database remains a local cache and audit trail.

`check --fresh` scans before comparing through `compareWithBaseline`. Consequently a fresh clone with an
empty database reaches the same verdict as the developer's checkout. Ordinary
scans never advance the baseline. `check --accept` establishes an initially
reviewed tree; later acceptance requires confirmed mappings, so fresh automatic
relationships cannot overturn accepted or rejected decisions after a database
rebuild. `publishMappingDecision` applies `confirm`/`reject` changes without
advancing unrelated code or prose snapshots. Successful sync and explicit `ack`
advance only the sections that were actually updated or reviewed. `ack` cannot
implicitly accept a new mapping. Confirmed and rejected
relationships are both durable, so a fresh clone does not resurrect rejected
links as new review work. `ack --removed`
accepts a deleted section and any code relationships proven absent by the
last complete observation. A document-only edit is reviewable, not silently
treated as a code change. Baseline writes are atomic and use an SQLite
immediate transaction plus expected-snapshot checks to prevent lost reviews.
Database decisions roll back when baseline publication fails. A shared symbol
snapshot advances only after every locally stale section referencing it has
been reviewed, so partial acknowledgement cannot approve a sibling section.

Body hashes detect implementation-only edits. They trigger semantic review;
code whitespace is normalized while string/template literal contents and their
whitespace are preserved. Comments and Python docstrings are excluded.
Unreadable files, stale index rows, directory failures, and traversal limits
make fresh verification incomplete instead of producing a partial-tree pass.
Function signatures that exceed the structural capture window and unreadable
implementation bodies fail closed. Long type/interface declarations are read
by balanced delimiters instead of the function-line cap. Arrow functions with
block or expression bodies receive implementation fingerprints; regular
expression and string/template contents remain observable.
DocRelay does not infer that a narrative paragraph is correct merely because
a signature is unchanged. Signature replacement and generated-doc reruns are
mechanical operations, not proof of semantic equivalence.

## Database schema (SQLite, WAL mode)

The database lives at `.git/docrelay.db` (local state, never committed).

- **symbols** — one row per discovered code symbol (id, name, kind, project,
  location, signature hash, raw signature, normalized body hash, metadata,
  timestamps)
- **doc_sections** — one row per parsed documentation section (id, file,
  anchor, content hash, doc type, status: `in_sync` / `stale` / `draft`)
- **mappings** — foreign keys with `ON DELETE CASCADE`; review status:
  `auto` (generated), `confirmed` (human-approved), `rejected`; plus a
  `confidence` score recording the auto-link evidence strength (0.4 prose
  mention … 1.0 exact heading), refreshed on every scan. Staleness cascades
  (a signature change marking docs stale) travel only through `confirmed`
  mappings or `auto` mappings with confidence ≥ 0.7 — weak auto links are
  review candidates and never block commits on their own
- **changelog** — append-only record of symbol mutations and sync outcomes
- **review_history** — append-only audit trail of confirm/reject decisions
  (actor-attributed); deliberately has **no** foreign keys so the trail
  survives deletion of the referenced entities
- `metadata` — key/value store (last scan time, complete-observation IDs,
  and configured ignored document types)
- **symbol_aliases / doc_aliases** — accepted identity transitions; old symbol
  IDs remain resolvable, and inline document identities follow rename/move
- Schema v8 adds body fingerprints and both alias tables; v6→v8 migrations
  preserve existing symbols, mappings, and changelog entries.

Foreign keys are enforced (`PRAGMA foreign_keys = ON`), so deleting a symbol
or doc section cascades to its mappings automatically (`review_history`
excepted, by design).

## Pipeline

```
code files ──▶ extractors ──▶ symbols table ──┐
                                               ├─▶ auto-linker ──▶ mappings
doc files ───▶ doc parser ──▶ doc_sections ───┘
                                               │
        change detection ◀─────────────────────┘
               │
               ▼
        sync engine ──▶ per-type strategy ──▶ inline / standalone /
                                              generated / architecture
```

1. **Extraction** — `CodegraphExtractor` when Codegraph is available,
   otherwise the builtin regex extractor. The codegraph extractor enumerates
   symbols by reading the index database (`.codegraph/codegraph.db`)
   directly — exhaustively, not via the relevance-ranked `codegraph_explore`
   retrieval API — and re-captures signatures from source with the exact
   routine the builtin extractor uses. Complete signature capture supports
   comments, string delimiters, long declarations, and Python headers; both
   extractors canonicalize exported const-arrow declarations as functions.
   Unsupported index nodes (fields, imports, properties) are excluded. An
   incomplete index falls back to a complete builtin scan, even when residual
   indexed symbols exist. A missing or broken index therefore cannot produce
   an unverified green result.
2. **Doc parsing** — pluggable parsers for Markdown, reStructuredText,
   AsciiDoc, and HTML, producing sections with `codeRefs` (backtick
   references, `link:`/`xref:` annotations, inferred mentions).
3. **Auto-linking** — matches doc references to symbols by name, with
   disambiguation by file stem and confidence scoring; ambiguous matches
   are left unreviewed rather than guessed. Each completed pass also
   prunes `auto` mappings the current evidence no longer justifies
   (confirmed/rejected rows are never touched), so links created by older
   looser scorers or edited-away doc text do not accumulate.
4. **Change detection** — scans compare signature and implementation hashes;
   changed symbols flip strongly linked docs to `stale` per the CASCADE model.
   A fresh check uses only IDs observed by a complete successful scan, so a
   deleted file cannot look healthy merely because its old DB row remains.
   Failed/truncated scans fail verification and cannot drive `gc`.
5. **Sync engine** — routes each stale section to its strategy:
   - `inline` rewrites the docstring/JSDoc in the source file (state-machine
     based, no regex-fragile edits; generated sections carry a hash guard)
   - `standalone` rewrites Markdown-style sections (or `prompt`/`mark_stale`)
   - `generated` re-runs the detected generator (TypeDoc, OpenAPI)
   - `architecture` is only ever flagged for human review

## Surfaces

| Surface | Entry point | Consumers |
|---------|-------------|-----------|
| CLI (26 commands) | `doc-relay` / `docrelay` binaries | humans, CI, shell-driven agents |
| MCP server (18 tools) | `doc-relay mcp` (stdio) | MCP-capable AI agents |
| Git hooks (4) | `.git/hooks/` | every commit/push |
| Watch daemon | `doc-relay watch [--daemon]` | long-running local sync |

All four surfaces share the same `src/tools/` implementations, so behavior
is identical whether a human, a hook, or an agent drives it.

## Failure philosophy

- **Fail open where blocking would be worse**: git hooks skip their checks
  (with a warning) only when the project is uninitialized. A locked or broken
  initialized database is an infrastructure failure, never a healthy verdict.
- **Fail closed where correctness matters**: a database error during
  `check` is reported as unhealthy, never as "all docs in sync".
- **Never guess mappings**: ambiguous auto-link candidates stay unreviewed;
  only explicit or high-confidence links are created.
- **Sanitize at boundaries**: error messages shown to MCP/CLI clients never
  contain absolute paths; full details stay in server-side logs.
