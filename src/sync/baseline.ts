import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { assertDbOpen } from '../db/connection.js';
import { docSectionId, contentHash } from '../utils/hash.js';

export const BASELINE_SCHEMA_VERSION = 1;
export const BASELINE_RELATIVE_PATH = path.join('.docrelay', 'baseline.json');
const MAX_BASELINE_BYTES = 50 * 1024 * 1024;

export interface BaselineSymbol {
  id: string;
  name?: string;
  kind?: string;
  language?: string;
  location?: string;
  raw_signature?: string;
  signature: string;
  body_hash?: string;
}

export interface BaselineDoc {
  id: string;
  file: string;
  anchor: string;
  content_hash: string;
  doc_type: string;
}

export interface BaselineMapping {
  symbol_id: string;
  doc_id: string;
  rel_type: string;
}

export interface DocrelayBaseline {
  version: number;
  symbols: BaselineSymbol[];
  docs: BaselineDoc[];
  mappings: BaselineMapping[];
  /** Explicitly human/agent-confirmed relationships, including weak links. */
  confirmed?: BaselineMapping[];
  /** Rejected relationships are durable review decisions too. Fresh clones
   *  must not resurrect them as new automatic mappings. */
  rejected?: BaselineMapping[];
  /** Optional historical identity edges. Fresh checkouts use these to apply
   *  prior rename/move acceptance without a local symbol_aliases table. */
  aliases?: Record<string, string>;
}

export type BaselineDriftKind =
  | 'code_changed'
  | 'code_unreviewed'
  | 'code_removed'
  | 'doc_changed'
  | 'doc_unreviewed'
  | 'doc_removed'
  | 'mapping_unreviewed';

export interface BaselineDrift {
  docId: string;
  file: string;
  anchor: string;
  kind: BaselineDriftKind;
  symbolId?: string;
  detail: string;
}

export interface BaselineComparison {
  status: 'missing' | 'invalid' | 'clean' | 'drift';
  drift: BaselineDrift[];
  error?: string;
  path: string;
}

export function captureBaseline(
  db: Database.Database,
  observedIds?: ReadonlySet<string>,
  observedDocIds?: ReadonlySet<string>,
): DocrelayBaseline {
  assertDbOpen(db);
  const symbols = db.prepare(
    'SELECT id, name, kind, location, raw_signature, signature, body_hash FROM symbols ORDER BY id',
  ).all() as BaselineSymbol[];
  const filteredSymbols = observedIds ? symbols.filter((row) => observedIds.has(row.id)) : symbols;
  const docs = db.prepare(
    'SELECT id, file, anchor, content_hash, doc_type FROM doc_sections ORDER BY id',
  ).all() as BaselineDoc[];
  const ignoredTypes = new Set((db.prepare('SELECT value FROM metadata WHERE key = ?').get('ignored_doc_types') as { value: string } | undefined)?.value?.split(',').filter(Boolean) ?? []);
  const filteredDocs = (observedDocIds ? docs.filter((row) => observedDocIds.has(row.id)) : docs)
    .filter((row) => !ignoredTypes.has(row.doc_type));
  const mappings = db.prepare(
    `SELECT symbol_id, doc_id, rel_type FROM mappings
     WHERE review_status != 'rejected'
       AND (review_status = 'confirmed' OR confidence >= 0.7)
     ORDER BY symbol_id, doc_id, rel_type`,
  ).all() as BaselineMapping[];
  const symbolIds = new Set(filteredSymbols.map((row) => row.id));
  const docIds = new Set(filteredDocs.map((row) => row.id));
  const filteredMappings = mappings.filter((row) => symbolIds.has(row.symbol_id) && docIds.has(row.doc_id));
  const confirmed = (db.prepare(
    "SELECT symbol_id, doc_id, rel_type FROM mappings WHERE review_status = 'confirmed' ORDER BY symbol_id, doc_id, rel_type",
  ).all() as BaselineMapping[]).filter((row) => symbolIds.has(row.symbol_id) && docIds.has(row.doc_id));
  const rejected = (db.prepare(
    "SELECT symbol_id, doc_id, rel_type FROM mappings WHERE review_status = 'rejected' ORDER BY symbol_id, doc_id, rel_type",
  ).all() as BaselineMapping[]).filter((row) => symbolIds.has(row.symbol_id) && docIds.has(row.doc_id));
  const aliasRows = db.prepare('SELECT old_id, symbol_id FROM symbol_aliases ORDER BY old_id').all() as Array<{ old_id: string; symbol_id: string }>;
  const docAliasRows = db.prepare('SELECT old_id, doc_id FROM doc_aliases ORDER BY old_id').all() as Array<{ old_id: string; doc_id: string }>;
  const aliases = Object.fromEntries([...aliasRows.map((row) => [row.old_id, row.symbol_id]), ...docAliasRows.map((row) => [row.old_id, row.doc_id])]);
  return { version: BASELINE_SCHEMA_VERSION, symbols: filteredSymbols, docs: filteredDocs, mappings: filteredMappings, ...(confirmed.length > 0 ? { confirmed } : {}), ...(rejected.length > 0 ? { rejected } : {}), ...(aliasRows.length + docAliasRows.length > 0 ? { aliases } : {}) };
}

