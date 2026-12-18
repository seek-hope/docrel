import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { logInternalError } from '../utils/error-log.js';
import { assertDbOpen } from '../db/connection.js';
import { ignoredDocTypes } from '../db/docs.js';
import { compareWithBaseline, readCompleteObservation } from '../sync/baseline.js';

/** Watch-mode failure markers surfaced in status output. `failed` is the
 *  last scan failure (cleared by the next successful scan); `crashed` means
 *  the filesystem watcher itself died (cleared when a new watch starts). */
export interface WatchMarkers {
  failed?: { at: string; error: string };
  crashed?: { at: string; eventsProcessed?: number; errorsEncountered?: number };
}

export interface StatusReport {
  totalSymbols: number;
  linkedSymbols: number;
  linkedPercentage: number;
  stronglyLinkedSymbols: number;
  stronglyLinkedPercentage: number;
  monitoredDocs: number;
  monitoredDocPercentage: number;
  docCoverage: Record<'inline' | 'standalone' | 'generated' | 'architecture', {
    total: number;
    monitored: number;
    monitoredPercentage: number;
  }>;
  syncedDocs: number;
  staleDocs: number;
  totalDocs: number;
  syncPercentage: number;
  pendingChanges: number;
  lastScan: string | null;
  verification?: 'verified' | 'baseline_missing' | 'baseline_invalid' | 'drift' | 'local_only';
  baselineDrift?: number;
  watch?: WatchMarkers;
  error?: string;
}

/** Read a watch marker file best-effort: tiny size cap, tolerant JSON parse. */
function readMarker<T>(file: string): T | undefined {
  try {
    const st = fs.statSync(file);
    if (st.size > 4096) return undefined;
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
  } catch {
    return undefined;
  }
}

