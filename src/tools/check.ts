import type Database from 'better-sqlite3';
import { logInternalError } from '../utils/error-log.js';
import { assertDbOpen } from '../db/connection.js';
import { compareWithBaseline, writeBaseline, readBaseline, captureBaseline, BaselineReviewError, type BaselineDrift } from '../sync/baseline.js';
import { ensureMapping } from '../db/mappings.js';

export interface CheckReport {
  passed: boolean;
  staleDocs: Array<{
    id: string;
    file: string;
    anchor: string;
    doc_type: string;
    status: string;
    linkedSymbols: string[];
  }>;
  summary: string;
  error?: string;
  verification?: 'verified' | 'baseline_missing' | 'baseline_invalid' | 'local_only' | 'failed';
  baselinePath?: string;
  baselineRequired?: boolean;
  scope?: 'file' | 'project';
  globalPassed?: boolean;
  globalDrift?: number;
  drift?: BaselineDrift[];
}

// `passed` reflects the true documentation-health state: it is `true` only
// when NO docs are stale. Strict-mode gating (exit codes) is handled by
// callers — this function intentionally has no `strict` parameter because
// it never altered the result and was misleading at call sites.
export function docrelayCheck(
  db: Database.Database,
  opts: {
    projectRoot?: string;
    verify?: boolean;
    accept?: boolean;
    observedIds?: ReadonlySet<string>;
    observedDocIds?: ReadonlySet<string>;
  } = {},
): CheckReport {
  try {
    assertDbOpen(db);
    const ignoredTypes = new Set((db.prepare("SELECT value FROM metadata WHERE key = 'ignored_doc_types'").get() as { value: string } | undefined)?.value.split(',').filter(Boolean) ?? []);
    const staleRows = (db.prepare(`
      SELECT d.id, d.file, d.anchor, d.doc_type, d.status, m.symbol_id
      FROM doc_sections d
      LEFT JOIN mappings m ON m.doc_id = d.id
      WHERE d.status = 'stale'
      ORDER BY d.id
      LIMIT 10000
    `).all() as Array<{ id: string; file: string; anchor: string; doc_type: string; status: string; symbol_id: string | null }>)
      .filter((row) => (!opts.observedDocIds || opts.observedDocIds.has(row.id)) && !ignoredTypes.has(row.doc_type));

    // Group by doc_id to collect linked symbols per doc
    const docMap = new Map<string, {
      id: string; file: string; anchor: string; doc_type: string; status: string; linkedSymbols: string[];
    }>();
    for (const row of staleRows) {
      let entry = docMap.get(row.id);
      if (!entry) {
        entry = { id: row.id, file: row.file, anchor: row.anchor, doc_type: row.doc_type, status: row.status, linkedSymbols: [] };
        docMap.set(row.id, entry);
      }
      if (row.symbol_id) {
        entry.linkedSymbols.push(row.symbol_id);
      }
    }
    let staleDocs = [...docMap.values()];

    let passed = staleDocs.length === 0;
    let summary: string;
    if (staleDocs.length === 0) {
      summary = 'No locally stale documentation; accepted-baseline verification has not run.';
    } else {
      const uniqueFiles = [...new Set(staleDocs.map((d) => d.file))];
      summary = `${staleDocs.length} doc section(s) are stale across ${uniqueFiles.length} file(s): ${uniqueFiles.join(', ')}`;
    }
    let verification: CheckReport['verification'] = 'local_only';
    let baselinePath: string | undefined;
    let baselineRequired = false;
    let drift: BaselineDrift[] | undefined;
    let baselineFailed = false;

    if (opts.projectRoot && opts.verify) {
      const ignoredMappings = new Set(
        (db.prepare("SELECT symbol_id, doc_id, rel_type FROM mappings WHERE review_status = 'rejected'").all() as Array<{ symbol_id: string; doc_id: string; rel_type: string }>)
          .map((row) => `${row.symbol_id}\0${row.doc_id}\0${row.rel_type}`),
      );
      if (opts.accept) {
        const initial = compareWithBaseline(db, opts.projectRoot, ignoredMappings, opts.observedIds, opts.observedDocIds);
        const confirmedMappings = new Set((db.prepare("SELECT symbol_id, doc_id, rel_type FROM mappings WHERE review_status = 'confirmed'").all() as Array<{ symbol_id: string; doc_id: string; rel_type: string }>)
          .map((row) => `${row.symbol_id}\0${row.doc_id}`));
        const pendingReview = initial.drift.filter((entry) => {
          if (!['mapping_unreviewed', 'code_unreviewed', 'doc_unreviewed'].includes(entry.kind)) return true;
          return !entry.symbolId || !confirmedMappings.has(`${entry.symbolId}\0${entry.docId}`);
        });
        if (pendingReview.length > 0 || initial.status === 'invalid') {
          return {
            passed: false, staleDocs, summary: `${pendingReview.length} difference(s) require review before the baseline can be accepted.`,
            verification: 'failed', baselinePath: initial.path, baselineRequired: true, drift: initial.drift,
          };
        }
        if (initial.status === 'clean' || pendingReview.length === 0) {
          const previous = readBaseline(opts.projectRoot);
          const current = captureBaseline(db, opts.observedIds, opts.observedDocIds);
          const autoMappings = new Set((db.prepare(
            "SELECT symbol_id, doc_id, rel_type FROM mappings WHERE review_status = 'auto' AND confidence >= 0.7",
          ).all() as Array<{ symbol_id: string; doc_id: string; rel_type: string }>)
            .filter((row) => current.symbols.some((symbol) => symbol.id === row.symbol_id) && current.docs.some((doc) => doc.id === row.doc_id))
            .map((row) => `${row.symbol_id}\0${row.doc_id}\0${row.rel_type}`));
          if (previous && current.mappings.some((row) => autoMappings.has(`${row.symbol_id}\0${row.doc_id}\0${row.rel_type}`))) {
            return {
              passed: false, staleDocs,
              summary: 'Review code-to-doc mappings before accepting the working tree. Confirm or reject automatic mappings explicitly; accepting a baseline cannot overturn a rejection.',
              verification: 'failed', baselinePath: initial.path, baselineRequired: true, drift: initial.drift,
            };
          }
        }
      }
      if (opts.accept) {
        try {
          writeBaseline(db, opts.projectRoot, undefined, opts.observedIds, opts.observedDocIds);
        } catch (err) {
          if (err instanceof BaselineReviewError) {
            return { passed: false, staleDocs, summary: err.message, verification: 'failed', baselinePath: '.docrelay/baseline.json', baselineRequired: true };
          }
          throw err;
        }
      }
      const baseline = compareWithBaseline(db, opts.projectRoot, ignoredMappings, opts.observedIds, opts.observedDocIds);
      baselinePath = baseline.path;
      baselineRequired = baseline.status !== 'clean';
      drift = baseline.drift;
      if (baseline.status === 'missing') {
        verification = 'baseline_missing';
        baselineFailed = true;
        summary = `No accepted documentation baseline exists. Run \`doc-relay scan\`, review mappings with \`doc-relay review\`, then run \`doc-relay check --accept\` to establish ${baseline.path}.`;
      } else if (baseline.status === 'invalid') {
        verification = 'baseline_invalid';
        baselineFailed = true;
        summary = baseline.error ?? 'Documentation baseline could not be read.';
      } else if (baseline.status === 'drift') {
        verification = 'failed';
        const mark = db.prepare("UPDATE doc_sections SET status = 'stale', updated_at = datetime('now') WHERE id = ? AND status != 'stale'");
        db.transaction(() => {
          for (const entry of baseline.drift) {
            if (entry.kind !== 'mapping_unreviewed' && entry.kind !== 'code_unreviewed' && entry.kind !== 'doc_removed') {
              mark.run(entry.docId);
              if (entry.symbolId && entry.kind === 'code_changed') {
                const symbolExists = db.prepare('SELECT 1 FROM symbols WHERE id = ?').get(entry.symbolId);
                const docExists = db.prepare('SELECT 1 FROM doc_sections WHERE id = ?').get(entry.docId);
                if (symbolExists && docExists) {
                  ensureMapping(db, { symbol_id: entry.symbolId, doc_id: entry.docId, rel_type: 'describes', review_status: 'auto', confidence: 1 });
                }
              }
            }
          }
        })();
        const docTypeStmt = db.prepare('SELECT doc_type FROM doc_sections WHERE id = ?');
        for (const entry of baseline.drift) {
          const existing = docMap.get(entry.docId);
          if (existing) {
            if (entry.symbolId && !existing.linkedSymbols.includes(entry.symbolId)) existing.linkedSymbols.push(entry.symbolId);
            continue;
          }
          docMap.set(entry.docId, {
            id: entry.docId, file: entry.file, anchor: entry.anchor,
            doc_type: (docTypeStmt.get(entry.docId) as { doc_type: string } | undefined)?.doc_type ?? 'standalone',
            status: entry.kind,
            linkedSymbols: entry.symbolId ? [entry.symbolId] : [],
          });
        }
        staleDocs = [...docMap.values()].sort((a, b) => a.id.localeCompare(b.id));
        baselineFailed = true;
        summary = `${baseline.drift.length} unreviewed code/documentation difference(s) found against ${baseline.path}. Run \`doc-relay sync --all-stale\`, review the changes, then ack accurate sections.`;
      } else {
        verification = 'verified';
        if (staleDocs.length === 0) summary = `Monitored documentation matches the accepted baseline (${baseline.path}).`;
      }
    }

    if (baselineFailed || staleDocs.length > 0) {
      passed = false;
      const uniqueFiles = [...new Set(staleDocs.map((d) => d.file).filter(Boolean))];
      if (verification !== 'failed' && staleDocs.length > 0) {
        summary = `${staleDocs.length} doc section(s) are stale across ${uniqueFiles.length} file(s): ${uniqueFiles.join(', ')}`;
      }
    }

    return { passed, staleDocs, summary, verification, ...(baselinePath ? { baselinePath, baselineRequired } : {}), ...(drift ? { drift } : {}) };
  } catch (err: any) {
    logInternalError('docrelayCheck failed', err);
    // Database errors always indicate the check could not run — the result
    // is not trustworthy regardless of strict mode. Return passed: false
    // with a sanitized error message to prevent information disclosure.
    return {
      passed: false,
      staleDocs: [],
      summary: `Database error: check server logs for details.`,
      error: 'Database query error — check server logs for details',
    };
  }
}