function validateBaseline(value: unknown): DocrelayBaseline {
  if (!value || typeof value !== 'object') throw new Error('baseline must be a JSON object');
  const candidate = value as Partial<DocrelayBaseline>;
  if (candidate.version !== BASELINE_SCHEMA_VERSION) {
    throw new Error(`unsupported baseline version ${String(candidate.version)}; expected ${BASELINE_SCHEMA_VERSION}`);
  }
  if (!Array.isArray(candidate.symbols) || !Array.isArray(candidate.docs) || !Array.isArray(candidate.mappings)) {
    throw new Error('baseline must contain symbols, docs, and mappings arrays');
  }
  const validRecord = (row: unknown, fields: string[]): boolean =>
    Boolean(row && typeof row === 'object' && fields.every((field) =>
      typeof (row as Record<string, unknown>)[field] === 'string'));
  if (!candidate.symbols.every((row) => validRecord(row, ['id', 'signature'])) ||
      !candidate.docs.every((row) => validRecord(row, ['id', 'file', 'anchor', 'content_hash', 'doc_type'])) ||
      !candidate.mappings.every((row) => validRecord(row, ['symbol_id', 'doc_id', 'rel_type']))) {
    throw new Error('baseline contains a malformed entry');
  }
  const unique = (rows: Array<{ id: string }>): boolean => new Set(rows.map((row) => row.id)).size === rows.length;
  if (!unique(candidate.symbols) || !unique(candidate.docs)) throw new Error('baseline contains duplicate IDs');
  const mappingKeys = candidate.mappings.map((row) => `${row.symbol_id}\0${row.doc_id}\0${row.rel_type}`);
  const acceptedMappingKeys = new Set(mappingKeys);
  if (acceptedMappingKeys.size !== mappingKeys.length) throw new Error('baseline contains duplicate mappings');
  if (candidate.confirmed !== undefined) {
    if (!Array.isArray(candidate.confirmed) || !candidate.confirmed.every((row) => validRecord(row, ['symbol_id', 'doc_id', 'rel_type']))) {
      throw new Error('baseline confirmed mappings are malformed');
    }
    const confirmedKeys = candidate.confirmed.map(mappingKey);
    if (new Set(confirmedKeys).size !== confirmedKeys.length || confirmedKeys.some((key) => !acceptedMappingKeys.has(key))) {
      throw new Error('baseline confirmed mappings must be unique accepted mappings');
    }
  }
  if (candidate.rejected !== undefined) {
    if (!Array.isArray(candidate.rejected) || !candidate.rejected.every((row) => validRecord(row, ['symbol_id', 'doc_id', 'rel_type']))) {
      throw new Error('baseline rejected mappings are malformed');
    }
    const rejectedKeys = candidate.rejected.map(mappingKey);
    if (new Set(rejectedKeys).size !== rejectedKeys.length) throw new Error('baseline contains duplicate rejected mappings');
    if (rejectedKeys.some((key) => acceptedMappingKeys.has(key))) throw new Error('baseline mapping cannot be both accepted and rejected');
    if (candidate.confirmed?.some((row) => rejectedKeys.includes(mappingKey(row)))) throw new Error('baseline mapping cannot be both confirmed and rejected');
  }
  if (candidate.aliases !== undefined) {
    if (!candidate.aliases || typeof candidate.aliases !== 'object' || Array.isArray(candidate.aliases) ||
        !Object.entries(candidate.aliases).every(([oldId, newId]) => typeof newId === 'string' && oldId !== newId)) {
      throw new Error('baseline aliases must be an object of distinct string IDs');
    }
    for (const oldId of Object.keys(candidate.aliases)) {
      const seen = new Set<string>();
      let current = oldId;
      while (candidate.aliases[current] !== undefined) {
        if (seen.has(current)) throw new Error('baseline aliases contain a cycle');
        seen.add(current);
        current = candidate.aliases[current];
      }
    }
  }
  return candidate as DocrelayBaseline;
}

export function readBaseline(projectRoot: string): DocrelayBaseline | undefined {
  const root = path.resolve(projectRoot);
  const file = path.resolve(root, BASELINE_RELATIVE_PATH);
  if (!file.startsWith(root + path.sep)) throw new Error('invalid baseline path');
  let raw: string;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_BASELINE_BYTES) throw new Error('baseline is not a regular file or exceeds 50 MB');
    const real = fs.realpathSync(file);
    if (!real.startsWith(root + path.sep)) throw new Error('baseline resolves outside the project root');
    raw = fs.readFileSync(real, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' || (err as NodeJS.ErrnoException)?.code === 'ENOTDIR') return undefined;
    throw err;
  }
  return validateBaseline(JSON.parse(raw));
}

export class BaselineReviewError extends Error {
  override readonly name = 'BaselineReviewError';
}

