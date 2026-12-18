import type Database from 'better-sqlite3';
import type { ExtractedSymbol } from '../extractors/interface.js';
import { contentHash, docSectionId } from '../utils/hash.js';
import { identifySymbols } from './identity-key.js';
import { markDocsStaleForSymbol } from '../db/docs.js';

interface Candidate {
  oldId: string;
  newId: string;
  symbol: ExtractedSymbol;
  kind: 'function' | 'class' | 'module' | 'api_endpoint' | 'type' | 'interface' | 'variable' | 'unknown';
  project: string;
  signature: string;
  bodyHash: string;
  evidence: 'same_location' | 'same_signature' | 'same_body';
}

function oldFile(location: string): string {
  return location.slice(0, location.lastIndexOf(':'));
}

/**
 * Find one-to-one rename/move matches. A candidate must be mutually unique;
 * deletion plus unrelated creation with the same generic body is therefore
 * left for review rather than silently inheriting human-reviewed mappings.
 */
export function planSymbolIdentityMigrations(
  db: Database.Database,
  extractedInput: ExtractedSymbol[],
): Candidate[] {
  const extracted = extractedInput.filter((symbol) =>
    symbol && typeof symbol.file === 'string' && typeof symbol.name === 'string' &&
    typeof symbol.language === 'string' && typeof symbol.kind === 'string');
  const existing = db.prepare(
    'SELECT id, name, kind, location, signature, raw_signature, body_hash, project FROM symbols',
  ).all() as Array<{
    id: string; name: string; kind: string; location: string;
    signature: string; raw_signature: string; body_hash: string; project: string;
  }>;
  const seenIds = new Set<string>();
  const fresh = identifySymbols(extracted).map(({ symbol, id }) => ({ symbol, id }));
  for (const { id } of fresh) seenIds.add(id);
  const missing = existing.filter((row) => !seenIds.has(row.id));
  const added = fresh.filter(({ id }) => !db.prepare('SELECT 1 FROM symbols WHERE id = ?').get(id));
  const candidates: Candidate[] = [];

  for (const { symbol, id: newId } of added) {
    const signature = contentHash(symbol.signature ?? '');
    const bodyHash = symbol.body ? contentHash(symbol.body) : '';
    const sameLocation = missing.filter((row) =>
      oldFile(row.location) === symbol.file && row.kind === symbol.kind);
    const exactName = sameLocation.filter((row) => row.name === symbol.name);
    const sameNameSignature = symbol.signature ? missing.filter((row) =>
      row.name === symbol.name && row.kind === symbol.kind && row.signature === signature) : [];
    const sameBody = bodyHash && signature
      ? missing.filter((row) => row.kind === symbol.kind && row.body_hash === bodyHash && row.body_hash !== '')
      : [];
    const pools: Array<[Candidate['evidence'], typeof missing]> = [
      ['same_location', sameLocation],
      ['same_signature', sameNameSignature],
      ['same_body', sameBody],
    ];
    for (const [evidence, pool] of pools) {
      // Same-name + same-location is an unchanged ID and cannot reach here.
      // Distinct names at one old location is strong rename evidence; an
      // unchanged name is handled by signature/body matching below.
      const eligible = evidence === 'same_location'
        ? pool.filter((row) => row.name !== symbol.name && bodyHash && row.body_hash === bodyHash)
        : pool;
      if (eligible.length === 1 && exactName.length === 0) {
        candidates.push({ oldId: eligible[0].id, newId, symbol, kind: symbol.kind as Candidate['kind'], project: eligible[0].project, signature, bodyHash, evidence });
        break;
      }
    }
  }

  const oldCounts = new Map<string, number>();
  const newCounts = new Map<string, number>();
  for (const candidate of candidates) {
    oldCounts.set(candidate.oldId, (oldCounts.get(candidate.oldId) ?? 0) + 1);
    newCounts.set(candidate.newId, (newCounts.get(candidate.newId) ?? 0) + 1);
  }
  return candidates.filter((candidate) => oldCounts.get(candidate.oldId) === 1 && newCounts.get(candidate.newId) === 1);
}

