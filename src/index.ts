// src/index.ts — DocRelay MCP Server entry point
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DOCRELAY_VERSION } from './version.js';
import { getDb, closeAllDbs } from './db/connection.js';
import { runMigrations } from './db/schema.js';
import { loadConfig } from './utils/config.js';
import type { DocRelayConfig } from './utils/config.js';
import { CodegraphClient } from './codegraph/client.js';
import { CodegraphExtractor } from './extractors/codegraph.js';
import { BuiltinExtractor } from './extractors/builtin.js';
import type { SymbolExtractor } from './extractors/interface.js';
import { docrelayStatus } from './tools/status.js';
import { docrelayCheck, filterCheckReport } from './tools/check.js';
import { docrelayImpact } from './tools/impact.js';
import { syncSymbol, syncAllStale } from './sync/engine.js';
import { docrelayLink } from './tools/link.js';
import { docrelayDiff } from './tools/diff.js';
import { readLastScanAt } from './discovery/scanner.js';
import { runDocsPipeline, scanWithFallback, findProjectRoot } from './cli-support.js';
import type { DocsPipelineReport } from './cli-support.js';
import { DOCRELAY_DEBUG, logInternalError } from './utils/error-log.js';
import { detectAgent } from './agents/detector.js';
import type { AgentKind } from './agents/detector.js';
import { integrate } from './agents/integrate.js';

/** Sanitize an error for MCP client responses. Logs the full error to stderr
 *  and returns a generic message that does not disclose internal paths or details. */
function sanitizeError(err: unknown): string {
  logInternalError('MCP tool error', err);
  return 'Internal error — check server logs.';
}


export interface DocrelayServerDeps {
  db: ReturnType<typeof getDb>;
  config: DocRelayConfig;
  extractor: SymbolExtractor;
  codegraph: CodegraphClient;
  projectRoot: string;
}

/** Initialize config, database, and the best available symbol extractor. */
async function initDeps(): Promise<DocrelayServerDeps> {
const projectRoot = findProjectRoot();

// Without an explicit root, findProjectRoot walks up to the nearest config.
// Refuse to initialize an unrelated directory when no config can be found.
if (!process.env.DOCRELAY_PROJECT_ROOT) {
  if (!fs.existsSync(path.join(projectRoot, '.docrelay', 'config.yaml'))) {
    console.error('DocRelay: no .docrelay/config.yaml found in this directory or its parents.');
    console.error('Set DOCRELAY_PROJECT_ROOT or run from the project root directory.');
    process.exit(1);
  }
}

let config: DocRelayConfig;
let db: ReturnType<typeof getDb>;
let extractor: SymbolExtractor;
let codegraph: CodegraphClient;

try {
  config = loadConfig(projectRoot);
  db = getDb(projectRoot);
  runMigrations(db);
  codegraph = new CodegraphClient(config.codegraph?.command, projectRoot);
  const codegraphExtractor = new CodegraphExtractor(codegraph);
  const builtinExtractor = new BuiltinExtractor();
  // Try codegraph; fall back to builtin regex-based extraction
  extractor = (await codegraphExtractor.isAvailable(projectRoot)) ? codegraphExtractor : builtinExtractor;
} catch (err: any) {
  console.error('Failed to initialize DocRelay:', err.message);
  try { closeAllDbs(); } catch {}
  process.exit(1);
}

  return { db, config, extractor, codegraph, projectRoot };
}

/**
 * Build the DocRelay MCP server with all tool registrations.
 * Construction is separated from process wiring (stdio transport, signal
 * handlers) so tests can drive the server over an in-memory transport.
 */