export function writeBaseline(
  db: Database.Database,
  projectRoot: string,
  acknowledgedDocIds?: ReadonlySet<string>,
  observedIds?: ReadonlySet<string>,
  observedDocIds?: ReadonlySet<string>,
  acknowledgementObservedIds?: ReadonlySet<string>,
  acknowledgementObservedDocIds?: ReadonlySet<string>,
): DocrelayBaseline {
  if (acknowledgedDocIds && acknowledgedDocIds.size > 0) {
    const previous = readBaseline(projectRoot);
    if (!previous) throw new Error('Cannot merge acknowledgements without an existing baseline');
    const current = captureBaseline(db);
    const previousEffective: DocrelayBaseline = {
      ...previous,
      aliases: inferIdentityAliases(previous, new Map(current.symbols.map((row) => [row.id, row]))),
    };
    const previousDocAliases = canonicalBaselineDocIds(previousEffective);
    const previousMappingKeys = new Set(previousEffective.mappings.map((row) => mappingKey({
      ...row,
      symbol_id: resolveBaselineAlias(previousEffective, row.symbol_id),
      doc_id: previousDocAliases.get(row.doc_id) ?? row.doc_id,
    })));
    const comparison = compareWithBaseline(db, projectRoot, new Set(), acknowledgementObservedIds, acknowledgementObservedDocIds);
    const removedMappings = new Set(comparison.drift
      .filter((row) => acknowledgedDocIds.has(row.docId) && row.symbolId &&
        (row.kind === 'code_removed' || row.kind === 'doc_removed'))
      .map((row) => `${row.symbolId}\0${row.docId}`));
    const acceptedMappings = current.mappings.filter((row) => acknowledgedDocIds.has(row.doc_id) && previousMappingKeys.has(mappingKey(row)));
    const staleDocIds = new Set((db.prepare("SELECT id FROM doc_sections WHERE status = 'stale'").all() as Array<{ id: string }>).map((row) => row.id));
    const blockedSymbolIds = new Set(comparison.drift
      .filter((row) => row.kind === 'code_changed' && row.symbolId && !acknowledgedDocIds.has(row.docId) && staleDocIds.has(row.docId))
      .map((row) => row.symbolId!));
    // A shared symbol snapshot advances only after every locally stale section
    // that references it has been reviewed. Otherwise one ack could silently
    // accept an implementation change for a sibling document.
    const acceptedSymbols = new Set(acceptedMappings.map((row) => row.symbol_id).filter((id) => !blockedSymbolIds.has(id)));
    const currentSymbols = new Map(current.symbols.map((row) => [row.id, row]));
    const currentDocs = new Map(current.docs.map((row) => [row.id, row]));
    const symbols = previousEffective.symbols.map((row) => {
      const id = resolveBaselineAlias(previousEffective, row.id);
      const currentRow = { ...row, id };
      return acceptedSymbols.has(id) ? currentSymbols.get(id) ?? currentRow : currentRow;
    });
    for (const id of acceptedSymbols) {
      if (!symbols.some((row) => row.id === id) && currentSymbols.has(id)) symbols.push(currentSymbols.get(id)!);
    }
    const canonicalDocs = canonicalBaselineDocs(previousEffective);
    const docAliases = canonicalBaselineDocIds(previousEffective);
    const docs = [...canonicalDocs.values()].map((row) => acknowledgedDocIds.has(row.id) ? currentDocs.get(row.id) ?? row : row);
    for (const id of acknowledgedDocIds) {
      if (!docs.some((row) => row.id === id) && currentDocs.has(id)) docs.push(currentDocs.get(id)!);
    }
    const mappings = new Map(previousEffective.mappings.map((row) => {
      const normalized = { ...row, symbol_id: resolveBaselineAlias(previousEffective, row.symbol_id), doc_id: docAliases.get(row.doc_id) ?? row.doc_id };
      return [mappingKey(normalized), normalized];
    }));
    for (const row of acceptedMappings) mappings.set(mappingKey(row), row);
    for (const row of [...mappings.values()]) {
      if (removedMappings.has(`${row.symbol_id}\0${row.doc_id}`)) mappings.delete(mappingKey(row));
    }
    const liveDocIds = new Set(docs.map((row) => row.id));
    const liveSymbolIds = new Set(symbols.map((row) => row.id));
    for (const row of comparison.drift) {
      if (!acknowledgedDocIds.has(row.docId)) continue;
      if (row.kind === 'doc_removed') liveDocIds.delete(row.docId);
    }
    const removedSymbolIds = new Set<string>();
    for (const symbol of previous.symbols) {
      const id = resolveBaselineAlias(previousEffective, symbol.id);
      const stillMapped = [...mappings.values()].some((row) => row.symbol_id === id);
      const observedMissing = acknowledgementObservedIds ? !acknowledgementObservedIds.has(id) : !currentSymbols.has(id);
      if (!stillMapped && observedMissing) {
        liveSymbolIds.delete(id);
        removedSymbolIds.add(id);
      }
    }
    const removedDocIds = new Set([...canonicalDocs.keys()].filter((id) => !liveDocIds.has(id)));
    for (const row of [...mappings.values()]) {
      if (removedSymbolIds.has(row.symbol_id) || removedDocIds.has(row.doc_id)) mappings.delete(mappingKey(row));
    }
    const rejected = new Map<string, BaselineMapping>();
    for (const row of previousEffective.rejected ?? []) {
      const normalized = { ...row, symbol_id: resolveBaselineAlias(previousEffective, row.symbol_id), doc_id: docAliases.get(row.doc_id) ?? row.doc_id };
      rejected.set(mappingKey(normalized), normalized);
    }
    for (const row of current.rejected ?? []) rejected.set(mappingKey(row), row);
    for (const key of acceptedMappings.map(mappingKey)) rejected.delete(key);
    const liveRejected = [...rejected.values()].filter((row) => !removedDocIds.has(row.doc_id) && !removedSymbolIds.has(row.symbol_id));
    const confirmedKeys = new Set([...(previousEffective.confirmed ?? []).map((row) => ({
      ...row,
      symbol_id: resolveBaselineAlias(previousEffective, row.symbol_id),
      doc_id: docAliases.get(row.doc_id) ?? row.doc_id,
    })), ...acceptedMappings.filter((row) => current.confirmed?.some((candidate) => mappingKey(candidate) === mappingKey(row)))].map(mappingKey));
    for (const key of removedMappings) {
      for (const mapping of mappings.values()) if (`${mapping.symbol_id}\0${mapping.doc_id}` === key) confirmedKeys.delete(mappingKey(mapping));
    }
    const liveMappingKeys = new Set([...mappings.keys()]);
    const confirmed = [...confirmedKeys].filter((key) => liveMappingKeys.has(key) && !rejected.has(key)).map((key) => {
      const [symbol_id, doc_id, rel_type] = key.split('\0');
      return { symbol_id, doc_id, rel_type };
    });
    const uniqueSymbols = new Map<string, BaselineSymbol>();
    for (const row of symbols) if (!uniqueSymbols.has(row.id)) uniqueSymbols.set(row.id, row);
    const merged: DocrelayBaseline = {
      version: BASELINE_SCHEMA_VERSION,
      symbols: [...uniqueSymbols.values()].filter((row) => liveSymbolIds.has(row.id)).sort((a, b) => a.id.localeCompare(b.id)),
      docs: docs.filter((row) => liveDocIds.has(row.id)).sort((a, b) => a.id.localeCompare(b.id)),
      mappings: [...mappings.values()].sort((a, b) => mappingKey(a).localeCompare(mappingKey(b))),
      ...(confirmed.length > 0 ? { confirmed } : {}),
      ...(liveRejected.length > 0 ? { rejected: liveRejected } : {}),
      ...(current.aliases || previousEffective.aliases ? { aliases: { ...previousEffective.aliases, ...current.aliases } } : {}),
    };
    persistBaseline(db, merged, projectRoot, previous);
    return merged;
  }
  const pending = (db.prepare("SELECT COUNT(*) AS c FROM changelog WHERE sync_status = 'pending'").get() as { c: number }).c;
  const staleRows = db.prepare("SELECT id, doc_type FROM doc_sections WHERE status = 'stale'").all() as Array<{ id: string; doc_type: string }>;
  const ignoredTypes = new Set((db.prepare("SELECT value FROM metadata WHERE key = 'ignored_doc_types'").get() as { value: string } | undefined)?.value.split(',').filter(Boolean) ?? []);
  const stale = staleRows.filter((row) => (!observedDocIds || observedDocIds.has(row.id)) && !ignoredTypes.has(row.doc_type)).length;
  if (stale > 0) {
    throw new BaselineReviewError(`Cannot accept a baseline with ${stale} stale doc section(s) and ${pending} pending change(s). Run sync, review remaining sections, and ack accurate ones first.`);
  }
  const previous = readBaseline(projectRoot);
  const baseline = captureBaseline(db, observedIds, observedDocIds);
  const acceptedKeys = new Set(baseline.mappings.map(mappingKey));
  const rejected = new Map([...(previous?.rejected ?? []), ...(baseline.rejected ?? [])]
    .filter((row) => !acceptedKeys.has(mappingKey(row)))
    .map((row) => [mappingKey(row), row]));
  if (rejected.size > 0) baseline.rejected = [...rejected.values()];
  persistBaseline(db, baseline, projectRoot, previous);
  return baseline;
}