export function applySymbolIdentityMigration(
  db: Database.Database,
  candidate: Candidate,
): void {
  const previous = db.prepare('SELECT * FROM symbols WHERE id = ?').get(candidate.oldId) as {
    id: string; name: string; location: string; raw_signature: string; signature: string;
  } | undefined;
  if (!previous) return;
  const affected = markDocsStaleForSymbol(db, candidate.oldId);
  const previousFile = oldFile(previous.location);
  const oldInlineId = docSectionId(previousFile, `inline:${previous.name}`);
  const newInlineId = docSectionId(candidate.symbol.file, `inline:${candidate.symbol.name}`);

  db.transaction(() => {
    db.pragma('defer_foreign_keys = ON');
    db.prepare(
      `INSERT INTO symbols (id, name, kind, project, location, signature, raw_signature, body_hash, metadata, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, metadata, created_at, datetime('now') FROM symbols WHERE id = ?`,
    ).run(candidate.newId, candidate.symbol.name, candidate.kind, candidate.project,
      `${candidate.symbol.file}:${candidate.symbol.line}`, candidate.signature,
      candidate.symbol.raw_signature ?? candidate.symbol.signature ?? '', candidate.bodyHash, candidate.oldId);
    db.prepare('INSERT OR REPLACE INTO symbol_aliases (old_id, symbol_id) VALUES (?, ?)').run(candidate.oldId, candidate.newId);
    db.prepare('UPDATE mappings SET symbol_id = ? WHERE symbol_id = ?').run(candidate.newId, candidate.oldId);
    db.prepare('UPDATE review_history SET symbol_id = ? WHERE symbol_id = ?').run(candidate.newId, candidate.oldId);
    db.prepare('UPDATE changelog SET symbol_id = ? WHERE symbol_id = ?').run(candidate.newId, candidate.oldId);
    db.prepare('DELETE FROM symbols WHERE id = ?').run(candidate.oldId);

    if (oldInlineId !== newInlineId) {
      db.prepare('INSERT OR REPLACE INTO doc_aliases (old_id, doc_id) VALUES (?, ?)').run(
        `${previousFile}#inline:${previous.name}`, `${candidate.symbol.file}#inline:${candidate.symbol.name}`,
      );
      const oldDoc = db.prepare('SELECT * FROM doc_sections WHERE id = ?').get(oldInlineId) as {
        id: string; file: string; anchor: string; content_hash: string; doc_type: string; status: string; created_at: string; updated_at: string;
      } | undefined;
      if (oldDoc) {
        db.prepare('UPDATE mappings SET doc_id = ? WHERE doc_id = ?').run(newInlineId, oldInlineId);
        db.prepare('UPDATE review_history SET doc_id = ? WHERE doc_id = ?').run(newInlineId, oldInlineId);
        db.prepare('INSERT INTO doc_sections (id, file, anchor, content_hash, doc_type, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          newInlineId, candidate.symbol.file, `inline:${candidate.symbol.name}`, oldDoc.content_hash,
          oldDoc.doc_type, 'stale', oldDoc.created_at, oldDoc.updated_at,
        );
        db.prepare('DELETE FROM doc_sections WHERE id = ?').run(oldInlineId);
      }
    }
    db.prepare('UPDATE symbols SET metadata = ? WHERE id = ?').run(
      JSON.stringify({ identity: { from: previous.location, evidence: candidate.evidence } }), candidate.newId,
    );
    const changeType = previous.name !== candidate.symbol.name ? 'renamed' : 'moved';
    const identitySyncStatus = affected.length > 0 ? 'pending' : 'applied';
    db.prepare(
      "INSERT INTO changelog (symbol_id, change_type, old_sig, new_sig, affected_docs, sync_status) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(candidate.newId, changeType, previous.raw_signature || previous.signature, candidate.symbol.raw_signature ?? candidate.symbol.signature ?? '', JSON.stringify(affected), identitySyncStatus);
    if (candidate.signature !== previous.signature) {
      db.prepare(
        "INSERT INTO changelog (symbol_id, change_type, old_sig, new_sig, affected_docs, sync_status) VALUES (?, 'signature_changed', ?, ?, ?, ?)",
      ).run(candidate.newId, previous.raw_signature || previous.signature, candidate.symbol.raw_signature ?? candidate.symbol.signature ?? '', JSON.stringify(affected), identitySyncStatus);
    }
  })();
}