export function docrelayStatus(db: Database.Database, projectRoot?: string): StatusReport {
  try {
    assertDbOpen(db);
    const report: StatusReport = db.transaction(() => {
      const observation = readCompleteObservation(db);
      const ignored = ignoredDocTypes(db);
      const activeDocs = (db.prepare('SELECT id, doc_type FROM doc_sections').all() as Array<{ id: string; doc_type: string }>)
        .filter((doc) => !ignored.has(doc.doc_type));
      const observedDocs = observation.docIds;
      const currentDocs = activeDocs.filter((doc) => !observedDocs || observedDocs.has(doc.id));
      const activeDocIds = new Set(currentDocs.map((doc) => doc.id));
      const totalSymbols = observation.symbolIds?.size ?? (db.prepare('SELECT COUNT(*) as c FROM symbols').get() as { c: number }).c;
      const linkedRows = db.prepare('SELECT symbol_id, doc_id, review_status, confidence FROM mappings').all() as Array<{ symbol_id: string; doc_id: string; review_status: string; confidence: number }>;
      const linkedSymbolIds = new Set(linkedRows.filter((row) => activeDocIds.has(row.doc_id)).map((row) => row.symbol_id));
      const strongRows = linkedRows.filter((row) => activeDocIds.has(row.doc_id) && (row.review_status === 'confirmed' || (row.review_status !== 'rejected' && row.confidence >= 0.7)));
      const linkedSymbols = linkedSymbolIds.size;
      const stronglyLinkedSymbols = new Set(strongRows.map((row) => row.symbol_id)).size;
      const monitoredDocs = new Set(strongRows.map((row) => row.doc_id)).size;
      const totalDocs = activeDocIds.size;
      const docCoverage = Object.fromEntries((['inline', 'standalone', 'generated', 'architecture'] as const).map((type) => {
        const ids = new Set(activeDocs.filter((doc) => doc.doc_type === type).map((doc) => doc.id));
        const monitored = new Set(strongRows.filter((row) => ids.has(row.doc_id)).map((row) => row.doc_id)).size;
        const total = ids.size;
        return [type, { total, monitored, monitoredPercentage: total > 0 ? Math.round((monitored / total) * 100) : 0 }];
      })) as StatusReport['docCoverage'];
      const activeRows = currentDocs;
      const statusRows = db.prepare('SELECT id, status FROM doc_sections').all() as Array<{ id: string; status: string }>;
      const statusById = new Map(statusRows.map((row) => [row.id, row.status]));
      const syncedDocs = activeRows.reduce((count, doc) => count + (statusById.get(doc.id) === 'in_sync' ? 1 : 0), 0);
      const staleDocs = activeRows.reduce((count, doc) => count + (statusById.get(doc.id) === 'stale' ? 1 : 0), 0);
      const pendingChanges = (db.prepare(
        "SELECT COUNT(*) as c FROM changelog WHERE sync_status = 'pending'",
      ).get() as { c: number }).c;

      // Query the last scan timestamp from the metadata table.
      // MAX(updated_at) FROM symbols reflects the last time a symbol changed,
      // not the last scan time — unchanged symbols retain old timestamps,
      // so a scan that detects zero changes would show a stale timestamp.
      const lastScanRow = db.prepare(
        "SELECT value as lastScan FROM metadata WHERE key = 'last_scan_at'"
      ).get() as { lastScan: string | null } | undefined;
      const lastScan = lastScanRow?.lastScan ?? null;

      return {
        totalSymbols,
        linkedSymbols,
        linkedPercentage: totalSymbols > 0 ? Math.round((linkedSymbols / totalSymbols) * 100) : 0,
        stronglyLinkedSymbols,
        stronglyLinkedPercentage: totalSymbols > 0 ? Math.round((stronglyLinkedSymbols / totalSymbols) * 100) : 0,
        monitoredDocs,
        monitoredDocPercentage: totalDocs > 0 ? Math.round((monitoredDocs / totalDocs) * 100) : 0,
        docCoverage,
        syncedDocs,
        staleDocs,
        totalDocs,
        syncPercentage: totalDocs > 0 ? Math.round((syncedDocs / totalDocs) * 100) : 0,
        pendingChanges,
        lastScan,
      };
    })();
    // Watch-mode failure markers live on the filesystem, not in the DB, so
    // they are attached outside the transaction. `watch-failed` is cleared
    // by the next successful scan; `watch-crashed` by the next watch start.
    if (projectRoot) {
      const observation = readCompleteObservation(db);
      const baseline = compareWithBaseline(db, projectRoot, new Set(), observation.symbolIds, observation.docIds);
      report.verification = baseline.status === 'clean' ? 'verified'
        : baseline.status === 'drift' ? 'drift'
        : baseline.status === 'missing' ? 'baseline_missing' : 'baseline_invalid';
      if (baseline.status === 'drift') report.baselineDrift = baseline.drift.length;
      const dir = path.join(projectRoot, '.docrelay');
      const failed = readMarker<NonNullable<WatchMarkers['failed']>>(path.join(dir, 'watch-failed'));
      const crashed = readMarker<NonNullable<WatchMarkers['crashed']>>(path.join(dir, 'watch-crashed'));
      if (failed || crashed) {
        report.watch = { ...(failed ? { failed } : {}), ...(crashed ? { crashed } : {}) };
      }
    }
    return report;
  } catch (err: any) {
    logInternalError('docrelayStatus failed', err);
    return {
      totalSymbols: 0, linkedSymbols: 0, linkedPercentage: 0,
      stronglyLinkedSymbols: 0, stronglyLinkedPercentage: 0,
      monitoredDocs: 0, monitoredDocPercentage: 0,
      docCoverage: Object.fromEntries(['inline', 'standalone', 'generated', 'architecture'].map((type) => [type, { total: 0, monitored: 0, monitoredPercentage: 0 }])) as StatusReport['docCoverage'],
      syncedDocs: 0, staleDocs: 0, totalDocs: 0,
      syncPercentage: 0, pendingChanges: 0, lastScan: null,
      error: 'Database query error — check server logs for details',
      verification: 'local_only',
    };
  }
}