function persistBaseline(
  db: Database.Database,
  baseline: DocrelayBaseline,
  projectRoot: string,
  expected?: DocrelayBaseline,
): void {
  db.transaction(() => {
    if (expected) {
      const current = readBaseline(projectRoot);
      if (!current || JSON.stringify(current) !== JSON.stringify(expected)) {
        throw new BaselineReviewError('Documentation baseline changed concurrently; re-run the scan and review before acknowledging again.');
      }
    }
    writeBaselineFile(baseline, projectRoot);
  }).immediate();
}

function writeBaselineFile(baseline: DocrelayBaseline, projectRoot: string): void {
  validateBaseline(baseline);
  const root = path.resolve(projectRoot);
  const dir = path.join(root, '.docrelay');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'baseline.json');
  const tmp = path.join(dir, `.baseline-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(baseline, null, 2) + '\n', { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

export function publishMappingDecision(
  db: Database.Database,
  projectRoot: string,
  decision: { symbolId: string; docId: string; relType: string; status: 'confirmed' | 'rejected' },
): boolean {
  const previous = readBaseline(projectRoot);
  if (!previous) return false;
  const current = captureBaseline(db);
  const effective: DocrelayBaseline = {
    ...previous,
    aliases: inferIdentityAliases(previous, new Map(current.symbols.map((row) => [row.id, row]))),
  };
  const docAliases = canonicalBaselineDocIds(effective);
  const key = mappingKey({ symbol_id: decision.symbolId, doc_id: decision.docId, rel_type: decision.relType });
  const mappings = new Map(effective.mappings.map((row) => {
    const normalized = {
      ...row,
      symbol_id: resolveBaselineAlias(effective, row.symbol_id),
      doc_id: docAliases.get(row.doc_id) ?? row.doc_id,
    };
    return [mappingKey(normalized), normalized];
  }));
  mappings.delete(key);
  if (decision.status === 'confirmed') {
    const mapping = current.mappings.find((row) => mappingKey(row) === key);
    if (mapping) mappings.set(key, mapping);
  }
  const next: DocrelayBaseline = {
    ...previous,
    // Mapping decisions never advance code or prose snapshots. Existing
    // records keep their accepted hashes until sync/ack explicitly reviews them.
    symbols: [...previous.symbols],
    docs: [...previous.docs],
    mappings: [...mappings.values()],
  };
  const rejected = new Map((effective.rejected ?? []).map((row) => {
    const normalized = {
      ...row,
      symbol_id: resolveBaselineAlias(effective, row.symbol_id),
      doc_id: docAliases.get(row.doc_id) ?? row.doc_id,
    };
    return [mappingKey(normalized), normalized];
  }));
  rejected.delete(key);
  if (decision.status === 'rejected') rejected.set(key, { symbol_id: decision.symbolId, doc_id: decision.docId, rel_type: decision.relType });
  if (rejected.size > 0) next.rejected = [...rejected.values()];
  else delete next.rejected;
  const confirmed = new Map((effective.confirmed ?? []).map((row) => {
    const normalized = {
      ...row,
      symbol_id: resolveBaselineAlias(effective, row.symbol_id),
      doc_id: docAliases.get(row.doc_id) ?? row.doc_id,
    };
    return [mappingKey(normalized), normalized];
  }));
  confirmed.delete(key);
  if (decision.status === 'confirmed') confirmed.set(key, { symbol_id: decision.symbolId, doc_id: decision.docId, rel_type: decision.relType });
  if (confirmed.size > 0) next.confirmed = [...confirmed.values()];
  else delete next.confirmed;
  const symbol = current.symbols.find((row) => row.id === decision.symbolId);
  const doc = current.docs.find((row) => row.id === decision.docId);
  const knownSymbolIds = new Set(previous.symbols.map((row) => resolveBaselineAlias(effective, row.id)));
  const knownDocIds = new Set(canonicalBaselineDocs(effective).keys());
  if (decision.status === 'confirmed' && symbol && !knownSymbolIds.has(symbol.id)) next.symbols.push(symbol);
  if (decision.status === 'confirmed' && doc && !knownDocIds.has(doc.id)) next.docs.push(doc);
  next.symbols.sort((a, b) => a.id.localeCompare(b.id));
  next.docs.sort((a, b) => a.id.localeCompare(b.id));
  next.mappings.sort((a, b) => mappingKey(a).localeCompare(mappingKey(b)));
  persistBaseline(db, next, projectRoot, previous);
  return true;
}

export function acknowledgeRemovedDoc(
  db: Database.Database,
  projectRoot: string,
  docId: string,
  observedIds?: ReadonlySet<string>,
): boolean {
  const previous = readBaseline(projectRoot);
  if (!previous) return false;
  const current = captureBaseline(db);
  const effective: DocrelayBaseline = {
    ...previous,
    aliases: inferIdentityAliases(previous, new Map(current.symbols.map((row) => [row.id, row]))),
  };
  const resolveAlias = (id: string): string => resolveBaselineAlias(effective, id);
  const docAliases = canonicalBaselineDocIds(effective);
  const currentSymbols = new Map(current.symbols.map((row) => [row.id, row]));
  const currentDocAliases = new Map([...docAliases].map(([oldId, newId]) => [newId, oldId]));
  const canonicalDocId = docAliases.get(docId) ?? currentDocAliases.get(docId) ?? docId;
  const removedSymbolIds = new Set(previous.mappings.filter((row) => (docAliases.get(row.doc_id) ?? row.doc_id) === canonicalDocId)
    .map((row) => resolveAlias(row.symbol_id))
    .filter((id) => observedIds ? !observedIds.has(id) : !currentSymbols.has(id)));
  const removedDocIds = new Set([canonicalDocId]);
  const normalizedMappings = previous.mappings.map((row) => ({
    ...row,
    symbol_id: resolveAlias(row.symbol_id),
    doc_id: docAliases.get(row.doc_id) ?? row.doc_id,
  }));
  const remainingMappings = normalizedMappings.filter((row) => row.doc_id !== canonicalDocId && !removedSymbolIds.has(row.symbol_id));
  const referencedSymbols = new Set(remainingMappings.map((row) => row.symbol_id));
  for (const id of removedSymbolIds) if (referencedSymbols.has(id)) removedSymbolIds.delete(id);
  const next: DocrelayBaseline = {
    ...previous,
    symbols: previous.symbols.filter((row) => {
      const id = resolveAlias(row.id);
      return !removedSymbolIds.has(id);
    }),
    docs: [...canonicalBaselineDocs(effective).values()].filter((row) => !removedDocIds.has(row.id)),
    mappings: remainingMappings,
  };
  const confirmed = (previous.confirmed ?? []).map((row) => ({
    ...row,
    symbol_id: resolveAlias(row.symbol_id),
    doc_id: docAliases.get(row.doc_id) ?? row.doc_id,
  })).filter((row) => row.doc_id !== canonicalDocId && !removedSymbolIds.has(row.symbol_id));
  if (confirmed.length > 0) next.confirmed = confirmed;
  else delete next.confirmed;
  const rejected = (previous.rejected ?? []).map((row) => ({
    ...row,
    symbol_id: resolveAlias(row.symbol_id),
    doc_id: docAliases.get(row.doc_id) ?? row.doc_id,
  })).filter((row) => row.doc_id !== canonicalDocId && !removedSymbolIds.has(row.symbol_id));
  if (rejected.length > 0) next.rejected = rejected;
  else delete next.rejected;
  persistBaseline(db, next, projectRoot, previous);
  return true;
}

/** Compare a freshly scanned working tree with the last human/agent-accepted
 *  snapshot. This deliberately reads only current DB rows and the committed
 *  baseline: a deleted local database must reproduce the same verdict. */
function resolveBaselineAlias(baseline: DocrelayBaseline, id: string): string {
  let current = id;
  const seen = new Set<string>();
  while (baseline.aliases?.[current] && !seen.has(current)) {
    seen.add(current);
    current = baseline.aliases[current];
  }
  return current;
}

export function canonicalBaselineDocs(baseline: DocrelayBaseline): Map<string, BaselineDoc> {
  const result = new Map<string, BaselineDoc>();
  for (const row of baseline.docs) {
    const docKey = row.doc_type === 'inline' ? `${row.file}#${row.anchor}` : row.id;
    const aliased = resolveBaselineAlias(baseline, docKey);
    if (row.doc_type === 'inline' && aliased !== docKey) {
      const separator = aliased.lastIndexOf('#');
      const file = aliased.slice(0, separator);
      const anchor = aliased.slice(separator + 1);
      const id = docSectionId(file, anchor);
      result.set(id, { ...row, id, file, anchor });
    } else {
      result.set(row.id, row);
    }
  }
  return result;
}

