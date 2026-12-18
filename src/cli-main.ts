import { Command, CommanderError } from 'commander';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDb, closeAllDbs } from './db/connection.js';
import { runMigrations } from './db/schema.js';
import { loadConfig, validateConfig } from './utils/config.js';
import { CodegraphClient } from './codegraph/client.js';
import type { SymbolExtractor } from './extractors/interface.js';
import { docrelayStatus } from './tools/status.js';
import { docrelayCheck, filterCheckReport, formatCheckMarkdown, formatCheckCI, formatCheckShields } from './tools/check.js';
import { docrelayImpact, formatImpactMarkdown, formatImpactCI } from './tools/impact.js';
import { docrelayLink, docrelayConfirm, docrelayReject } from './tools/link.js';
import { installHooks, prepareCommitMsg } from './git/hooks.js';
import { exportMappingsJson } from './db/mappings.js';
import { readLastScanAt } from './discovery/scanner.js';
import { checkForUpdates, isNewer } from './utils/update-check.js';
import { DOCRELAY_VERSION } from './version.js';
import { DOCRELAY_DEBUG } from './utils/error-log.js';
import { detectAgent } from './agents/detector.js';
import type { AgentKind } from './agents/detector.js';
import { integrate } from './agents/integrate.js';
import { stringify as stringifyYaml } from 'yaml';
import {
  errMsg as errMsgSupport,
  createExtractor,
  scanWithFallback,
  isProjectInitialized as isProjectInitializedSupport,
  findProjectRoot,
  runDocsPipeline,
  refreshMappingsExportIfPresent,
} from './cli-support.js';
import { restoreBaselineDecisions } from './sync/baseline.js';

const program = new Command();
const projectRoot = findProjectRoot();

/** Safe error message: handles null, undefined, string, and non-Error throws.
 *  Sanitizes absolute filesystem paths to prevent information disclosure. */
// Thin project-bound wrappers around the testable helpers in cli-support.ts.
const errMsg = (e: unknown): string => errMsgSupport(e, projectRoot);

/** True once an intentional exit() was requested — in the test harness the
 *  mocked process.exit throws, and the top-level parseAsync catch uses this
 *  flag to rethrow that signal instead of treating it as a crash. */
let exitRequested = false;

/** Exit with database cleanup — ensures WAL checkpointing completes.
 *  The OS reaps the CodeGraph MCP child process on parent exit;
 *  error-path exits don't need an explicit async close. */
function exit(code: number): never {
  exitRequested = true;
  try { closeAllDbs(); } catch { /* best effort */ }
  process.exit(code);
}

// F23: Register exit handler for synchronous WAL checkpointing.
// better-sqlite3's db.close() is synchronous (including WAL checkpoint),
// so the 'exit' event is safe. If a future version adds async behavior,
// index.ts:374 shows how to register a 'beforeExit' handler with a grace
// period. Keep 'exit' as a last-resort synchronous cleanup.
process.on('exit', () => {
  try { closeAllDbs(); } catch { /* best effort */ }
});

// ── Lazy CLI context — init only when a command actually needs it ──
// --help and --version skip config/DB/codegraph entirely.

let config!: ReturnType<typeof loadConfig>;
let db!: ReturnType<typeof getDb>;
let extractor!: SymbolExtractor;
let codegraph!: CodegraphClient;
let _ctxReady = false;

/** Shared extractor factory — used by ensureContext, scan, and gc.
 *  Tries Codegraph first, falls back to builtin regex extractor.
 *  Diagnostics are handled by CodegraphClient.preflight(), so we stay quiet. */

/**
 * Run a scan but fall back to the builtin regex extractor when the chosen
 * extractor (codegraph) returns zero symbols while the code directories do
 * contain source files. The codegraph binary may exist yet produce an
 * unparseable `explore` output, resulting in a silent tool-wide failure;
 * this closes that gap by re-scanning with the builtin extractor.
 * Returns the fallback scan report when a fallback happened.
 */

const isProjectInitialized = (): boolean => isProjectInitializedSupport(projectRoot);

/** Guard: commands that need project state exit with clear guidance. */
function requireProject(): void {
  if (!isProjectInitialized()) {
    console.error('Not initialized. Run `doc-relay init` first to set up DocRelay for this project.');
    exit(1);
  }
}

async function ensureContext(opts?: { allowUninitialized?: boolean; infraExitCode?: number }): Promise<void> {
  if (_ctxReady) return;
  // Guard against running commands outside an initialized project,
  // except for init (which creates the project) and config (read-only).
  if (!opts?.allowUninitialized) requireProject();
  try {
    config = loadConfig(projectRoot);
    db = getDb(projectRoot);
    runMigrations(db);
    codegraph = new CodegraphClient(config.codegraph?.command, projectRoot);
    extractor = await createExtractor(codegraph, config, projectRoot);
    _ctxReady = true;
  } catch (err: any) {
    // An initialization failure (corrupt/unopenable DB, failed migration)
    // is an infrastructure error, never a staleness verdict — `check`
    // passes infraExitCode 2 so the git hooks print infra guidance
    // instead of wrongly declaring docs stale.
    console.error('DocRelay initialization failed:', errMsg(err));
    exit(opts?.infraExitCode ?? 1);
  }
}

program
  .name('docrelay')
  .description('Code-Documentation Relational Sync System')
  .version(DOCRELAY_VERSION);

// Route commander's own exits (--help, --version, usage errors) through the
// top-level catch as CommanderError instead of direct process.exit calls,
// so the crash safety net can tell intended exits apart from real failures.
program.exitOverride();

