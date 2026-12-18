// src/tools/ack.ts — Acknowledge stale doc sections as accurate
import type Database from 'better-sqlite3';
import { assertDbOpen } from '../db/connection.js';
import { getDocSection, isIgnoredDocType, markDocRelayed, resolveDocSectionId } from '../db/docs.js';
import { compareWithBaseline, writeBaseline, readBaseline, acknowledgeRemovedDoc, readCompleteObservation } from '../sync/baseline.js';

export interface AckEntry {
  id: string;
  file: string;
  anchor: string;
}

export interface AckReport {
  /** Sections transitioned stale -> in_sync. */
  acknowledged: AckEntry[];
  /** Sections that were NOT stale (informational — nothing changed). */
  notStale: Array<AckEntry & { status: string }>;
  /** Requested doc ids that do not exist in the database. */
  notFound: string[];
}

/** Matches the sync --all-stale cap: batches beyond this need a second run,
 *  which also keeps a pathological DB from producing an unbounded report. */
const MAX_ACK_ALL = 5000;

/**
 * Mark stale doc sections as in_sync after a human/agent reviewed them and
 * found the content still accurate.
 *
 * Why this exists: a section goes stale whenever a LINKED symbol's signature
 * changes (scan) or a sync pass cannot verify it. When the section never
 * quoted the signature (loose auto-link, prose mention), there is nothing to
 * rewrite — sync deliberately leaves it stale ("could not locate documented
 * signature text"). Without an acknowledgement path the section was stuck:
 * `check --strict` (pre-commit/pre-push) failed forever. `confirm` does not
 * help — it records mapping review_status, not section staleness.
 *
 * This is a human decision, not an inference: the caller asserts the content
 * is accurate DESPITE the recorded change, so no content verification runs
 * here. The next scan refreshes content_hash as usual.
 */
function currentObservation(db: Database.Database): { symbols?: Set<string>; docs?: Set<string> } {
  const observation = readCompleteObservation(db);
  return { symbols: observation.symbolIds, docs: observation.docIds };
}

function reconcilePendingChanges(db: Database.Database): void {
  const rows = db.prepare("SELECT id, affected_docs FROM changelog WHERE sync_status = 'pending'").all() as Array<{ id: number; affected_docs: string }>;
  const resolve = db.prepare("UPDATE changelog SET sync_status = 'applied' WHERE id = ?");
  const docStatus = db.prepare('SELECT status FROM doc_sections WHERE id = ?');
  db.transaction(() => {
    for (const row of rows) {
      let affected: string[];
      try {
        const parsed = JSON.parse(row.affected_docs) as unknown;
        affected = Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
      } catch {
        continue;
      }
      const unresolved = affected.some((id) => (docStatus.get(id) as { status: string } | undefined)?.status === 'stale');
      if (!unresolved) resolve.run(row.id);
    }
  })();
}

export function refreshAcceptedBaseline(db: Database.Database, projectRoot?: string, acknowledgedDocIds?: ReadonlySet<string>): boolean {
  if (!projectRoot) return false;
  const observation = currentObservation(db);
  const comparison = compareWithBaseline(db, projectRoot, new Set(), observation.symbols, observation.docs);
  if (comparison.status === 'missing') return false;
  if (comparison.status === 'invalid') throw new Error(comparison.error ?? 'Invalid documentation baseline');
  if (acknowledgedDocIds && acknowledgedDocIds.size > 0) {
    writeBaseline(db, projectRoot, acknowledgedDocIds, undefined, undefined, observation.symbols, observation.docs);
    return true;
  }
  if (comparison.status !== 'clean') return false;
  writeBaseline(db, projectRoot);
  return true;
}