export function canonicalBaselineDocIds(baseline: DocrelayBaseline): Map<string, string> {
  const docs = canonicalBaselineDocs(baseline);
  return new Map(baseline.docs.map((row) => {
    if (row.doc_type === 'inline') {
      const docKey = `${row.file}#${row.anchor}`;
      const alias = resolveBaselineAlias(baseline, docKey);
      if (alias === docKey) return [row.id, row.id];
      const separator = alias.lastIndexOf('#');
      return [row.id, docSectionId(alias.slice(0, separator), alias.slice(separator + 1))];
    }
    return [row.id, docs.get(row.id)?.id ?? row.id];
  }));
}

function fileOfLocation(location: string | undefined): string {
  if (!location) return '';
  const colon = location.lastIndexOf(':');
  return colon > 0 ? location.slice(0, colon) : location;
}

function inferIdentityAliases(baseline: DocrelayBaseline, current: Map<string, BaselineSymbol>): Record<string, string> {
  const aliases = { ...baseline.aliases };
  const emptyHash = contentHash('');
  const resolvedBaselineIds = new Set(baseline.symbols.map((row) => resolveBaselineAlias(baseline, row.id)));
  const oldRows = baseline.symbols.filter((row) => !current.has(resolveBaselineAlias(baseline, row.id)));
  const currentRows = [...current.values()].filter((row) => !resolvedBaselineIds.has(row.id));
  if (oldRows.length === 0 || currentRows.length === 0) return aliases;
  const byLocation = new Map<string, BaselineSymbol[]>();
  const bySignature = new Map<string, BaselineSymbol[]>();
  const byBody = new Map<string, BaselineSymbol[]>();
  const add = (map: Map<string, BaselineSymbol[]>, key: string, row: BaselineSymbol): void => {
    const rows = map.get(key) ?? [];
    rows.push(row);
    map.set(key, rows);
  };
  for (const row of currentRows) {
    add(byLocation, `${fileOfLocation(row.location)}\0${row.kind}`, row);
    add(bySignature, `${row.name}\0${row.kind}\0${row.signature}`, row);
    if (row.body_hash && row.body_hash !== emptyHash) add(byBody, `${row.kind}\0${row.body_hash}`, row);
  }
  const pairs: Array<{ oldId: string; newId: string; old: BaselineSymbol; current: BaselineSymbol }> = [];
  for (const old of oldRows) {
    const sameLocation = (byLocation.get(`${fileOfLocation(old.location)}\0${old.kind}`) ?? []).filter((row) =>
      row.name !== old.name && Boolean(old.body_hash) && old.body_hash !== emptyHash && row.body_hash === old.body_hash);
    const sameSignature = old.signature !== emptyHash
      ? bySignature.get(`${old.name}\0${old.kind}\0${old.signature}`) ?? []
      : [];
    const sameBody = old.body_hash && old.body_hash !== emptyHash ? byBody.get(`${old.kind}\0${old.body_hash}`) ?? [] : [];
    const candidates = sameLocation.length === 1 ? sameLocation : sameSignature.length === 1 ? sameSignature : sameBody.length === 1 ? sameBody : [];
    if (candidates.length === 1) pairs.push({ oldId: old.id, newId: candidates[0].id, old, current: candidates[0] });
  }
  const oldCounts = new Map<string, number>();
  const newCounts = new Map<string, number>();
  for (const pair of pairs) {
    oldCounts.set(pair.oldId, (oldCounts.get(pair.oldId) ?? 0) + 1);
    newCounts.set(pair.newId, (newCounts.get(pair.newId) ?? 0) + 1);
  }
  for (const pair of pairs) {
    if (oldCounts.get(pair.oldId) !== 1 || newCounts.get(pair.newId) !== 1) continue;
    aliases[pair.oldId] = pair.newId;
    if (pair.old.name && pair.current.name && fileOfLocation(pair.old.location) && fileOfLocation(pair.current.location)) {
      aliases[`${fileOfLocation(pair.old.location)}#inline:${pair.old.name}`] = `${fileOfLocation(pair.current.location)}#inline:${pair.current.name}`;
    }
  }
  return aliases;
}