export function filterCheckReport(report: CheckReport, file: string): CheckReport {
  const staleDocs = report.staleDocs.filter((doc) => doc.file === file);
  const drift = report.drift?.filter((entry) => entry.file === file) ?? [];
  const passed = report.verification !== 'baseline_missing' && report.verification !== 'baseline_invalid' &&
    staleDocs.length === 0 && drift.length === 0;
  const files = [...new Set(staleDocs.map((doc) => doc.file))];
  const summary = staleDocs.length > 0
    ? `${staleDocs.length} doc section(s) stale across ${files.length} file(s): ${files.join(', ')}`
    : passed ? 'Documentation in this file matches the accepted baseline.' : report.summary;
  return { ...report, passed, staleDocs, drift, summary, scope: 'file', globalPassed: report.passed, globalDrift: report.drift?.length ?? 0 };
}

/**
 * Format a CheckReport as human-readable markdown.
 */
export function formatCheckMarkdown(report: CheckReport): string {
  const lines: string[] = [];

  lines.push('## DocRelay Check');
  lines.push('');

  if (report.error) {
    lines.push(`**Error:** ${report.error}`);
    lines.push('');
    return lines.join('\n');
  }

  if (report.staleDocs.length === 0) {
    lines.push(report.summary);
    lines.push('');
    return lines.join('\n');
  }

  const uniqueFiles = [...new Set(report.staleDocs.map((d) => d.file))];
  lines.push(`${report.staleDocs.length} doc section(s) stale across ${uniqueFiles.length} file(s):`);
  lines.push('');

  for (const doc of report.staleDocs) {
    const anchorLabel = doc.anchor ? `#${doc.anchor}` : '';
    lines.push(`### ${doc.file || '.docrelay/baseline.json'}${anchorLabel}`);
    lines.push('');
    lines.push(`- **Status:** ${doc.status}`);
    lines.push(`- **Type:** ${doc.doc_type}`);
    if (doc.linkedSymbols.length > 0) {
      lines.push(`- **Linked symbols:** ${doc.linkedSymbols.join(', ')}`);
    }
    lines.push('');
  }

  lines.push('Next steps: run `doc-relay sync` to propagate code changes into the docs;');
  lines.push('if a section is already accurate, acknowledge it with `doc-relay ack --doc <id>`.');
  lines.push('');

  return lines.join('\n');
}

