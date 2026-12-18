# DocRelay — Code-Documentation Relational Sync

[**中文**](README.zh-CN.md)

[![CI](https://github.com/seek-hope/docrel/actions/workflows/ci.yml/badge.svg)](https://github.com/seek-hope/docrel/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/doc-relay)](https://www.npmjs.com/package/doc-relay)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)

**Treat documentation like a database.** DocRelay applies relational database concepts — foreign keys, CASCADE updates, CHECK constraints — to keep code and documentation in sync automatically. No manual annotations required.

When you refactor code, DocRelay identifies which documentation sections need updating for your AI agent (or you), and can apply mechanical changes automatically.

## What "in sync" means

DocRelay distinguishes three kinds of work:

- **Mechanical updates** — inline docstrings and documented signatures can be
  rewritten directly; generated docs re-run their generator.
- **Review** — implementation changes, edited prose, new strong mappings, and
  ambiguous refactor candidates enter a review queue. A human or agent must
  confirm that the prose still describes the behavior.
- **Durable verification** — `.docrelay/baseline.json` is a committed snapshot
  of the last accepted code, docs, and strong mappings. `check --fresh`
  reconstructs current state before comparing, so CI gets the same verdict
  without a local database or changelog history.

```bash
doc-relay scan
doc-relay review                    # inspect automatic mappings
doc-relay check --accept            # accept the reviewed initial state
# Commit .docrelay/config.yaml and .docrelay/baseline.json.

# Daily loop after code changes:
doc-relay check --strict --fresh
doc-relay sync --all-stale
doc-relay ack --doc docs/api.md#login  # after reviewing unchanged prose
```

The baseline records evidence, not semantic proof. Unlinked documentation and
weak fuzzy matches are visible in `status` and `review`; they are not silently
counted as monitored.

## How It Works

```
┌──────────┐     ┌──────────────┐     ┌──────────┐
│  Code    │────▶│   DocRelay     │────▶│   Docs   │
│ changes  │     │  .docrelay.db  │     │ updated  │
└──────────┘     └──────┬───────┘     └──────────┘
                        │
                 ┌──────▼───────┐
                 │  Codegraph   │
                 │  (symbol     │
                 │   tracking)  │
                 └──────────────┘
```

| Database Concept | DocRelay Equivalent |
|-----------------|-------------------|
| Primary Key | Location-based Symbol ID — `SHA256(lang:fqn:kind)`; conservative rename/move migration preserves links and adds an old-ID alias |
| Foreign Key | Symbol ↔ Doc Section mapping (JOIN table) |
| ON UPDATE CASCADE | Signature or implementation change → linked docs update or require review (configurable per doc type) |
| CHECK constraint | Git hooks scan the current worktree and compare it with the committed accepted baseline |
| WAL Log | Full changelog tracking every symbol mutation |

DocRelay uses [Codegraph](https://github.com/colbymchenry/codegraph) to enumerate symbols and follows unique rename/move evidence itself — same-body renames at one location, same-signature moves, and unique implementation fingerprints. Ambiguous candidates stay separate for review.

## Quick Start

### Installation

```bash
npm install -g doc-relay
```

> **npm >= 12:** install scripts are blocked by default, but DocRelay's
> SQLite driver (`better-sqlite3` v13) ships N-API prebuilds for all major
> platforms, so global installs work out of the box. On exotic platforms
> without a prebuild, a source build is required — if `doc-relay` fails to
> start with a "native binding was not built" message, run
> `npm install -g doc-relay --allow-scripts=better-sqlite3`.

### First Use in a Project

```bash
cd your-project

# One-step initialization (config + DB + git hooks + scan)
doc-relay init

# Check documentation health
doc-relay status
```

### CLI Commands

| Command | Description |
|---------|-------------|
| `doc-relay init` | One-step setup: config, database, git hooks, codebase scan |
| `doc-relay status` | Total/strong-link coverage, monitored docs, local sync, durable verification |
| `doc-relay check` | Compare docs against the accepted baseline; `--fresh` scans first, `--strict` gates CI |
| `doc-relay check --accept` | Accept a clean, reviewed working tree into `.docrelay/baseline.json` |
| `doc-relay impact <files...>` | Show which docs are affected by changed files |
| `doc-relay sync --symbol <id>` | CASCADE-update docs linked to a symbol (accepts a bare name) |
| `doc-relay ack --doc <id>` / `--all` | Acknowledge reviewed accurate sections (accepts `file#anchor`) |
| `doc-relay ack --removed <id>` | Accept a removed section and relationships absent from the complete observation |
| `doc-relay confirm` | Approve pending mappings (supports `--all`) |
| `doc-relay reject` | Reject pending mappings (supports `--all`, `--pattern`) |
| `doc-relay link create --symbol <id> --doc <id>` | Create a manual mapping |
| `doc-relay diff <symbol_id>` | View change history for a symbol |
| `doc-relay history` | Audit trail of confirm/reject decisions (`--limit`, `--symbol`, `--format`) |
| `doc-relay scan` | Scan codebase and discover symbols (`--incremental`, `--dry-run`) |
| `doc-relay review` | Review queue for stale/pending documentation |
| `doc-relay watch` | Watch the codebase and re-scan on change (`--daemon` for background) |
| `doc-relay health` | 14-point health check (config, DB, hooks, codegraph, freshness) |
| `doc-relay export-mappings` | Export `.docrelay/mappings.json` for CodeGraph integration |
| `doc-relay install-hooks` | Install pre-commit, post-commit, pre-push, prepare-commit-msg hooks |
| `doc-relay annotate-commit` | Append the DocRelay summary to a commit message (prepare-commit-msg hook) |
| `doc-relay integrate` | Auto-detect your AI agent and write its DocRelay config |
| `doc-relay gc` | Garbage-collect symbols no longer found in the codebase |
| `doc-relay backup` / `doc-relay restore` | Back up or restore the DocRelay database |
| `doc-relay reset` | Re-initialize the database from scratch (destructive, `--force`) |
| `doc-relay config show/validate` | Inspect or validate configuration |
| `doc-relay mcp` | Start the MCP server on stdio (used by agent MCP configs) |
| `doc-relay update` | Update DocRelay to the latest version via npm |

### MCP Server (AI Agent Integration)

Add to your agent's MCP configuration:

```json
{
  "mcpServers": {
    "docrelay": {
      "command": "npx",
      "args": ["-y", "doc-relay", "mcp"],
      "env": {
        "DOCRELAY_PROJECT_ROOT": "${workspaceFolder}"
      }
    }
  }
}
```

Running `doc-relay integrate` writes this configuration for you (Claude Code, Codex, OpenCode, Oh My Pi, and others are auto-detected).

DocRelay exposes 18 MCP tools mirroring the CLI: `docrelay_status`, `docrelay_check`, `docrelay_impact`, `docrelay_sync`, `docrelay_sync_all`, `docrelay_link`, `docrelay_confirm`, `docrelay_reject`, `docrelay_ack`, `docrelay_diff`, `docrelay_history`, `docrelay_scan`, `docrelay_review`, `docrelay_integrate`, `docrelay_watch`, `docrelay_watch_status`, `docrelay_refresh`, `docrelay_health`.

### Configuration (`.docrelay/config.yaml`)

```yaml
project: my-project
doc_dirs:
  - docs
  - README.md
code_dirs:
  - src
strategies:
  inline: auto_update       # Docstrings in source — rewrite directly
  standalone: auto_update   # Markdown docs — exact signature replacement; prose needs review
  generated: auto_update    # TypeDoc/OpenAPI — re-run generator
  architecture: mark_stale  # Architecture docs — flag for review only
```

## End-to-End Example

```
User: "Rename login() to authenticate() across the project"

Agent calls: docrelay_impact(paths=["src/auth.ts"])
→ Returns:
  - 1 symbol affected: login (function)
  - 3 docs linked:
    • src/auth.ts (inline docstring) — will be auto-updated
    • docs/api.md § Authentication (standalone) — will be rewritten
    • docs/architecture/security.md (architecture) — will be marked stale

Agent refactors code → login() → authenticate()

Agent calls: docrelay_sync("auth:login")
  ├─ Inline docstring ✅ updated in src/auth.ts
  ├─ docs/api.md section ✅ rewritten with new signature
  └─ docs/architecture/security.md ⚠️ marked stale

Pre-commit hook: docrelay_check --strict --fresh
→ security.md is stale → User decides to review

Commit auto-annotated:
  DocRelay: 1 symbol changed, 2 docs synced, 1 doc flagged for review
```

### Git Hook Behavior

| Hook | Action |
|------|--------|
| **pre-commit** | `doc-relay check --strict --fresh` — scan the worktree and block unreviewed drift |
| **post-commit** | `doc-relay scan --incremental` + `doc-relay impact` — refresh observations and surface affected docs |
| **pre-push** | `doc-relay check --strict --fresh` — repeat the durable verification before pushing |

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Layer 3: Agent Adapter                   │
│  Claude Code (MCP)  │  OpenCode (MCP)  │  Any Agent (CLI)  │
├─────────────────────────────────────────────────────────────┤
│                    Layer 2: DocRelay Core                     │
│  Impact Analyzer  │  CASCADE Engine  │  Git Hooks          │
├─────────────────────────────────────────────────────────────┤
│                    Layer 1: Data Store                      │
│  .git/docrelay.db (SQLite)  │  .docrelay/ config & mappings     │
├─────────────────────────────────────────────────────────────┤
│                    Layer 0: Symbol Backend                  │
│              Codegraph (symbol identity tracking)           │
└─────────────────────────────────────────────────────────────┘
```

### Project Structure

```
src/
├── index.ts              # MCP Server entry (18 tools, stdio transport)
├── cli.ts                # CLI entry (26 commands, commander.js)
├── db/                   # SQLite data layer
│   ├── connection.ts     # Singleton connection (WAL mode, FK enabled)
│   ├── schema.ts         # 6 tables + indexes + migrations
│   ├── symbols.ts        # CRUD for code symbols
│   ├── docs.ts           # CRUD for documentation sections
│   ├── mappings.ts       # FK join table + JSON export
│   ├── review-history.ts # Confirm/reject audit trail
│   └── statements.ts     # Prepared-statement cache
├── codegraph/client.ts   # Codegraph MCP stdio client
├── discovery/            # Symbol & doc discovery
│   ├── scanner.ts        # Auto-discover symbols from codegraph index
│   ├── doc-scanner.ts    # Walk doc dirs, parse into sections
│   ├── doc-parser.ts     # Markdown/RST/AsciiDoc/HTML section parsers
│   └── auto-linker.ts    # Zero-annotation symbol↔doc linking
├── sync/                 # CASCADE sync strategies
│   ├── engine.ts         # Orchestrator — routes by doc_type
│   ├── inline.ts         # Docstring/JSDoc updater
│   ├── standalone.ts     # Markdown section rewriter
│   └── generated.ts      # Generator trigger (TypeDoc, OpenAPI)
├── tools/                # MCP tool handlers
│   ├── status.ts, check.ts, impact.ts, ack.ts, link.ts, diff.ts, …
├── git/hooks.ts          # pre-commit, post-commit, pre-push, prepare-commit-msg
└── utils/                # hash.ts (SHA256 IDs), config.ts (YAML parser)
```

### Tech Stack

| Component | Technology |
|-----------|-----------|
| Language | TypeScript (ES2023, NodeNext, ESM) |
| MCP Server | `@modelcontextprotocol/sdk` |
| Database | SQLite via `better-sqlite3` |
| Symbol Backend | Codegraph MCP Server (`colbymchenry/codegraph`) |
| CLI | `commander` |
| Git | native hooks (shell scripts in `.git/hooks`) |
| Tests | `vitest` (1,405 tests, 95%+ statement coverage, enforced thresholds) |

## Codegraph Integration

DocRelay uses [Codegraph](https://github.com/colbymchenry/codegraph) as its symbol intelligence backend:

- **Auto-discovery**: Scans codegraph index to populate the `symbols` table
- **Change tracking**: Detects signature changes via codegraph's symbol identity
- **Impact analysis**: Resolves changed files to symbols in the local SQLite index, then follows reviewed symbol↔document mappings; it does not require a CodeGraph impact RPC
- **`doc_refs` field**: A [lightweight PR](https://github.com/colbymchenry/codegraph/pull/6) adds `doc_refs` to CodeGraph's impact response — reads `.docrelay/mappings.json` if present

```bash
# Generate the file CodeGraph reads:
doc-relay export-mappings
# → writes .docrelay/mappings.json

# Now codegraph_analyze_impact responses from that CodeGraph integration can include:
# "doc_refs": [{"doc_file": "docs/api.md", "symbol_name": "login", ...}]
```

## Documentation

- [Getting started](docs/getting-started.md) — install, init, the daily loop
- [CLI reference](docs/cli-reference.md) — all 26 commands and flags
- [Configuration](docs/configuration.md) — `.docrelay/config.yaml` options
- [MCP integration](docs/mcp-integration.md) — agent setup and all 18 tools
- [CI/CD integration](docs/ci.md) — GitHub Actions, GitLab CI, status badges
- [Architecture](docs/architecture.md) — the relational sync model

## FAQ

**Do I need to annotate my code?** No. Codegraph discovers symbols and DocRelay parses docs for code references, building mappings automatically without code annotations.

**What languages are supported?** Symbol discovery uses Codegraph when available (37+ languages). The builtin extractor supports TypeScript/JavaScript, Python, Go, and Rust; inline doc collection supports JSDoc, Python docstrings, Go doc comments, and Rust `///` comments. Mechanical rewrites are conservative and language-specific.

**What if I don't use an AI agent?** DocRelay works standalone. The CLI exposes mapping and monitored-document coverage. Git hooks run the same fresh baseline verification without an agent; prose still requires human review.

**Can I customize sync behavior?** Yes. Each doc type (inline, standalone, generated, architecture) has its own strategy in `.docrelay/config.yaml` — choose between `auto_update`, `mark_stale`, `prompt`, or `ignore`.

**Is this ready for production?** DocRelay is beta-quality (v0.3.x). The DB layer, MCP server, CLI, git hooks, and watch mode are covered by an extensive automated test suite (1,405 tests, >95% statement coverage) and run in CI on Node 22/24/26. Areas still maturing: performance at very large scale and broader language ecosystem testing.

## Contributing

See [CHANGELOG.md](CHANGELOG.md) for release history and [UPGRADE.md](UPGRADE.md) for the engineering roadmap.

```bash
git clone https://github.com/seek-hope/docrel.git
cd docrel
npm install
npm test          # full suite with coverage gates
npm run lint      # eslint (flat config)
npm run build     # → dist/
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development workflow,
quality gates, and release process. Security reports: [SECURITY.md](SECURITY.md).

## License

MIT

<!-- Chinese version: see README.zh-CN.md -->