export function restoreBaselineDecisions(db: Database.Database, projectRoot: string): void {
  let baseline: DocrelayBaseline | undefined;
  try {
    baseline = readBaseline(projectRoot);
  } catch {
    return;
  }
  if (!baseline) return;
  db.transaction(() => {
    for (const row of baseline.confirmed ?? []) {
      db.prepare("UPDATE mappings SET review_status = 'confirmed' WHERE symbol_id = ? AND doc_id = ? AND rel_type = ? AND review_status != 'rejected'")
        .run(row.symbol_id, row.doc_id, row.rel_type);
    }
    const restore = db.prepare("UPDATE mappings SET review_status = ? WHERE symbol_id = ? AND doc_id = ? AND rel_type = ? AND review_status = 'auto'");
    for (const row of baseline.rejected ?? []) restore.run('rejected', row.symbol_id, row.doc_id, row.rel_type);
    for (const row of baseline.confirmed ?? []) restore.run('confirmed', row.symbol_id, row.doc_id, row.rel_type);
  })();
}

export interface CompleteObservation {
  symbolIds?: Set<string>;
  docIds?: Set<string>;
}

function readIdSet(db: Database.Database, key: string): Set<string> | undefined {
  const row = db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return undefined;
  try {
    const value = JSON.parse(row.value) as unknown;
    return Array.isArray(value) && value.every((id) => typeof id === 'string') ? new Set(value) : undefined;
  } catch {
    return undefined;
  }
}