export function createDocrelayServer(deps: DocrelayServerDeps): McpServer {
  const { db, config, extractor, codegraph, projectRoot } = deps;

const server = new McpServer({
  name: 'docrelay',
  version: DOCRELAY_VERSION,
});

// ── docrelay_status ──────────────────────────────────────────────
server.tool(
  'docrelay_status',
  'Get the overall health dashboard of code-documentation synchronization',
  async () => {
    try {
      const status = docrelayStatus(db, projectRoot);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(status, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_check ───────────────────────────────────────────────
server.tool(
  'docrelay_check',
  'Verify documentation against the durable accepted baseline. fresh=true scans first; accept=true accepts a clean reviewed tree.',
  {
    strict: z.boolean().optional().default(false),
    file: z.string().optional().describe('Check only a specific file'),
    fresh: z.boolean().optional().default(false).describe('Scan current code and documentation before verifying'),
    accept: z.boolean().optional().default(false).describe('Accept a clean, reviewed working tree as the durable baseline'),
  },
  async ({ file, fresh, accept }) => {
    try {
      let observedIds: Set<string> | undefined;
      let observedDocIds: Set<string> | undefined;
      if (fresh || accept) {
        const report = await scanWithFallback(extractor, db, config, projectRoot, true);
        const pipeline = await runDocsPipeline(db, config, projectRoot, undefined, report.scannedIds);
        if (report.failedDirs.length > 0 || pipeline.docs.failedFiles.length > 0 || !pipeline.docs.complete || !report.complete || !report.observedIds) {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({
              passed: false, staleDocs: [], verification: 'failed', baselineRequired: true,
              summary: 'Fresh verification could not complete because code or documentation scanning failed.',
              error: 'Fresh scan incomplete — fix extractor/read failures and retry.',
            }, null, 2) }],
            isError: true,
          };
        }
        observedIds = new Set(report.observedIds);
        observedDocIds = new Set([...(pipeline.docs.observedIds ?? []), ...(report.observedInlineDocIds ?? [])]);
      }
      const report = docrelayCheck(db, { projectRoot, verify: true, accept, observedIds, observedDocIds });
      if (file) {
        // Propagate error context into filtered responses so MCP clients
        // can detect that the check failed, even when file-filtering would
        // otherwise produce an empty staleDocs list.
        if (report.error) {
          return {
            content: [{
              type: 'text' as const,
              text: JSON.stringify({
                passed: false,
                staleDocs: [],
                summary: `Check failed for ${file}: ${report.error}`,
                error: report.error,
              }, null, 2),
            }],
          };
        }
        const filtered = filterCheckReport(report, file);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(filtered, null, 2) }],
        };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(report, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_impact ──────────────────────────────────────────────
server.tool(
  'docrelay_impact',
  'Analyze which documentation sections are affected by code changes',
  {
    paths: z.array(z.string()).describe('List of changed file paths'),
  },
  async ({ paths }) => {
    try {
      const impact = docrelayImpact(db, paths, projectRoot);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(impact, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_sync ────────────────────────────────────────────────
server.tool(
  'docrelay_sync',
  'Synchronize documentation for a specific symbol (CASCADE update)',
  {
    symbol_id: z.string().min(1).describe('Symbol ID (or unique bare symbol name) to sync docs for'),
  },
  async ({ symbol_id }) => {
    try {
      const result = await syncSymbol(db, config, symbol_id, projectRoot, codegraph);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_sync_all ────────────────────────────────────────────
server.tool(
  'docrelay_sync_all',
  'Synchronize all stale documentation sections in batch',
  async () => {
    try {
      const result = await syncAllStale(db, codegraph, config, projectRoot);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_link ────────────────────────────────────────────────
server.tool(
  'docrelay_link',
  'Manage a mapping between a code symbol and a documentation section (create, update review_status, or delete)',
  {
    action: z.enum(['create', 'delete']),
    symbol_id: z.string().min(1).describe('Symbol ID or unique bare symbol name'),
    doc_id: z.string().min(1).describe('Doc section ID, file#anchor, or unique bare anchor'),
    rel_type: z.enum(['describes', 'references', 'generates', 'contracts']),
    review_status: z.enum(['auto', 'confirmed', 'rejected']).optional().describe('Review status: auto (default), confirmed (human/AI verified), or rejected'),
  },
  async ({ action, symbol_id, doc_id, rel_type, review_status }) => {
    try {
      const result = docrelayLink(db, { action, symbol_id, doc_id, rel_type, review_status: review_status ?? 'auto' }, projectRoot);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_confirm ─────────────────────────────────────────────
server.tool(
  'docrelay_confirm',
  'Confirm an auto-generated mapping as correct — sets review_status to confirmed (human/AI verified)',
  {
    symbol_id: z.string().min(1).describe('Symbol ID or unique bare symbol name'),
    doc_id: z.string().min(1).describe('Doc section ID, file#anchor, or unique bare anchor'),
    rel_type: z.enum(['describes', 'references', 'generates', 'contracts']).optional().default('describes'),
  },
  async ({ symbol_id, doc_id, rel_type }) => {
    try {
      const { docrelayConfirm } = await import('./tools/link.js');
      const result = docrelayConfirm(db, symbol_id, doc_id, rel_type, 'mcp', projectRoot);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_ack ─────────────────────────────────────────────────
server.tool(
  'docrelay_ack',
  'Acknowledge stale doc sections as accurate after review — sets status back to in_sync. Use when a section was staled by a linked symbol change but its content does not need edits.',
  {
    doc_id: z.string().min(1).optional().describe('Doc section ID, file#anchor, or unique bare anchor to acknowledge'),
    removed_id: z.string().min(1).optional().describe('Accept removal of a doc section and its reviewed code relationships'),
    all: z.boolean().optional().describe('Acknowledge ALL stale doc sections'),
  },
  async ({ doc_id, removed_id, all }) => {
    try {
      const { docrelayAck } = await import('./tools/ack.js');
      const report = docrelayAck(db, { docId: doc_id, removedId: removed_id, all }, projectRoot);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(report, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_reject ──────────────────────────────────────────────
server.tool(
  'docrelay_reject',
  'Reject an auto-generated mapping as incorrect — sets review_status to rejected',
  {
    symbol_id: z.string().min(1).describe('Symbol ID or unique bare symbol name'),
    doc_id: z.string().min(1).describe('Doc section ID, file#anchor, or unique bare anchor'),
    rel_type: z.enum(['describes', 'references', 'generates', 'contracts']).optional().default('describes'),
  },
  async ({ symbol_id, doc_id, rel_type }) => {
    try {
      const { docrelayReject } = await import('./tools/link.js');
      const result = docrelayReject(db, symbol_id, doc_id, rel_type, 'mcp', projectRoot);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_diff ────────────────────────────────────────────────
server.tool(
  'docrelay_diff',
  'Show the diff of changes for a symbol and its linked documentation',
  {
    symbol_id: z.string().min(1).describe('Symbol ID (or unique bare symbol name)'),
  },
  async ({ symbol_id }) => {
    try {
      const diff = docrelayDiff(db, symbol_id);
      if (!diff.found) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: diff.message || 'Symbol not found', reason: diff.reason }) }],
          isError: true,
        };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(diff.report, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_history ─────────────────────────────────────────────
server.tool(
  'docrelay_history',
  'Show the review history: an audit trail of confirmed/rejected mapping decisions',
  {
    limit: z.number().int().min(1).max(1000).optional().default(50).describe('Maximum entries to return (newest first)'),
    symbol_id: z.string().min(1).optional().describe('Filter by symbol ID'),
  },
  async ({ limit, symbol_id }) => {
    try {
      const { docrelayHistory } = await import('./tools/history.js');
      const result = docrelayHistory(db, { limit, symbol_id });
      if (!result.ok) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: result.message || 'History query failed' }) }],
          isError: true,
        };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result.entries, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_scan ────────────────────────────────────────────────
server.tool(
  'docrelay_scan',
  'Scan the codebase for symbols and documentation sections, then auto-link them',
  {
    docs: z.boolean().optional().default(true).describe('Also scan documentation files'),
  },
  async ({ docs }) => {
    try {
      const available = await extractor.isAvailable();
      if (!available) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: 'No symbol extractor is available.' }) }],
          isError: true,
        };
      }

      // scanWithFallback: present-but-unindexed codegraph returns 0 symbols;
      // fall back to the builtin extractor exactly like the CLI scan so MCP
      // and CLI produce identical results.
      const symbolReport = await scanWithFallback(extractor, db, config, projectRoot, true /* full */);

      let docReport: DocsPipelineReport['docs'] | null = null;
      let linkResult: DocsPipelineReport['autoLink'] | null = null;

      if (docs) {
        // Full scan: prevScanAt=undefined — every section counts as changed.
        // Shared with the CLI (init/scan) so MCP and CLI produce identical
        // database state from a single pipeline implementation.
        const pipeline = await runDocsPipeline(db, config, projectRoot, undefined, symbolReport.scannedIds);
        docReport = pipeline.docs;
        linkResult = pipeline.autoLink;
      }

      // scannedIds is an internal working set (consumed by gc and the docs
      // pipeline) — strip it from the response instead of leaking a hash
      // array with one entry per project symbol to MCP clients.
      const { scannedIds: _scannedIds, ...publicSymbolReport } = symbolReport;

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            symbols: publicSymbolReport,
            docs: docReport,
            autoLink: linkResult,
          }, null, 2),
        }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_review ──────────────────────────────────────────────
server.tool(
  'docrelay_review',
  'Audit code-doc mappings: find unlinked symbols, orphaned sections, implied references, and unreviewed (auto-generated) mappings',
  {
    format: z.enum(['json', 'markdown']).optional().default('markdown').describe('Output format'),
    cleanup: z.boolean().optional().default(false).describe('Delete orphaned doc sections (missing files), their cascaded mappings, and rejected mappings older than 30 days'),
  },
  async ({ format, cleanup }) => {
    try {
      const { docrelayReview, formatReview, cleanupOrphans } = await import('./tools/review.js');
      if (cleanup) {
        const cleanupResult = cleanupOrphans(db, projectRoot);
        const text = JSON.stringify(cleanupResult, null, 2);
        return { content: [{ type: 'text' as const, text }] };
      }
      const report = docrelayReview(db, projectRoot);
      const text = format === 'json' ? JSON.stringify(report, null, 2) : formatReview(report);
      return { content: [{ type: 'text' as const, text }] };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_integrate ───────────────────────────────────────────
server.tool(
  'docrelay_integrate',
  'Generate agent integration configs so DocRelay is available in your coding agent (Claude Code, OpenCode, Oh My Pi, etc.)',
  {
    agent: z.enum(['claude-code', 'codex', 'opencode', 'oh-my-pi', 'hermes']).optional().describe('Agent to integrate with. If omitted, auto-detects the current agent.'),
    dryRun: z.boolean().optional().default(false).describe('Preview what would be created without writing files'),
  },
  async ({ agent, dryRun }) => {
    try {
      const detected = detectAgent();
      const agentKind: AgentKind | undefined = agent;
      const targetAgent = agentKind ?? detected.kind;
      const result = await integrate(projectRoot, targetAgent, dryRun ?? false);

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            detectedAgent: detected.name,
            detectedKind: detected.kind,
            integratedAs: result.agent,
            filesCreated: result.filesCreated,
            summary: result.summary,
          }, null, 2),
        }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_watch ─────────────────────────────────────────────
server.tool(
  'docrelay_watch',
  'Return the list of paths DocRelay would watch. The actual file watcher runs via the CLI (`doc-relay watch`), not through MCP. Use docrelay_refresh for lightweight polling instead.',
  async () => {
    try {
      const watchPaths: string[] = [];
      for (const dir of config.code_dirs) {
        const p = path.join(projectRoot, dir);
        if (fs.existsSync(p)) watchPaths.push(dir);
      }
      for (const dir of config.doc_dirs) {
        const p = path.join(projectRoot, dir);
        if (fs.existsSync(p)) watchPaths.push(dir);
      }
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            watching: true,
            paths: watchPaths,
            hint: 'For persistent file watching, run `doc-relay watch` in the CLI. For agent polling, use docrelay_refresh periodically.',
          }, null, 2),
        }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_refresh ────────────────────────────────────────────
server.tool(
  'docrelay_refresh',
  'Re-scan the codebase for symbol changes and return new/updated symbols since the last scan. Lightweight alternative to persistent watching — agents should poll this periodically.',
  {
    full: z.boolean().optional().default(false).describe('Also re-scan documentation files and auto-link (delta-filtered: unchanged docs are skipped)'),
  },
  async ({ full }) => {
    try {
      const available = await extractor.isAvailable();
      if (!available) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: 'No symbol extractor is available.' }) }],
          isError: true,
        };
      }

      // Read the PREVIOUS scan timestamp before scanProject overwrites it —
      // the docs pipeline uses it to delta-filter ingest and auto-link,
      // mirroring the CLI `scan --incremental` path: a no-change refresh
      // poll does zero O(symbols × sections) matching work.
      const prevScanAt = readLastScanAt(db);

      const symbolReport = await scanWithFallback(extractor, db, config, projectRoot, false /* incremental */);

      let docReport: DocsPipelineReport['docs'] | null = null;
      let linkResult: DocsPipelineReport['autoLink'] | null = null;

      if (full) {
        const pipeline = await runDocsPipeline(db, config, projectRoot, prevScanAt, symbolReport.scannedIds);
        docReport = pipeline.docs;
        linkResult = pipeline.autoLink;
      }

      // scannedIds is an internal working set — see docrelay_scan.
      const { scannedIds: _scannedIds, ...publicSymbolReport } = symbolReport;

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            symbols: publicSymbolReport,
            docs: docReport,
            autoLink: linkResult,
          }, null, 2),
        }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_watch_status ──────────────────────────────────────
server.tool(
  'docrelay_watch_status',
  'Get the current status of the file watcher (running, events, errors)',
  async () => {
    try {
      const { getWatchStatus } = await import('./tools/watch.js');
      const status = getWatchStatus();
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(status, null, 2) }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

// ── docrelay_health ─────────────────────────────────────────────
server.tool(
  'docrelay_health',
  'Comprehensive system health check — database, codegraph, filesystem, doc freshness',
  async () => {
    try {
      const { docrelayHealth } = await import('./tools/health.js');
      const report = await docrelayHealth(db, projectRoot, () => codegraph.isAvailable(), DOCRELAY_VERSION);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(report, null, 2) }],
        isError: !report.healthy,
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: sanitizeError(err) }) }], isError: true };
    }
  },
);

  return server;
}

// ── Process wiring (stdio transport + signal handlers) ─────────
// Track the highest severity exit code across concurrent shutdown calls.
// If SIGINT (code 0) fires first and then uncaughtException (code 1) fires
// during the 500ms grace period, the crash code must NOT be downgraded to 0.
let shuttingDown = false;
let exitCode = 0;

async function shutdown(code: number, deps: DocrelayServerDeps): Promise<void> {
  // Escalate to the highest-severity exit code seen across concurrent calls.
  // A crash (code 1) arriving after a clean shutdown signal (code 0) must
  // win, so process supervisors (Docker, systemd, k8s) see the failure.
  if (code > exitCode) exitCode = code;
  if (shuttingDown) {
    // A higher-severity code arriving after shutdown already started must
    // still reach the graceful exit path — otherwise a crash during a clean
    // shutdown would exit 0 whenever the event loop drains before the
    // force-exit timer fires (the timer reads the escalated variable, but
    // process.exitCode was only set by the first call).
    process.exitCode = exitCode;
    return;
  }
  shuttingDown = true;

  console.error('DocRelay MCP Server shutting down...');
  try { await deps.codegraph.close(); } catch (err: any) {
    if (DOCRELAY_DEBUG) console.error('DocRelay: codegraph.close() failed during shutdown:', err instanceof Error ? err.message : err);
  }
  try { closeAllDbs(); } catch (err: any) {
    if (DOCRELAY_DEBUG) console.error('DocRelay: closeAllDbs() failed during shutdown — WAL may not have checkpointed:', err instanceof Error ? err.message : err);
  }
  // Use exitCode to let the event loop drain gracefully instead of
  // immediately terminating — gives async cleanup a chance to finish.
  // Exit code reflects the reason for shutdown: 0 for clean termination
  // (SIGINT/SIGTERM), 1 for crashes (uncaughtException/unhandledRejection).
  process.exitCode = exitCode;
  // Force-exit after a short grace period in case something is still pending
  setTimeout(() => { process.exit(exitCode); }, 500).unref();
}

/** Start the MCP server on stdio. Invoked by `doc-relay mcp` and by direct
 *  execution (`node dist/index.js`). */
export async function main(): Promise<void> {
  const deps = await initDeps();
  const server = createDocrelayServer(deps);

  process.on('SIGINT', () => { void shutdown(0, deps); });
  process.on('SIGTERM', () => { void shutdown(0, deps); });
  process.on('uncaughtException', (err) => {
    logInternalError('uncaught exception', err);
    void shutdown(1, deps);
  });
  process.on('unhandledRejection', (reason) => {
    logInternalError('unhandled rejection', reason);
    void shutdown(1, deps);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('DocRelay MCP Server running on stdio');
}

// Auto-start only when executed directly (`node dist/index.js`), not when
// imported — the CLI's `mcp` subcommand calls main() explicitly, and tests
// import createDocrelayServer without starting anything.
const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  void main().catch((err) => {
    logInternalError('Fatal error', err);
    process.exitCode = 1;
  });
}