program
  .command('init')
  .description('Initialize DocRelay in the current project (config + DB + hooks + agent + scan)')
  .option('--no-hooks', 'Skip installing git hooks')
  .option('--no-scan', 'Skip the initial code and documentation scan')
  .option('--no-integrate', 'Skip auto-detecting and configuring your AI coding agent')
  .option('--force', 'Overwrite existing config and hooks')
  .action(async (opts) => {
    try {
      await ensureContext({ allowUninitialized: true });
      notifyIfOutdated().catch(() => {}); // fire-and-forget update check
      const configPath = path.join(projectRoot, '.docrelay', 'config.yaml');
      const docrelayDir = path.join(projectRoot, '.docrelay');
      const steps: string[] = [];

      // 1. Create .docrelay/ directory with restrictive permissions (0o700)
      fs.mkdirSync(docrelayDir, { recursive: true, mode: 0o700 });
      steps.push('Created .docrelay/ directory');

      // 2. Write default config if missing (or --force)
      if (!fs.existsSync(configPath) || opts.force) {
        const existedBefore = fs.existsSync(configPath);
        const defaultConfig = `# DocRelay configuration — https://github.com/seek-hope/docrel
# Schema version (auto-upgraded on new doc-relay releases)
version: 1

project: ${path.basename(projectRoot)}

# Documentation paths — directories or individual files
doc_dirs:
  - docs
  - README.md

# Generator-backed reference docs and architecture/ADR paths (optional)
generated_docs: []
architecture_docs: []

# Code directories — each is scanned recursively for symbols
code_dirs:
  - src

# Sync strategies per doc type:
#   auto_update  — rewrite the doc section automatically
#   mark_stale   — flag as stale, let a human review
#   prompt       — suggest changes but don't apply them
#   ignore       — skip this doc type entirely
strategies:
  inline: auto_update       # mechanical docstring/signature updates
  standalone: auto_update   # exact documented-signature replacements
  generated: auto_update    # TypeDoc / OpenAPI / generated docs
  architecture: mark_stale  # architecture decision records

# Optional: Codegraph integration for richer symbol data
# codegraph:
#   command: codegraph      # path or binary name
#   maxFiles: 50            # deprecated; enumeration reads the index directly
`;
        fs.writeFileSync(configPath, defaultConfig, 'utf-8');
        steps.push(`${opts.force && existedBefore ? 'Overwrote' : 'Created'} .docrelay/config.yaml`);
      } else {
        steps.push('.docrelay/config.yaml already exists (use --force to overwrite)');
      }

      // 3. Initialize database
      db.pragma('journal_mode = WAL');
      db.pragma('foreign_keys = ON');
      steps.push('Initialized database (.git/docrelay.db)');

      // 4. Install git hooks (unless --no-hooks)
      if (opts.hooks) {
        installHooks(projectRoot, opts.force);
        steps.push('Installed git hooks (pre-commit, post-commit, pre-push, prepare-commit-msg)');
      } else {
        steps.push('Skipped git hooks (run \'doc-relay install-hooks\' later)');
      }

      // 5. Auto-detect and configure AI coding agent (unless --no-integrate)
      if (opts.integrate !== false) {
        const detected = detectAgent();
        if (detected.kind !== 'unknown') {
          const result = await integrate(projectRoot, detected.kind, false);
          steps.push(`Configured ${detected.name} integration — ${result.summary}`);
        } else {
          steps.push('No supported AI coding agent detected — run \'doc-relay integrate\' later');
        }
      } else {
        steps.push('Skipped agent integration (run \'doc-relay integrate\' later)');
      }

      // 6. Scan codebase (unless --no-scan) — symbols AND documentation, so a
      // freshly initialized project has doc sections and mappings immediately
      // (previously docs were only ingested by the first explicit `scan`).
      if (opts.scan) {
        const available = await extractor.isAvailable();
        if (available) {
          const report = await scanWithFallback(extractor, db, config, projectRoot);
          const pipeline = await runDocsPipeline(db, config, projectRoot, undefined, report.scannedIds);
          steps.push(`Scanned codebase: ${report.totalSymbols} symbols, ${report.newSymbols} new`);
          steps.push(`Scanned docs: ${pipeline.docs.totalSections} sections, ${pipeline.autoLink.totalMatched} auto-linked`);
        } else {
          steps.push('Skipped scan: no extractor available (run \'doc-relay scan\' later)');
        }
      } else {
        steps.push('Skipped scan (run \'doc-relay scan\' later or omit --no-scan)');
      }

      // 6. Summary
      console.log('DocRelay initialized!\n');
      steps.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
      console.log(`\nNext: doc-relay status   — check documentation health`);
    } catch (err: any) {
      console.error('Init failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('health')
  .description('Run a comprehensive system health check')
  .option('--format <format>', 'Output format: json, markdown, or ci', 'markdown')
  .action(async (opts) => {
    try {
      await ensureContext();
      const { docrelayHealth, formatHealthCI, formatHealthMarkdown } = await import('./tools/health.js');
      const report = await docrelayHealth(db, projectRoot, () => codegraph.isAvailable(), DOCRELAY_VERSION);
      if (opts.format === 'json') {
        console.log(JSON.stringify(report, null, 2));
      } else if (opts.format === 'ci') {
        process.stdout.write(formatHealthCI(report));
      } else {
        console.log(formatHealthMarkdown(report));
      }
      if (!report.healthy) exit(1);
    } catch (err: any) {
      console.error('Health check failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('status')
  .description('Show health dashboard')
  .option('--format <format>', 'Output format: json or markdown', 'json')
  .action(async (opts) => {
    try {
      await ensureContext();
      notifyIfOutdated().catch(() => {}); // fire-and-forget update check
      const status = docrelayStatus(db, projectRoot);
      if (status.error) {
        console.error('Status query failed:', status.error);
        exit(1);
      }
      if (opts.format === 'markdown') {
        const watchLines: string[] = [];
        if (status.watch?.failed) {
          watchLines.push(`- ⚠ Watch: last scan failed at ${status.watch.failed.at} — ${status.watch.failed.error}`);
        }
        if (status.watch?.crashed) {
          watchLines.push('- ⚠ Watch: filesystem watcher crashed — re-run `doc-relay watch` to resume');
        }
        console.log(`## DocRelay Status
- Symbols: ${status.totalSymbols}
- Linked: ${status.linkedSymbols} (${status.linkedPercentage}%)
- Strongly linked: ${status.stronglyLinkedSymbols} (${status.stronglyLinkedPercentage}%)
- Monitored docs: ${status.monitoredDocs}/${status.totalDocs} (${status.monitoredDocPercentage}%)
- Monitored standalone: ${status.docCoverage.standalone.monitored}/${status.docCoverage.standalone.total} (${status.docCoverage.standalone.monitoredPercentage}%)
- Monitored inline: ${status.docCoverage.inline.monitored}/${status.docCoverage.inline.total} (${status.docCoverage.inline.monitoredPercentage}%)
- Docs in sync: ${status.syncedDocs}/${status.totalDocs} (${status.syncPercentage}%)
- Baseline: ${status.verification ?? 'local_only'}${status.baselineDrift ? ` (${status.baselineDrift} drift)` : ''}
- Pending changes: ${status.pendingChanges}${watchLines.length > 0 ? '\n' + watchLines.join('\n') : ''}`);
      } else {
        console.log(JSON.stringify(status, null, 2));
      }
    } catch (err: any) {
      console.error('Status failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('check')
  .description('Verify documentation against the durable accepted baseline (use --fresh for current worktree)')
  .option('--strict', 'Exit with code 1 if any docs are stale', false)
  .option('--file <file>', 'Check only a specific file')
  .option('--fresh', 'Scan current code and docs before checking (required by git hooks and recommended in CI)')
  .option('--accept', 'Accept a clean, fully reviewed working tree as the new committed baseline')
  .option('--format <format>', 'Output format: json, markdown, ci, or shields', 'json')
  .action(async (opts) => {
    try {
      await ensureContext({ infraExitCode: 2 });
      let observedIds: Set<string> | undefined;
      let observedDocIds: Set<string> | undefined;
      if (opts.fresh || opts.accept) {
        const scanExtractor = extractor;
        const report = await scanWithFallback(scanExtractor, db, config, projectRoot, true);
        const pipeline = await runDocsPipeline(db, config, projectRoot, undefined, report.scannedIds);
        if (report.failedDirs.length > 0 || pipeline.docs.failedFiles.length > 0 || !pipeline.docs.complete || !report.complete || !report.observedIds) {
          console.error(JSON.stringify({
            passed: false, staleDocs: [], verification: 'failed', baselineRequired: true,
            summary: `Fresh verification could not complete: ${report.failedDirs.length} code director(ies) and ${pipeline.docs.failedFiles.length} doc file(s) failed to scan.`,
            error: 'Fresh scan incomplete — fix extractor/read failures and retry.',
          }, null, 2));
          exit(2);
        }
        observedIds = new Set(report.observedIds);
        observedDocIds = new Set([...(pipeline.docs.observedIds ?? []), ...(report.observedInlineDocIds ?? [])]);
      }
      const report = docrelayCheck(db, { projectRoot, verify: true, accept: Boolean(opts.accept), observedIds, observedDocIds });
      // If the database query itself failed, report.error is set — treat
      // this as a hard failure regardless of staleDoc count or output format.
      if (report.error) {
        // Exit 2 (distinct from 1 = stale docs): the git hooks use this to
        // print infrastructure guidance instead of the stale-docs message.
        console.error('DocRelay check failed:', report.error);
        exit(2);
      }
      const outputReport = opts.file ? filterCheckReport(report, opts.file) : report;

      if (opts.format === 'markdown') {
        console.log(formatCheckMarkdown(outputReport));
      } else if (opts.format === 'ci') {
        console.log(formatCheckCI(outputReport));
      } else if (opts.format === 'shields') {
        console.log(formatCheckShields(outputReport));
      } else {
        console.log(JSON.stringify(outputReport, null, 2));
      }
      if (opts.strict && !outputReport.passed) {
        if (outputReport.verification === 'baseline_missing') {
          console.error('DocRelay: establish and commit the baseline with `doc-relay check --accept` after reviewing the initial scan.');
        }
        exit(1);
      }
    } catch (err: any) {
      // An intentional exit() above must keep its code (1 = stale, 2 =
      // infrastructure). In the test harness the mocked process.exit
      // throws; rethrow that signal instead of reclassifying it.
      if (exitRequested) throw err;
      console.error('Check failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('ack')
  .description('Acknowledge stale doc sections as accurate after manual review — sets status back to in_sync')
  .option('--doc <id|file#anchor>', 'Doc section ID, file#anchor, or unique anchor to acknowledge')
  .option('--removed <id|file#anchor>', 'Accept removal of a doc section and its reviewed code relationships')
  .option('--all', 'Acknowledge ALL stale doc sections', false)
  .action(async (opts) => {
    try {
      await ensureContext();
      if (!opts.all && !opts.doc && !opts.removed) {
        console.error('Error: --doc <id>, --removed <id>, or --all is required');
        exit(1);
      }
      if (opts.doc && opts.removed) {
        console.error('Error: --doc and --removed are mutually exclusive');
        exit(1);
      }
      // Lazy-loaded: keeps the ack module out of the startup path for every
      // other command, matching the sync engine pattern above.
      const { docrelayAck } = await import('./tools/ack.js');
      const report = docrelayAck(db, { docId: opts.doc, removedId: opts.removed, all: Boolean(opts.all) }, projectRoot);
      console.log(JSON.stringify(report, null, 2));
      if (report.notFound.length > 0) exit(1);
    } catch (err: any) {
      console.error('Ack failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('impact')
  .description('Show documentation affected by changed files')
  .argument('<paths...>', 'Changed file paths')
  .option('--format <format>', 'Output format: json, markdown, or ci', 'json')
  .action(async (paths: string[], opts) => {
    try {
      await ensureContext();
      const impact = docrelayImpact(db, paths, projectRoot);
      if (opts.format === 'markdown') {
        console.log(formatImpactMarkdown(impact));
      } else if (opts.format === 'ci') {
        process.stdout.write(formatImpactCI(impact));
      } else {
        console.log(JSON.stringify(impact, null, 2));
      }
    } catch (err: any) {
      console.error('Impact analysis failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('sync')
  .description('Sync documentation for a symbol, or all stale docs with --all-stale')
  .option('--symbol <id|name>', 'Symbol ID (or unique symbol name) to sync')
  .option('--all-stale', 'Sync all stale documentation sections')
  .action(async (opts) => {
    try {
      await ensureContext();
      // Lazy-loaded: the sync engine pulls in the inline/standalone/generated
      // updaters — the single heaviest module in the CLI graph (~20ms) — and
      // only this command needs it.
      const { syncSymbol, syncAllStale } = await import('./sync/engine.js');
      if (opts.allStale) {
        const result = await syncAllStale(db, codegraph, config, projectRoot);
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (!opts.symbol) {
        console.error('Error: --symbol <id> is required (or use --all-stale)');
        exit(1);
      }
      const result = await syncSymbol(db, config, opts.symbol, projectRoot, codegraph);
      console.log(JSON.stringify(result, null, 2));
    } catch (err: any) {
      console.error('Sync failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('link')
  .description('Manage a symbol-doc mapping (create or delete only; use confirm/reject to change review status)')
  .argument('<action>', 'create or delete')
  .option('--symbol <id|name>', 'Symbol ID or unique symbol name')
  .option('--doc <id|file#anchor>', 'Doc section ID, file#anchor, or unique anchor')
  .option('--type <type>', 'Relationship type', 'describes')  .action(async (action, opts) => {
    try {
      await ensureContext();
      if (!opts.symbol) { console.error('Error: --symbol <id> is required'); exit(1); }
      if (!opts.doc) { console.error('Error: --doc <id> is required'); exit(1); }
      if (!['create', 'delete'].includes(action)) {
        console.error(`Error: action must be 'create' or 'delete', got '${action}'`);
        exit(1);
      }
      const result = docrelayLink(db, {
        action: action as 'create' | 'delete',
        symbol_id: opts.symbol,
        doc_id: opts.doc,
        rel_type: opts.type,
      }, projectRoot);
      console.log(JSON.stringify(result, null, 2));
      if (result.action !== 'error') refreshMappingsExportIfPresent(db, projectRoot);
      if (result.action === 'error') exit(1);
    } catch (err: any) {
      console.error('Link failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('confirm')
  .description('Confirm auto-generated mappings as correct — sets review_status to confirmed')
  .option('--symbol <id|name>', 'Symbol ID or unique symbol name')
  .option('--doc <id|file#anchor>', 'Doc section ID, file#anchor, or unique anchor')
  .option('--type <type>', 'Relationship type', 'describes')
  .option('--all', 'Confirm ALL unreviewed (auto) mappings in bulk')
  .action(async (opts) => {
    try {
      await ensureContext();
      if (opts.all) {
        // Query unreviewed mappings directly (capped to prevent OOM on large DBs).
        // If there are more than 50000, subsequent runs will handle the rest.
        const unreviewed = db.prepare(`
          SELECT m.symbol_id, m.doc_id, m.rel_type
          FROM mappings m
          WHERE m.review_status = 'auto'
          LIMIT 50000
        `).all() as Array<{ symbol_id: string; doc_id: string; rel_type: string }>;

        if (unreviewed.length === 0) {
          console.log('No unreviewed mappings to confirm.');
          return;
        }

        let confirmed = 0;
        for (const m of unreviewed) {
          const result = docrelayConfirm(db, m.symbol_id, m.doc_id, m.rel_type, 'cli', projectRoot);
          if (result.action === 'updated') confirmed++;
        }
        if (confirmed > 0) refreshMappingsExportIfPresent(db, projectRoot);
        console.log(JSON.stringify({ confirmed, total: unreviewed.length }, null, 2));
        return;
      }
      if (!opts.symbol) { console.error('Error: --symbol <id> is required (or use --all)'); exit(1); }
      if (!opts.doc) { console.error('Error: --doc <id> is required (or use --all)'); exit(1); }
      const result = docrelayConfirm(db, opts.symbol, opts.doc, opts.type, 'cli', projectRoot);
      console.log(JSON.stringify(result, null, 2));
      if (result.action !== 'error') refreshMappingsExportIfPresent(db, projectRoot);
      if (result.action === 'error') exit(1);
    } catch (err: any) {
      console.error('Confirm failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('reject')
  .description('Reject auto-generated mappings as incorrect — sets review_status to rejected')
  .option('--symbol <id|name>', 'Symbol ID or unique symbol name')
  .option('--doc <id|file#anchor>', 'Doc section ID, file#anchor, or unique anchor')
  .option('--type <type>', 'Relationship type', 'describes')
  .option('--all', 'Reject ALL unreviewed (auto) mappings in bulk')
  .option('--pattern <pattern>', 'Reject mappings where symbol name matches this substring')
  .action(async (opts) => {
    try {
      await ensureContext();
      if (opts.all) {
        // Query unreviewed mappings (capped to prevent OOM on large DBs)
        const unreviewed = db.prepare(`
          SELECT m.symbol_id, m.doc_id, m.rel_type
          FROM mappings m
          WHERE m.review_status = 'auto'
          LIMIT 50000
        `).all() as Array<{ symbol_id: string; doc_id: string; rel_type: string }>;

        if (unreviewed.length === 0) {
          console.log('No unreviewed mappings to reject.');
          return;
        }

        let rejected = 0;
        for (const m of unreviewed) {
          const result = docrelayReject(db, m.symbol_id, m.doc_id, m.rel_type, 'cli', projectRoot);
          if (result.action === 'updated') rejected++;
        }
        if (rejected > 0) refreshMappingsExportIfPresent(db, projectRoot);
        console.log(JSON.stringify({ rejected, total: unreviewed.length }, null, 2));
        return;
      }

      if (opts.pattern) {
        // Query matching mappings (capped to prevent OOM)
        const matched = db.prepare(`
          SELECT m.symbol_id, m.doc_id, m.rel_type, s.name
          FROM mappings m
          JOIN symbols s ON s.id = m.symbol_id
          WHERE m.review_status = 'auto' AND s.name LIKE ?
          LIMIT 50000
        `).all(`%${opts.pattern}%`) as Array<{ symbol_id: string; doc_id: string; rel_type: string; name: string }>;

        if (matched.length === 0) {
          console.log(`No unreviewed mappings matching pattern '${opts.pattern}'.`);
          return;
        }

        let rejected = 0;
        for (const m of matched) {
          const result = docrelayReject(db, m.symbol_id, m.doc_id, m.rel_type, 'cli', projectRoot);
          if (result.action === 'updated') rejected++;
        }
        if (rejected > 0) refreshMappingsExportIfPresent(db, projectRoot);
        console.log(JSON.stringify({ rejected, total: matched.length, pattern: opts.pattern,
          names: matched.map(m => m.name) }, null, 2));
        return;
      }

      if (!opts.symbol) { console.error('Error: --symbol <id> is required (or use --all/--pattern)'); exit(1); }
      if (!opts.doc) { console.error('Error: --doc <id> is required (or use --all/--pattern)'); exit(1); }
      const result = docrelayReject(db, opts.symbol, opts.doc, opts.type, 'cli', projectRoot);
      console.log(JSON.stringify(result, null, 2));
      if (result.action !== 'error') refreshMappingsExportIfPresent(db, projectRoot);
      if (result.action === 'error') exit(1);
    } catch (err: any) {
      console.error('Reject failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('diff')
  .description('Show change history for a symbol')
  .argument('<symbol_id>', 'Symbol ID (or unique symbol name)')
  .option('--format <format>', 'Output format: json or markdown', 'json')
  .action(async (symbolId, opts) => {
    try {
      await ensureContext();
      const { docrelayDiff, formatDiffMarkdown } = await import('./tools/diff.js');
      const diff = docrelayDiff(db, symbolId);
      if (!diff.found) {
        console.error(diff.message || 'Symbol not found');
        exit(1);
      }
      if (opts.format === 'markdown' && diff.report) {
        console.log(formatDiffMarkdown(diff.report));
      } else {
        console.log(JSON.stringify(diff.report, null, 2));
      }
    } catch (err: any) {
      console.error('Diff failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('history')
  .description('Show review history: audit trail of confirmed/rejected mappings')
  .option('--limit <n>', 'Maximum entries to show (newest first)', '50')
  .option('--symbol <id|name>', 'Filter by symbol ID or unique name')
  .option('--format <format>', 'Output format: json or markdown', 'json')
  .action(async (opts: { limit: string; symbol?: string; format: string }) => {
    try {
      await ensureContext();
      const limit = Number.parseInt(opts.limit, 10);
      if (!Number.isFinite(limit) || limit < 1) {
        console.error('--limit must be a positive integer');
        exit(1);
      }
      const { docrelayHistory, formatHistoryMarkdown } = await import('./tools/history.js');
      // Same name convenience as sync/diff: a bare unique name resolves to
      // its ID here so the filter matches what users type elsewhere.
      let symbolFilter = opts.symbol;
      if (symbolFilter) {
        const { resolveSymbolId } = await import('./db/symbols.js');
        const resolved = resolveSymbolId(db, symbolFilter);
        if ('error' in resolved) {
          console.error(resolved.error);
          exit(1);
        }
        symbolFilter = resolved.id;
      }
      const result = docrelayHistory(db, { limit, symbol_id: symbolFilter });
      if (!result.ok) {
        console.error(result.message || 'History query failed');
        exit(1);
      }
      if (opts.format === 'markdown') {
        console.log(formatHistoryMarkdown(result.entries));
      } else {
        console.log(JSON.stringify(result.entries, null, 2));
      }
    } catch (err: any) {
      console.error('History failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('install-hooks')
  .description('Install DocRelay git hooks in .git/hooks/')
  .option('--force', 'Overwrite existing hook scripts')
  .action(async (opts: { force?: boolean }) => {
    try {
      await ensureContext();
      installHooks(projectRoot, opts.force ?? false);
      console.log('DocRelay hooks installed successfully.');
    } catch (err: any) {
      console.error('Failed to install hooks:', errMsg(err));
      exit(1);
    }
  });

program
  .command('annotate-commit')
  .description('Annotate a commit message with DocRelay summary stats')
  .argument('<commit-msg-file>', 'Path to the commit message file')
  .action(async (commitMsgFile: string) => {
    try {
      await ensureContext();
      const summary = prepareCommitMsg(db);
      const resolved = path.resolve(projectRoot, commitMsgFile);
      // Containment check: reject paths that escape projectRoot.
      // path.resolve returns absolute paths as-is — a user-supplied absolute
      // path like /etc/passwd would bypass the projectRoot scope.
      const root = path.resolve(projectRoot);
      if (!resolved.startsWith(root + path.sep) && resolved !== root) {
        console.error('Error: commit message file must be within project root.');
        exit(1);
      }
      const fullPath = resolved;
      // Size check before readFileSync: commit message files are expected to
      // be small (typically < 5 KB). A pathological commit message (e.g., from
      // a broken tool injecting a multi-MB diff into the message) would OOM.
      // Reject anything over 1 MB — a real commit message should never be that
      // large. Git itself limits commit messages to 64 KiB (configurable via
      // core.commentChar), so 1 MB is extremely generous.
      const MAX_COMMIT_MSG_SIZE = 1_048_576; // 1 MB
      try {
        const st = fs.statSync(fullPath);
        if (st.size > MAX_COMMIT_MSG_SIZE) {
          console.error(`Error: commit message file exceeds ${MAX_COMMIT_MSG_SIZE} bytes — skipping annotation.`);
          // Do NOT exit — the commit should proceed without DocRelay annotation
          // rather than blocking the developer's git workflow.
          return;
        }
      } catch (err: any) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code && code !== 'ENOENT') {
          console.error('Failed to annotate commit message:', errMsg(err));
          exit(1);
        }
        // File doesn't exist (ENOENT) — skip, same as empty message
      }
      let existing = '';
      try {
        existing = fs.readFileSync(fullPath, 'utf-8');
      } catch (err: any) {
        // ENOENT is expected when git commit runs without -m (file not created yet).
        // All other errors (EACCES, EIO, etc.) indicate a real problem — surface them.
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code && code !== 'ENOENT') {
          throw err;
        }
        // File may not exist yet (e.g., git commit without -m); start fresh
      }
      // Append summary after existing message, separated by a blank line
      const annotated = existing.trimEnd() + '\n\n' + summary + '\n';
      fs.writeFileSync(fullPath, annotated, 'utf-8');
    } catch (err: any) {
      console.error('Failed to annotate commit message:', errMsg(err));
      exit(1);
    }
  });

program
  .command('watch')
  .description('Watch for file changes and auto-update mappings (for non-agent use)')
  .option('--debounce <ms>', 'Debounce delay in milliseconds', '500')
  .option('--daemon', 'Write a PID file to .docrelay/watch.pid for process management')
  .action(async (opts) => {
    await ensureContext();
    const { startWatch } = await import('./tools/watch.js');
    const parsedDebounce = parseInt(opts.debounce, 10);
    const debounceMs = Math.max(100, isNaN(parsedDebounce) ? 500 : parsedDebounce);
    const cleanup = await startWatch(projectRoot, db, extractor, config, {
      debounceMs,
      daemon: opts.daemon ?? false,
    });
    // Keep running until SIGINT
    const shutdown = (code: number) => { cleanup(); process.exit(code); };
    process.on('SIGINT', () => shutdown(0));
    process.on('SIGTERM', () => shutdown(0));
  });

program
  .command('scan')
  .description('Scan the codebase and discover all symbols and documentation sections')
  .option('--no-docs', 'Skip scanning documentation files')
  .option('--dry-run', 'Preview what would be scanned without writing to the database')
  .option('--incremental', 'Only scan files modified since last scan (faster)')
  .action(async (opts) => {
    try {
      await ensureContext();
      // Pre-flight config validation
      const configIssues = validateConfig(config, projectRoot);
      const configErrors = configIssues.filter(i => i.severity === 'error');
      if (configErrors.length > 0) {
        for (const i of configErrors) {
          console.error(`× ${i.field}: ${i.message}`);
        }
        console.error('Fix the errors above or run `doc-relay config validate` for details.');
        exit(1);
      }

      if (opts.dryRun) {
        const scanExtractor = extractor;
        const since = opts.incremental ? readLastScanAt(db) : undefined;
        const failedDirs: string[] = [];
        let totalSymbols = 0;
        for (const dir of config.code_dirs) {
          try {
            totalSymbols += (await scanExtractor.extract(dir, projectRoot, since)).length;
            if (scanExtractor.lastExtractionComplete === false) failedDirs.push(dir);
          } catch {
            failedDirs.push(dir);
          }
        }
        let docs: Awaited<ReturnType<typeof import('./discovery/doc-scanner.js').scanDocs>> | null = null;
        if (opts.docs !== false) {
          const { scanDocs } = await import('./discovery/doc-scanner.js');
          docs = await scanDocs(config.doc_dirs, projectRoot);
        }
        console.log(JSON.stringify({
          dryRun: true,
          symbols: { totalSymbols, failedDirs },
          docs: docs ? { totalFiles: docs.report.totalFiles, totalSections: docs.report.totalSections, failedFiles: docs.report.failedFiles, skippedMissing: docs.report.skippedMissing } : null,
          autoLink: null,
        }, null, 2));
        if (failedDirs.length > 0 || (docs?.report.failedFiles.length ?? 0) > 0 || docs?.report.complete === false) exit(1);
        return;
      }

      // Pick extractor (shared factory with ensureContext and gc)
      const scanExtractor = extractor;

      // Scan symbols via extractor
      console.error('Scanning codebase...');
      // Read the PREVIOUS scan timestamp before scanProject overwrites it —
      // an incremental run uses it to delta-filter doc ingest and auto-link
      // below. Undefined means "treat everything as changed" (first scan,
      // unparsable legacy value, or a non-incremental full scan).
      const prevScanAt = opts.incremental ? readLastScanAt(db) : undefined;
      const symbolReport = await scanWithFallback(scanExtractor, db, config, projectRoot, !opts.incremental);

      let docSectionReport: {
        totalFiles: number;
        totalSections: number;
        newDocSections: number;
        newMappings: number;
        failedFiles: string[];
        skippedMissing: string[];
        complete: boolean;
      } | null = null;
      let autoLinkReport: {
        totalMatched: number;
        highConfidence: number;
        mediumConfidence: number;
        lowConfidence: number;
      } | null = null;

      if (opts.docs !== false) {
        console.error('Scanning documentation...');
        // Shared with init. Delta-filtered on --incremental: unchanged docs
        // are skipped for ingest, and auto-link only evaluates
        // changed-symbols×all-sections plus all-symbols×changed-sections —
        // a no-change incremental scan does zero O(N×M) matching work.
        const pipeline = await runDocsPipeline(db, config, projectRoot, prevScanAt, symbolReport.scannedIds);
        docSectionReport = (({ observedIds: _observedIds, ...publicDocs }) => publicDocs)(pipeline.docs);
        autoLinkReport = pipeline.autoLink;
      }
      if (!opts.incremental) {
        restoreBaselineDecisions(db, projectRoot);
        const { compareWithBaseline, readCompleteObservation } = await import('./sync/baseline.js');
        const observation = readCompleteObservation(db);
        const comparison = compareWithBaseline(db, projectRoot, new Set(), observation.symbolIds, observation.docIds);
        if (comparison.status === 'clean' && observation.docIds) {
          const ids = [...observation.docIds];
          for (let i = 0; i < ids.length; i += 500) {
            const batch = ids.slice(i, i + 500);
            db.prepare(`UPDATE doc_sections SET status = 'in_sync' WHERE status = 'stale' AND id IN (${batch.map(() => '?').join(',')})`).run(...batch);
          }
        }
      }

      // Report full results as a single JSON object.
      // scannedIds is an internal working set (consumed by gc) — it must not
      // leak into user-facing output as a huge hash array.
      const { scannedIds: _scannedIds, observedIds: _observedIds, observedInlineDocIds: _observedInlineDocIds, ...publicSymbolReport } = symbolReport;
      console.log(JSON.stringify({
        symbols: publicSymbolReport,
        docs: docSectionReport,
        autoLink: autoLinkReport,
      }, null, 2));
      if (symbolReport.failedDirs.length > 0 || docSectionReport?.complete === false) exit(1);
    } catch (err: any) {
      console.error('Scan failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('review')
  .description('Audit code-doc mappings: unlinked symbols, orphaned sections, implied refs')
  .option('--format <format>', 'Output format: json, markdown, or detailed', 'markdown')
  .option('--json', 'Shortcut for --format json')
  .option('-S, --side-by-side', 'Show code↔doc blocks for unreviewed mappings')
  .option('--cleanup', 'Delete orphaned doc sections (missing files), their cascaded mappings, and rejected mappings older than 30 days')
  .action(async (opts) => {
    try {
      await ensureContext();
      const { docrelayReview, formatReview, formatReviewDetailed, cleanupOrphans } = await import('./tools/review.js');
      const report = docrelayReview(db, projectRoot);
      if (opts.cleanup) {
        console.log('## DocRelay Review — Cleanup');
        console.log('');
        const cleanup = cleanupOrphans(db, projectRoot);
        console.log('');
        console.log(`Removed ${cleanup.orphanedSectionsRemoved} orphaned doc_sections, ` +
          `${cleanup.cascadedMappingsRemoved} cascaded mapping(s), ` +
          `${cleanup.rejectedMappingsRemoved} rejected mapping(s) (>30 days).`);
        exit(0);
      }
      if (opts.json || opts.format === 'json') {
        console.log(JSON.stringify(report, null, 2));
      } else if (opts.sideBySide || opts.format === 'detailed') {
        console.log(formatReviewDetailed(report, projectRoot));
      } else {
        console.log(formatReview(report));
      }
    } catch (err: any) {
      console.error('Review failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('export-mappings')
  .description('Export mappings to .docrelay/mappings.json (for CodeGraph integration)')
  .action(async () => {
    try {
      await ensureContext();
      const mappings = exportMappingsJson(db);
      const docrelayDir = path.join(projectRoot, '.docrelay');
      fs.mkdirSync(docrelayDir, { recursive: true });
      const outPath = path.join(docrelayDir, 'mappings.json');
      fs.writeFileSync(outPath, JSON.stringify(mappings, null, 2), 'utf-8');
      console.log(`Exported ${mappings.length} mappings to ${outPath}`);
    } catch (err: any) {
      console.error(`Failed to export mappings: ${errMsg(err)}`);
      exit(1);
    }
  });

program
  .command('integrate')
  .description('Generate agent integration configs for DocRelay')
  .option('--agent <agent>', 'Agent to integrate with (claude-code, codex, cursor, opencode, hermes, gemini, antigravity, kiro, oh-my-pi)')
  .option('--dry-run', 'Preview what would be created without writing files')
  .option('--list', 'List detected/installed agents without integrating')
  .action(async (opts) => {
    try {
      await ensureContext();
      const detected = detectAgent();
      const agentKind: AgentKind | undefined = opts.agent as AgentKind | undefined;

      // Validate agent flag if provided
      const VALID_AGENTS = new Set([
        'claude-code', 'codex', 'cursor', 'opencode', 'oh-my-pi',
        'hermes', 'gemini', 'antigravity', 'kiro', 'unknown',
      ]);
      if (opts.agent && !VALID_AGENTS.has(opts.agent)) {
        console.error(`Error: Unknown agent '${opts.agent}'. Valid: ${[...VALID_AGENTS].sort().join(', ')}`);
        exit(1);
      }

      // --list mode: show detected and installed agents
      if (opts.list) {
        const { detectInstalledAgents } = await import('./agents/detector.js');
        const installed = detectInstalledAgents(projectRoot);
        console.error(`Active session: ${detected.kind !== 'unknown' ? `${detected.name} (${detected.kind}) detected via ${detected.detectionMethod}` : 'none detected'}`);
        if (installed.length > 0) {
          console.error(`Installed agents found on disk: ${installed.map((a) => `${a.name} (${a.kind})`).join(', ')}`);
        } else {
          console.error('No installed agents found on disk.');
        }
        return;
      }

      const targetAgent = agentKind ?? detected.kind;

      // Show what was detected and how
      if (detected.kind !== 'unknown') {
        console.error(`Detected: ${detected.name} (via ${detected.detectionMethod === 'env' ? 'environment variable' : 'filesystem'})`);
      }
      if (agentKind && agentKind !== detected.kind) {
        console.error(`Overriding: integrating as ${agentKind}`);
      }

      if (opts.dryRun) {
        console.error('Dry run — no files will be written.\n');
      }

      const result = await integrate(projectRoot, targetAgent, opts.dryRun ?? false);

      if (opts.dryRun) {
        if (result.filesCreated.length > 0) {
          console.log(`Would create/update: ${result.filesCreated.join(', ')}`);
        } else {
          console.log('No changes needed — integration already configured.');
        }
      } else {
        console.log(result.summary);
      }
    } catch (err: any) {
      console.error('Integrate failed:', errMsg(err));
      exit(1);
    }
  });

// ── background update check (non-blocking, cached daily) ────


async function notifyIfOutdated(): Promise<void> {
  // Opt-out for CI/offline environments, mirroring the common
  // NO_UPDATE_NOTIFIER convention used by npm ecosystems.
  if (process.env.DOCRELAY_NO_UPDATE_CHECK || process.env.NO_UPDATE_NOTIFIER) return;
  try {
    const latest = await checkForUpdates(DOCRELAY_VERSION);
    if (latest && isNewer(DOCRELAY_VERSION, latest)) {
      console.error(`\n  DocRelay ${latest} is available (you have ${DOCRELAY_VERSION}). Run 'doc-relay update' to upgrade.\n`);
    }
  } catch {
    // Never let update check break the main command
  }
}

program
  .command('update')
  .description('Update DocRelay to the latest version via npm')
  .action(async () => {
    try {
      // No ensureContext(): update wraps `npm install -g` and touches
      // nothing project-local — it must work outside an initialized
      // project (and must not abort on a corrupt project database).
      // Resolve npm binary path with TOCTOU-safe validation matching the
      // pattern used in client.ts doConnect() and hooks.ts installHooks().
      let npmBin: string;
      try {
        const whichOutput = execFileSync('which', ['npm'], { encoding: 'utf-8', timeout: 5000 }).trim();
        if (!whichOutput) throw new Error('npm not found on PATH');
        const realBin = fs.realpathSync(whichOutput);
        // Use specific known installation prefixes plus a user-install regex,
        // matching the defense-in-depth pattern from codegraph/client.ts:212-215.
        // Broad /home/ would match any user's home on a shared system.
        const allowedPrefixes = ['/usr/bin/', '/usr/local/bin/', '/usr/lib/node_modules/.bin/', '/opt/', '/run/current-system/sw/bin/'];
        // User-level installs (version managers + npm/pnpm global prefixes)
        // are only trusted INSIDE the current user's home directory — an
        // unanchored match would also accept another user's home on a
        // shared system, which is exactly the case this gate exists for.
        const home = os.homedir();
        const userInstall = home.length > 1 && realBin.startsWith(home + path.sep) &&
            /\/(\.local\/share|\.local\/bin|\.npm|\.nvm|\.volta|\.asdf|\.linuxbrew|\.bun|\.deno)\//.test(realBin);
        if (!allowedPrefixes.some((p) => realBin.startsWith(p)) && !userInstall) {
          // F15: Sanitize the path to avoid disclosing full filesystem paths
          // in CI/monitoring logs. Show only the prefix for diagnostics.
          console.error(`Security warning: npm binary resolved to unexpected location (prefix: ${realBin.slice(0, 30)}...)`);
          exit(1);
        }
        // Verify the binary actually works before executing
        try {
          execFileSync(realBin, ['--version'], { timeout: 5000, encoding: 'utf-8' });
        } catch {
          console.error(`Resolved npm binary at ${realBin} does not appear to work.`);
          exit(1);
        }
        npmBin = realBin;
      } catch (err: any) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          console.error("Cannot locate npm: 'which' utility is not available on this system. Try updating manually with: npm install -g doc-relay@latest");
        } else {
          console.error(`Cannot locate npm binary: ${err.message || err}`);
        }
        exit(1);
      }

      // Validate npm registry before executing install
      let registry: string;
      try {
        registry = execFileSync(npmBin, ['config', 'get', 'registry'], { encoding: 'utf-8', timeout: 5000 }).trim();
      } catch {
        registry = 'https://registry.npmjs.org/';
      }
      if (!registry.startsWith('https://registry.npmjs.org/') && !registry.startsWith('https://registry.yarnpkg.com')) {
        console.error(`Security warning: npm registry is set to ${registry}. Expected https://registry.npmjs.org/. Aborting update.`);
        exit(1);
      }

      console.log('Updating DocRelay...');
      console.warn('Note: global install (-g) may require elevated privileges.');
      const output = execFileSync(npmBin, ['install', '-g', 'doc-relay@latest', '--ignore-scripts'], { encoding: 'utf-8', timeout: 60_000 });
      console.log(output || 'DocRelay updated to the latest version.');
    } catch (err: any) {
      // npm stderr may contain absolute filesystem paths (global install
      // prefixes, npm config paths, etc.). Log the full output only when
      // DOCRELAY_DEBUG is enabled; otherwise show a generic message.
      if (DOCRELAY_DEBUG) {
        console.error(`Update failed: ${(err as { stderr?: string }).stderr ?? errMsg(err)}`);
      } else {
        console.error('Update failed: npm install returned an error. Run with DOCRELAY_DEBUG=1 for details.');
      }
      console.error('Try: npm install -g doc-relay@latest');
      exit(1);
    }
  });

const configCommand = program
  .command('config')
  .description('Show resolved configuration');

configCommand
  .command('show')
  .description('Show resolved config (defaults merged with user overrides) in YAML format')
  .action(async () => {
    try {
      await ensureContext({ allowUninitialized: true });
      const resolved = loadConfig(projectRoot);
      console.log(stringifyYaml(resolved));
    } catch (err: any) {
      console.error('Config failed:', errMsg(err));
      exit(1);
    }
  });

configCommand
  .command('validate')
  .description('Validate .docrelay/config.yaml for common misconfigurations')
  .action(async () => {
    try {
      await ensureContext({ allowUninitialized: true });
    } catch (err: any) {
      console.error('Config validation failed:', errMsg(err));
      exit(1);
    }
    const issues = validateConfig(config, projectRoot);
    if (issues.length === 0) {
      console.log('√ Configuration is valid.');
      return;
    }
    const errors = issues.filter(i => i.severity === 'error');
    const warnings = issues.filter(i => i.severity === 'warning');
    for (const i of errors) {
      console.error(`× ${i.field}: ${i.message}`);
    }
    for (const i of warnings) {
      console.warn(`! ${i.field}: ${i.message}`);
    }
    if (errors.length > 0) exit(1);
  });

// Default action for `doc-relay config` (no subcommand) → show config
configCommand.action(async () => {
  try {
    await ensureContext({ allowUninitialized: true });
    const resolved = loadConfig(projectRoot);
    console.log(stringifyYaml(resolved));
  } catch (err: any) {
    console.error('Config failed:', errMsg(err));
    exit(1);
  }
});

program
  .command('reset')
  .description('Delete the DocRelay database and re-run migrations (destructive)')
  .option('--force', 'Skip confirmation prompt')
  .action(async (opts) => {
    try {
      await ensureContext();
      if (!opts.force) {
        console.error('WARNING: This will delete the DocRelay database (.git/docrelay.db or .docrelay/docrelay.db).');
        console.error('All symbol mappings, changelog history, and scan metadata will be lost.');
        console.error('This is irreversible.');
        console.error('');

        const readline = await import('node:readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
        const answer = await new Promise<string>((resolve) => {
          const timeout = setTimeout(() => { rl.close(); resolve(''); }, 30_000);
          rl.question('Type "yes" to confirm: ', (a) => { clearTimeout(timeout); rl.close(); resolve(a); });
        });
        if (answer.trim() !== 'yes') {
          console.error('Reset cancelled.');
          exit(0);
        }
      }

      // Determine the database path (check .git/ then .docrelay/)
      const gitDbPath = path.join(projectRoot, '.git', 'docrelay.db');
      const docrelayDbPath = path.join(projectRoot, '.docrelay', 'docrelay.db');
      let dbPath = '';
      if (fs.existsSync(gitDbPath)) {
        dbPath = gitDbPath;
      } else if (fs.existsSync(docrelayDbPath)) {
        dbPath = docrelayDbPath;
      }

      // Close existing database connections
      closeAllDbs();

      // Delete the database and companion files
      if (dbPath) {
        try { fs.unlinkSync(dbPath); } catch {}
        try { fs.unlinkSync(dbPath + '-wal'); } catch {}
        try { fs.unlinkSync(dbPath + '-shm'); } catch {}
        console.error(`Deleted database: ${dbPath.replace(projectRoot, '<projectRoot>')}`);
      }

      // Re-initialize: open a fresh database and run migrations
      db = getDb(projectRoot);
      runMigrations(db);

      console.error('DocRelay database has been reset and re-initialized.');
    } catch (err: any) {
      console.error('Reset failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('gc')
  .description('Garbage-collect symbols no longer found in the codebase (two-pass: stale then delete)')
  .option('--dry-run', 'Preview what would be removed without deleting')
  .option('--force', 'Override the scan-collapse guard (only after an intentional mass deletion)')
  .action(async (opts) => {
    // Resolve extractor at action time (same fallback logic as `scan` command).
    // The top-level extractor may have been initialized before codegraph was
    // available; re-create and re-check here for the gc action.
    try {
      await ensureContext();
      const gcExtractor = extractor;

      console.error('Scanning codebase for GC...');
      // scanWithFallback (not raw scanProject): when the codegraph binary
      // exists but the project has no usable index, a raw scan returns 0
      // symbols and GC would mark EVERY symbol stale (deleting them on the
      // next pass). Fall back to the builtin extractor exactly like the
      // `scan` command does.
      const scanReport = await scanWithFallback(gcExtractor, db, config, projectRoot);

      console.error('Running garbage collection...');
      const { docrelayGc } = await import('./tools/gc.js');
      const gcReport = docrelayGc(db, scanReport, opts.dryRun ?? false, { force: opts.force ?? false });

      if (gcReport.refused) {
        console.error(`GC refused: ${gcReport.refused}`);
        exit(1);
      }

      if (gcReport.error) {
        console.error(`GC failed: ${gcReport.error}`);
        exit(1);
      }

      if (gcReport.dryRun) {
        console.error(`[dry-run] Would remove ${gcReport.symbolsRemoved} symbol(s), would mark ${gcReport.symbolsMarkedStale} symbol(s) as stale`);
      } else {
        console.error(`${gcReport.symbolsRemoved} symbol(s) removed, ${gcReport.symbolsMarkedStale} symbol(s) marked as stale`);
      }
    } catch (err: any) {
      console.error('GC failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('backup')
  .description('Backup the DocRelay database to a timestamped file')
  .option('--output <path>', 'Output path (default: .docrelay/backup-<timestamp>.db)')
  .option('--keep <n>', 'Keep only the N most recent backups after this one (0 disables pruning)', '10')
  .action(async (opts) => {
    try {
      await ensureContext();
      // Prefer .git/docrelay.db (canonical location established by getDb()),
      // fall back to .docrelay/docrelay.db for non-git projects.
      const gitDbPath = path.join(projectRoot, '.git', 'docrelay.db');
      if (!fs.existsSync(gitDbPath)) {
        const docrelayDbPath = path.join(projectRoot, '.docrelay', 'docrelay.db');
        if (!fs.existsSync(docrelayDbPath)) {
          console.error('No DocRelay database found. Run doc-relay init first.');
          exit(1);
        }
      }
      const srcPath = fs.existsSync(path.join(projectRoot, '.git', 'docrelay.db'))
        ? path.join(projectRoot, '.git', 'docrelay.db')
        : path.join(projectRoot, '.docrelay', 'docrelay.db');

      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const destPath = opts.output ?? path.join(projectRoot, '.docrelay', `backup-${ts}.db`);

      // Containment check: reject output paths that escape projectRoot
      const resolvedDest = path.resolve(projectRoot, destPath);
      const root = path.resolve(projectRoot);
      if (!resolvedDest.startsWith(root + path.sep) && resolvedDest !== root) {
        console.error('Error: backup output must be within project root.');
        console.error('Specify a path inside the project, or omit --output to use the default location.');
        exit(1);
      }

      fs.copyFileSync(srcPath, resolvedDest);
      console.log(`Backed up to ${path.relative(projectRoot, destPath)}`);

      // Rotate: prune older backups so .docrelay/ does not grow unbounded.
      // Runs after the new backup exists, so the fresh copy is always kept.
      const keep = Number.parseInt(String(opts.keep), 10);
      if (Number.isNaN(keep) || keep < 0) {
        console.error('--keep must be a non-negative integer (0 disables pruning)');
        exit(1);
      }
      if (keep > 0) {
        const { pruneBackups } = await import('./tools/backup.js');
        const { removed } = pruneBackups(path.dirname(resolvedDest), keep);
        if (removed.length > 0) {
          console.log(`Pruned ${removed.length} old backup(s); kept the ${keep} most recent.`);
        }
      }
    } catch (err: any) {
      console.error('Backup failed:', errMsg(err));
      exit(1);
    }
  });

program
  .command('restore')
  .description('Restore the DocRelay database from a backup file')
  .argument('<backup-path>', 'Path to the backup .db file')
  .option('--force', 'Skip confirmation prompt')
  .action(async (backupPath, opts) => {
    try {
      await ensureContext();
      const srcPath = path.resolve(projectRoot, backupPath);
      // Containment check: reject restore sources that escape projectRoot.
      // path.resolve returns absolute paths as-is, so a user-supplied
      // /etc/some.db would bypass project-scoped containment.
      const root = path.resolve(projectRoot);
      if (!srcPath.startsWith(root + path.sep) && srcPath !== root) {
        console.error('Error: backup file must be within project root.');
        console.error('To restore from an external path, copy it into the project first.');
        exit(1);
      }
      if (!fs.existsSync(srcPath)) {
        console.error(`Backup file not found: ${backupPath}`);
        exit(1);
      }
      if (!srcPath.endsWith('.db')) {
        console.error('Backup file must have .db extension');
        exit(1);
      }

      // Resolve symlinks and re-verify containment to close the TOCTOU
      // window between the lexical check above and copyFileSync below.
      // A concurrent process could swap a symlink at srcPath to point
      // outside projectRoot after the lexical check passes.
      const realSrc = fs.realpathSync(srcPath);
      if (!realSrc.startsWith(root + path.sep) && realSrc !== root) {
        console.error('Error: backup file symlink target escapes project root.');
        exit(1);
      }

      if (!opts.force) {
        console.error('WARNING: This will replace the current DocRelay database.');
        console.error('All current data will be lost.');
        console.error('');

        const readline = await import('node:readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
        const answer = await new Promise<string>((resolve) => {
          const timeout = setTimeout(() => { rl.close(); resolve(''); }, 30_000);
          rl.question('Type "yes" to confirm: ', (a) => { clearTimeout(timeout); rl.close(); resolve(a); });
        });
        if (answer.trim() !== 'yes') {
          console.error('Restore cancelled.');
          exit(0);
        }
      }

      // Prefer .git/docrelay.db (canonical location), fall back to .docrelay/
      const gitDbPath = path.join(projectRoot, '.git', 'docrelay.db');
      const docrelayDbPath = path.join(projectRoot, '.docrelay', 'docrelay.db');
      const destPath = fs.existsSync(gitDbPath) ? gitDbPath
        : fs.existsSync(docrelayDbPath) ? docrelayDbPath
        : gitDbPath;

      // Close existing connections before replacing the file
      closeAllDbs();

      // Backup the current DB before restoring (safety net)
      if (fs.existsSync(destPath)) {
        const safetyBackup = destPath + '.pre-restore';
        fs.copyFileSync(destPath, safetyBackup);
        console.error(`Pre-restore backup saved to ${path.relative(projectRoot, safetyBackup)}`);
      }

      fs.copyFileSync(srcPath, destPath);
      fs.chmodSync(destPath, 0o600);

      // Re-open the restored database
      db = getDb(projectRoot);
      runMigrations(db);

      console.log(`Restored database from ${path.relative(projectRoot, srcPath)}`);
    } catch (err: any) {
      console.error('Restore failed:', errMsg(err));
      exit(1);
    }
  });

// ── MCP server mode ────────────────────────────────────────────────
// `doc-relay mcp` starts the stdio MCP server in-process. The server module
// (index.ts) self-initializes and connects its transport on import, then
// stays alive on the event loop — so the trailing cleanup below must be
// skipped, or it would close the server's database connections out from
// under it.
let mcpServerStarted = false;

program
  .command('mcp')
  .description('Start the DocRelay MCP server on stdio (for AI agent integration)')
  .action(async () => {
    mcpServerStarted = true;
    const { main } = await import('./index.js');
    await main();
  });

// parseAsync returns when the command action completes, then we clean up
// the CodeGraph MCP connection so the event loop can drain and the process
// exits cleanly. Without this, the stdio transport keeps the process alive
// indefinitely after every CLI command.
try {
  await program.parseAsync();
} catch (err) {
  // The test harness mocks process.exit to throw — rethrow that signal so
  // the harness reads the intended exit code. In production process.exit
  // never returns, so this branch only fires in tests.
  if (exitRequested) throw err;
  // CommanderError covers commander's own exits (help/version/usage
  // errors): the output was already printed; just exit with its code.
  if (err instanceof CommanderError) exit(err.exitCode);
  // Last-resort crash surface: every command action has its own try/catch,
  // so reaching here means a bug or an unexpected environment failure.
  // Print one sanitized line (stack behind DOCRELAY_DEBUG) instead of
  // Node's default unhandled-rejection dump.
  console.error(`DocRelay: unexpected error: ${errMsg(err)}`);
  if (DOCRELAY_DEBUG && err instanceof Error && err.stack) {
    console.error('DocRelay: unexpected error (debug stack):', err.stack);
  }
  exit(1);
}
if (mcpServerStarted) {
  // The MCP server owns the process lifetime from here on (it registers its
  // own signal handlers and shuts down cleanly on stdin close). Do not run
  // CLI cleanup — closing the shared DB handles would break the server.
} else {
  if (codegraph) {
    try { await codegraph.close(); } catch { /* codegraph may already be closed */ }
  }
  closeAllDbs();
}