export function readCompleteObservation(db: Database.Database): CompleteObservation {
  const symbolIds = readIdSet(db, 'last_complete_symbol_ids');
  const inlineIds = readIdSet(db, 'last_complete_inline_doc_ids');
  const standaloneIds = readIdSet(db, 'last_complete_standalone_doc_ids');
  return {
    symbolIds,
    docIds: inlineIds && standaloneIds ? new Set([...inlineIds, ...standaloneIds]) : undefined,
  };
}

export function compareWithBaseline(
  db: Database.Database,
  projectRoot: string,
  ignoredMappings: ReadonlySet<string> = new Set(),
  observedIds?: ReadonlySet<string>,
  observedDocIds?: ReadonlySet<string>,
): BaselineComparison {
  assertDbOpen(db);
  let baseline: DocrelayBaseline | undefined;
  try {
    baseline = readBaseline(projectRoot);
  } catch (err) {
    return {
      status: 'invalid', drift: [], path: BASELINE_RELATIVE_PATH,
      error: `Cannot read ${BASELINE_RELATIVE_PATH}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!baseline) return { status: 'missing', drift: [], path: BASELINE_RELATIVE_PATH };

  const allCurrentSymbols = db.prepare('SELECT id, name, kind, location, raw_signature, signature, body_hash FROM symbols').all() as BaselineSymbol[];
  const currentSymbols = new Map(allCurrentSymbols
    .filter((row) => !observedIds || observedIds.has(row.id))
    .map((row) => [row.id, row]));
  const ignoredTypes = new Set((db.prepare('SELECT value FROM metadata WHERE key = ?').get('ignored_doc_types') as { value: string } | undefined)?.value?.split(',').filter(Boolean) ?? []);
  const effectiveBaseline: DocrelayBaseline = { ...baseline, aliases: inferIdentityAliases(baseline, currentSymbols) };
  const resolveAlias = (id: string): string => resolveBaselineAlias(effectiveBaseline, id);
  const oldSymbols = new Map(effectiveBaseline.symbols.map((row) => [resolveAlias(row.id), row]));
  const oldDocs = canonicalBaselineDocs(effectiveBaseline);
  const currentDocs = new Map((db.prepare('SELECT id, file, anchor, content_hash, doc_type FROM doc_sections').all() as BaselineDoc[])
    .filter((row) => (!observedDocIds || observedDocIds.has(row.id)) && !ignoredTypes.has(row.doc_type))
    .map((row) => [row.id, row]));
  const docAliases = canonicalBaselineDocIds(effectiveBaseline);
  const canonicalizeMapping = (row: BaselineMapping): BaselineMapping => ({
    ...row,
    symbol_id: resolveAlias(row.symbol_id),
    doc_id: docAliases.get(row.doc_id) ?? row.doc_id,
  });
  const restoreDecision = db.prepare("UPDATE mappings SET review_status = ? WHERE symbol_id = ? AND doc_id = ? AND rel_type = ? AND review_status = 'auto'");
  db.transaction(() => {
    for (const row of effectiveBaseline.rejected ?? []) {
      const normalized = canonicalizeMapping(row);
      if (currentSymbols.has(normalized.symbol_id) && currentDocs.has(normalized.doc_id)) {
        restoreDecision.run('rejected', normalized.symbol_id, normalized.doc_id, normalized.rel_type);
      }
    }
    for (const row of effectiveBaseline.confirmed ?? []) {
      const normalized = canonicalizeMapping(row);
      if (currentSymbols.has(normalized.symbol_id) && currentDocs.has(normalized.doc_id)) {
        restoreDecision.run('confirmed', normalized.symbol_id, normalized.doc_id, normalized.rel_type);
      }
    }
  })();
  const currentMappings = new Set((db.prepare(
    `SELECT symbol_id, doc_id, rel_type FROM mappings
     WHERE review_status != 'rejected'
       AND (review_status = 'confirmed' OR confidence >= 0.7)`,
  ).all() as BaselineMapping[])
    .filter((row) => currentSymbols.has(row.symbol_id) && currentDocs.has(row.doc_id))
    .map(mappingKey));
  const baselineMappings = new Set(effectiveBaseline.mappings.map((row) => mappingKey(canonicalizeMapping(row))));
  const allMappings = new Set([...currentMappings, ...baselineMappings]);
  const ignored = new Set(ignoredMappings);
  for (const row of effectiveBaseline.rejected ?? []) {
    ignored.add(mappingKey({
      ...row,
      symbol_id: resolveAlias(row.symbol_id),
      doc_id: docAliases.get(row.doc_id) ?? row.doc_id,
    }));
  }
  const drift: BaselineDrift[] = [];
  const seen = new Set<string>();

  const add = (doc: BaselineDoc | undefined, docId: string, kind: BaselineDriftKind, detail: string, symbolId?: string): void => {
    const key = `${docId}\0${kind}\0${symbolId ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    drift.push({ docId, file: doc?.file ?? '', anchor: doc?.anchor ?? '', kind, detail, ...(symbolId ? { symbolId } : {}) });
  };

  for (const key of allMappings) {
    const [symbolId, docId] = key.split('\0');
    if (ignored.has(key)) continue;
    const oldSymbol = oldSymbols.get(symbolId);
    const currentSymbol = currentSymbols.get(symbolId);
    const oldDoc = oldDocs.get(docId);
    const currentDoc = currentDocs.get(docId);
    const doc = currentDoc ?? oldDoc;
    if (!doc) continue;
    if (ignoredTypes.has(doc.doc_type)) continue;
    if (!currentDoc) {
      add(doc, docId, 'doc_removed', 'A reviewed documentation section no longer exists.', symbolId);
      continue;
    }
    if (!oldDoc) {
      add(doc, docId, 'doc_unreviewed', 'This documentation section is absent from the accepted baseline.', symbolId);
    } else if (oldDoc.content_hash !== currentDoc.content_hash) {
      add(doc, docId, 'doc_changed', 'Documentation content changed after the last accepted review.', symbolId);
    }
    if (!currentSymbol) {
      if (baselineMappings.has(key)) add(doc, docId, 'code_removed', 'A reviewed code symbol linked to this section no longer exists.', symbolId);
      continue;
    }
    if (!oldSymbol) {
      add(doc, docId, 'code_unreviewed', 'A linked code symbol is absent from the accepted baseline.', symbolId);
    } else if (oldSymbol.signature !== currentSymbol.signature ||
               (oldSymbol.body_hash !== undefined && oldSymbol.body_hash !== currentSymbol.body_hash)) {
      add(doc, docId, 'code_changed', 'A linked code signature changed after the last accepted review.', symbolId);
    }
    if (!baselineMappings.has(key) && currentMappings.has(key)) {
      add(doc, docId, 'mapping_unreviewed', 'A code-to-doc relationship requires review before it can establish freshness.', symbolId);
    }
  }

  drift.sort((a, b) => a.file.localeCompare(b.file) || a.docId.localeCompare(b.docId) || a.kind.localeCompare(b.kind));
  return { status: drift.length > 0 ? 'drift' : 'clean', drift, path: BASELINE_RELATIVE_PATH };
}

function mappingKey(row: BaselineMapping): string {
  return `${row.symbol_id}\0${row.doc_id}\0${row.rel_type}`;
}