/**
 * Format a CheckReport as GitHub Actions workflow command annotations.
 * Outputs ::warning for each stale doc section and ::error if the
 * overall check fails (passed === false).
 */
export function formatCheckCI(report: CheckReport): string {
  const lines: string[] = [];

  for (const doc of report.staleDocs) {
    const escapedFile = (doc.file || '.docrelay/baseline.json').replace(/,/g, '%2C').replace(/\r?\n/g, '%0A');
    const escapedMessage = (doc.anchor
      ? `Section '${doc.anchor}' has stale documentation`
      : 'Documentation is stale'
    ).replace(/,/g, '%2C').replace(/\r?\n/g, '%0A');

    lines.push(`::warning file=${escapedFile}::${escapedMessage}`);
  }

  if (!report.passed) {
    lines.push(`::error file=.::Documentation is out of sync with code`);
  }

  return lines.join('\n') + '\n';
}

/**
 * Format a CheckReport as a shields.io endpoint JSON payload, suitable for
 * generating a documentation-health badge in CI (write it to a file, publish
 * it via GitHub/GitLab Pages or an artifact, then point
 * `https://img.shields.io/endpoint?url=...` at the hosted JSON).
 */
export function formatCheckShields(report: CheckReport): string {
  const stale = report.staleDocs.length;
  const payload = report.passed
    ? { schemaVersion: 1, label: 'docs', message: 'in sync', color: 'brightgreen' }
    : report.verification === 'baseline_missing' || report.verification === 'baseline_invalid'
      ? { schemaVersion: 1, label: 'docs', message: 'unverified', color: 'lightgrey' }
      : { schemaVersion: 1, label: 'docs', message: `${stale} stale`, color: 'red' };
  return JSON.stringify(payload);
}