export function docrelayAck(
  db: Database.Database,
  opts: { docId?: string; removedId?: string; all?: boolean },
  projectRoot?: string,
): AckReport {
  assertDbOpen(db);
  const report: AckReport = { acknowledged: [], notStale: [], notFound: [] };

  if (opts.removedId) {
    if (opts.all || opts.docId) throw new Error('ack --removed is mutually exclusive with --doc and --all');
    if (!projectRoot) throw new Error('ack --removed requires a project root');
    const baseline = readBaseline(projectRoot);
    const matches = baseline?.docs.filter((row) => row.id === opts.removedId ||
      `${row.file}#${row.anchor}` === opts.removedId || row.anchor === opts.removedId) ?? [];
    if (matches.length > 1) throw new Error(`'${opts.removedId}' matches ${matches.length} doc sections — use file#anchor or the full ID`);
    const match = matches[0];
    if (!match) {
      report.notFound.push(opts.removedId);
      return report;
    }
    report.acknowledged.push({ id: match.id, file: match.file, anchor: match.anchor });
    acknowledgeRemovedDoc(db, projectRoot, match.id, currentObservation(db).symbols);
    reconcilePendingChanges(db);
    return report;
  }

  // `check --fresh` detects documentation-only edits in the baseline without
  // changing the local status. Admit those sections to the explicit review
  // queue so ack is a deliberate human/agent decision, not a no-op.
  if (projectRoot) {
    const observation = currentObservation(db);
    const comparison = compareWithBaseline(db, projectRoot, new Set(), observation.symbols, observation.docs);
    if (comparison.status === 'drift') {
      const requested = opts.all ? undefined : opts.docId;
      const mark = db.prepare("UPDATE doc_sections SET status = 'stale', updated_at = datetime('now') WHERE id = ? AND status != 'stale'");
      db.transaction(() => {
        for (const drift of comparison.drift) {
          if (drift.kind === 'mapping_unreviewed' || drift.kind === 'code_unreviewed') continue;
          if (isIgnoredDocType(db, getDocSection(db, drift.docId)?.doc_type ?? '')) continue;
          if (requested && drift.file && `${drift.file}#${drift.anchor}` !== requested && drift.docId !== requested && drift.anchor !== requested) continue;
          mark.run(drift.docId);
        }
      })();
    }
  }

  if (opts.all) {
    const stale = db.prepare(
      "SELECT id, file, anchor FROM doc_sections WHERE status = 'stale' ORDER BY id LIMIT ?",
    ).all(MAX_ACK_ALL) as AckEntry[];
    db.transaction(() => {
      for (const row of stale) {
        if (markDocRelayed(db, row.id)) {
          report.acknowledged.push(row);
        } else {
          report.notFound.push(row.id);
        }
      }
      if (projectRoot && report.acknowledged.length > 0) {
        reconcilePendingChanges(db);
        refreshAcceptedBaseline(db, projectRoot, new Set(report.acknowledged.map((row) => row.id)));
      }
    }).immediate();
    return report;
  }

  const docId = opts.docId;
  if (!docId) {
    throw new Error('ack requires a doc id or all=true');
  }
  // Accept file#anchor or a unique bare anchor in addition to the full ID.
  // Ambiguity is a usage error (throw with candidates); a simple miss keeps
  // the structured notFound report.
  const resolved = resolveDocSectionId(db, docId);
  if ('error' in resolved) {
    if (resolved.error.includes('matches')) throw new Error(resolved.error);
    report.notFound.push(docId);
    return report;
  }
  const row = getDocSection(db, resolved.id);
  if (!row) {
    report.notFound.push(docId); // concurrent delete between the two reads
    return report;
  }
  if (row.status !== 'stale') {
    report.notStale.push({ id: row.id, file: row.file, anchor: row.anchor, status: row.status });
    return report;
  }
  const acknowledged = db.transaction(() => {
    if (!markDocRelayed(db, row.id)) return false;
    reconcilePendingChanges(db);
    refreshAcceptedBaseline(db, projectRoot, new Set([row.id]));
    return true;
  }).immediate();
  if (acknowledged) {
    report.acknowledged.push({ id: row.id, file: row.file, anchor: row.anchor });
  } else {
    report.notFound.push(row.id); // concurrent delete — see the --all path
  }
  return report;
}
