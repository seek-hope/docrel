import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getDb, closeAllDbs } from '../../src/db/connection.js';
import { docSectionId } from '../../src/utils/hash.js';
import { runMigrations } from '../../src/db/schema.js';
import { upsertSymbol } from '../../src/db/symbols.js';
import { upsertDocSection } from '../../src/db/docs.js';
import { createMapping } from '../../src/db/mappings.js';
import { writeBaseline, compareWithBaseline, readBaseline, canonicalBaselineDocs, captureBaseline, publishMappingDecision, acknowledgeRemovedDoc, readCompleteObservation, restoreBaselineDecisions, BASELINE_RELATIVE_PATH } from '../../src/sync/baseline.js';
import { docrelayConfirm, docrelayReject } from '../../src/tools/link.js';
import { docrelayCheck } from '../../src/tools/check.js';

const symbol = { id: 'symbol-1', name: 'login', kind: 'function' as const, signature: 'sig-1' };
const doc = { id: 'doc-1', file: 'docs/api.md', anchor: 'login', doc_type: 'standalone' as const, content_hash: 'doc-1' };

describe('accepted baseline verification', () => {
  let root: string;
  let db: ReturnType<typeof getDb>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-baseline-'));
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    db = getDb(root);
    runMigrations(db);
    upsertSymbol(db, symbol);
    upsertDocSection(db, doc);
    createMapping(db, { symbol_id: symbol.id, doc_id: doc.id, rel_type: 'describes', confidence: 1 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeAllDbs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reports a missing baseline instead of declaring an empty database healthy', () => {
    expect(compareWithBaseline(db, root)).toMatchObject({ status: 'missing', drift: [] });
  });

  it('captures only cascade-eligible mappings and writes a deterministic snapshot', () => {
    upsertSymbol(db, { ...symbol, id: 'weak-symbol', name: 'weak' });
    upsertDocSection(db, { ...doc, id: 'weak-doc', anchor: 'weak' });
    createMapping(db, { symbol_id: 'weak-symbol', doc_id: 'weak-doc', rel_type: 'describes', confidence: 0.6 });
    const accepted = writeBaseline(db, root);
    expect(accepted.symbols).toHaveLength(2);
    expect(accepted.mappings).toEqual([{ symbol_id: symbol.id, doc_id: doc.id, rel_type: 'describes' }]);
    expect(fs.readFileSync(path.join(root, BASELINE_RELATIVE_PATH), 'utf-8')).toMatch(/^\{\n/);
    expect(compareWithBaseline(db, root).status).toBe('clean');
  });

  it('refuses to accept unresolved stale or pending state', () => {
    db.prepare("UPDATE doc_sections SET status = 'stale' WHERE id = ?").run(doc.id);
    expect(() => writeBaseline(db, root)).toThrow(/Cannot accept a baseline/);
    expect(fs.existsSync(path.join(root, BASELINE_RELATIVE_PATH))).toBe(false);
  });

  it('detects a signature change from an empty local history', () => {
    writeBaseline(db, root);
    closeAllDbs();
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    db = getDb(root);
    runMigrations(db);
    upsertSymbol(db, { ...symbol, signature: 'sig-2' });
    upsertDocSection(db, doc);
    createMapping(db, { symbol_id: symbol.id, doc_id: doc.id, rel_type: 'describes', confidence: 1 });
    const result = compareWithBaseline(db, root);
    expect(result.status).toBe('drift');
    expect(result.drift.map((row) => row.kind)).toContain('code_changed');
  });

  it('detects doc edits, removed symbols, and removed sections', () => {
    writeBaseline(db, root);
    upsertDocSection(db, { ...doc, content_hash: 'edited' });
    expect(compareWithBaseline(db, root).drift.map((row) => row.kind)).toContain('doc_changed');
    db.prepare('DELETE FROM symbols WHERE id = ?').run(symbol.id);
    expect(compareWithBaseline(db, root).drift.map((row) => row.kind)).toContain('code_removed');
    db.prepare('DELETE FROM doc_sections WHERE id = ?').run(doc.id);
    expect(compareWithBaseline(db, root).drift.map((row) => row.kind)).toContain('doc_removed');
  });

  it('reports unreviewed sections and mappings without blocking unrelated weak links', () => {
    writeBaseline(db, root);
    upsertSymbol(db, { ...symbol, id: 'new-symbol', name: 'newFunction' });
    upsertDocSection(db, { ...doc, id: 'new-doc', anchor: 'newFunction' });
    createMapping(db, { symbol_id: 'new-symbol', doc_id: 'new-doc', rel_type: 'describes', confidence: 0.6 });
    expect(compareWithBaseline(db, root).status).toBe('clean');
    createMapping(db, { symbol_id: 'new-symbol', doc_id: doc.id, rel_type: 'describes', confidence: 0.9 });
    const result = compareWithBaseline(db, root);
    expect(result.drift.map((row) => row.kind).sort()).toEqual(['code_unreviewed', 'mapping_unreviewed']);
  });

  it('excludes ignored doc types from the local check and acceptance queue', () => {
    const docId = docSectionId('docs/adr/001.md', 'login');
    upsertDocSection(db, { id: docId, file: 'docs/adr/001.md', anchor: 'login', doc_type: 'architecture', status: 'stale' });
    db.prepare("INSERT INTO metadata (key, value) VALUES ('ignored_doc_types', 'architecture')").run();
    expect(docrelayCheck(db).passed).toBe(true);
    expect(() => writeBaseline(db, root)).not.toThrow();
  });

  it('does not emit unlocatable drift for historical mappings without a document record', () => {
    writeBaseline(db, root);
    const baseline = readBaseline(root)!;
    baseline.mappings.push({ symbol_id: 'historical-symbol', doc_id: 'historical-doc', rel_type: 'describes' });
    fs.writeFileSync(path.join(root, BASELINE_RELATIVE_PATH), JSON.stringify(baseline));
    expect(compareWithBaseline(db, root).drift.every((row) => row.file !== '')).toBe(true);
  });

  it('restores confirmed status over automatic rows and leaves rejected decisions authoritative', () => {
    writeBaseline(db, root);
    docrelayConfirm(db, symbol.id, doc.id, 'describes', 'cli', root);
    db.prepare("UPDATE mappings SET review_status = 'auto'").run();
    restoreBaselineDecisions(db, root);
    expect(db.prepare('SELECT review_status FROM mappings').get()).toEqual({ review_status: 'confirmed' });
    db.prepare("UPDATE mappings SET review_status = 'rejected'").run();
    restoreBaselineDecisions(db, root);
    expect(db.prepare('SELECT review_status FROM mappings').get()).toEqual({ review_status: 'rejected' });
  });

  it('rejects malformed, unsupported, and oversized baselines', () => {
    const file = path.join(root, BASELINE_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{bad');
    expect(compareWithBaseline(db, root).status).toBe('invalid');
    fs.writeFileSync(file, JSON.stringify({ version: 999, symbols: [], docs: [], mappings: [] }));
    expect(compareWithBaseline(db, root).status).toBe('invalid');
    fs.writeFileSync(file, JSON.stringify({ version: 1, symbols: [{ id: 's', signature: 'x' }, { id: 's', signature: 'y' }], docs: [], mappings: [] }));
    expect(compareWithBaseline(db, root).status).toBe('invalid');
    expect(readBaseline).toBeTypeOf('function');
    fs.writeFileSync(file, JSON.stringify({ version: 1, symbols: [], docs: [], mappings: [{ symbol_id: 's', doc_id: 'd', rel_type: 'describes' }], rejected: [{ symbol_id: 's', doc_id: 'd', rel_type: 'describes' }] }));
    expect(compareWithBaseline(db, root).status).toBe('invalid');
  });

  it('canonicalizes inline doc aliases before merging acknowledgements', () => {
    const oldId = 'old-inline';
    const newId = docSectionId('src/a.ts', 'inline:authenticate');
    const baseline = {
      version: 1, symbols: [{ id: 's-new', signature: 'sig' }],
      docs: [{ id: oldId, file: 'src/a.ts', anchor: 'inline:login', content_hash: 'old', doc_type: 'inline' }],
      mappings: [{ symbol_id: 's-new', doc_id: oldId, rel_type: 'describes' }],
      aliases: { 'src/a.ts#inline:login': 'src/a.ts#inline:authenticate' },
    };
    fs.mkdirSync(path.join(root, '.docrelay'), { recursive: true });
    fs.writeFileSync(path.join(root, BASELINE_RELATIVE_PATH), JSON.stringify(baseline));
    upsertDocSection(db, { id: newId, file: 'src/a.ts', anchor: 'inline:authenticate', doc_type: 'inline', content_hash: 'new' });
    expect(canonicalBaselineDocs(baseline).has(newId)).toBe(true);
    writeBaseline(db, root, new Set([newId]));
    const accepted = readBaseline(root)!;
    expect(accepted.docs.some((row) => row.id === oldId)).toBe(false);
    expect(accepted.docs.some((row) => row.id === newId)).toBe(true);
  });

  it('requires mapping confirmation rather than accepting a new link through ack', () => {
    writeBaseline(db, root);
    upsertSymbol(db, { ...symbol, id: 'new-symbol', name: 'newFunction' });
    createMapping(db, { symbol_id: 'new-symbol', doc_id: doc.id, rel_type: 'describes', confidence: 0.9 });
    expect(compareWithBaseline(db, root).status).toBe('drift');
    writeBaseline(db, root, new Set([doc.id]));
    expect(compareWithBaseline(db, root).drift.map((row) => row.kind)).toContain('mapping_unreviewed');
    docrelayConfirm(db, 'new-symbol', doc.id, 'describes', 'cli', root);
    expect(compareWithBaseline(db, root).status).toBe('clean');
  });

  it('rejects malformed and overlapping durable rejection records', () => {
    const file = path.join(root, BASELINE_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rejected = { symbol_id: 's', doc_id: 'd', rel_type: 'describes' };
    for (const value of [
      { version: 1, symbols: [], docs: [], mappings: [], rejected: [rejected, rejected] },
      { version: 1, symbols: [], docs: [], mappings: [rejected], rejected: [rejected] },
      { version: 1, symbols: [], docs: [], mappings: [], rejected: [{ symbol_id: 1 }] },
    ]) {
      fs.writeFileSync(file, JSON.stringify(value));
      expect(compareWithBaseline(db, root).status).toBe('invalid');
    }
  });

  it('does not advance code or doc snapshots when confirming an existing mapping', () => {
    writeBaseline(db, root);
    db.prepare('UPDATE symbols SET signature = ? WHERE id = ?').run('new-signature', symbol.id);
    upsertDocSection(db, { ...doc, content_hash: 'tampered-doc' });
    docrelayConfirm(db, symbol.id, doc.id, 'describes', 'cli', root);
    const accepted = readBaseline(root)!;
    expect(accepted.symbols[0].signature).toBe('sig-1');
    expect(accepted.docs[0].content_hash).toBe('doc-1');
    const drift = compareWithBaseline(db, root);
    expect(drift.drift.map((row) => row.kind).sort()).toEqual(['code_changed', 'doc_changed']);
  });

  it('does not accept a shared implementation change for sibling docs after one ack', () => {
    const inlineDoc = { ...doc, id: 'inline-doc', file: 'src/a.ts', anchor: 'inline:login', doc_type: 'inline' as const };
    upsertDocSection(db, inlineDoc);
    createMapping(db, { symbol_id: symbol.id, doc_id: inlineDoc.id, rel_type: 'describes', confidence: 1 });
    writeBaseline(db, root);
    db.prepare('UPDATE symbols SET signature = ?, body_hash = ? WHERE id = ?').run('new-signature', 'new-body', symbol.id);
    db.prepare("UPDATE doc_sections SET status = 'stale'").run();
    writeBaseline(db, root, new Set([doc.id]));
    db.prepare("UPDATE doc_sections SET status = 'in_sync' WHERE id = ?").run(doc.id);
    let accepted = readBaseline(root)!;
    expect(accepted.symbols[0].signature).toBe('sig-1');
    expect(accepted.mappings.some((row) => row.doc_id === inlineDoc.id)).toBe(true);
    expect(compareWithBaseline(db, root).drift.some((row) => row.docId === inlineDoc.id && row.kind === 'code_changed')).toBe(true);
    db.prepare("UPDATE doc_sections SET status = 'in_sync' WHERE id = ?").run(inlineDoc.id);
    writeBaseline(db, root, new Set([inlineDoc.id]));
    accepted = readBaseline(root)!;
    expect(accepted.symbols[0].signature).toBe('new-signature');
    expect(compareWithBaseline(db, root).status).toBe('clean');
  });

  it('allows a documentation-only acknowledgement without sharing stale code drift', () => {
    const secondDoc = { ...doc, id: 'second-doc', anchor: 'other' };
    upsertDocSection(db, secondDoc);
    createMapping(db, { symbol_id: symbol.id, doc_id: secondDoc.id, rel_type: 'describes', confidence: 1 });
    writeBaseline(db, root);
    db.prepare('UPDATE symbols SET signature = ? WHERE id = ?').run('new-signature', symbol.id);
    upsertDocSection(db, { ...doc, content_hash: 'reviewed-prose' });
    db.prepare("UPDATE doc_sections SET status = 'stale'").run();
    writeBaseline(db, root, new Set([doc.id]));
    const accepted = readBaseline(root)!;
    expect(accepted.docs.find((row) => row.id === doc.id)?.content_hash).toBe('reviewed-prose');
    expect(accepted.symbols[0].signature).toBe('sig-1');
    expect(compareWithBaseline(db, root).status).toBe('drift');
  });

  it('rolls back a mapping decision when baseline publication fails', () => {
    writeBaseline(db, root);
    fs.writeFileSync(path.join(root, BASELINE_RELATIVE_PATH), '{broken');
    expect(() => docrelayConfirm(db, symbol.id, doc.id, 'describes', 'cli', root)).toThrow();
    expect(db.prepare('SELECT review_status FROM mappings WHERE symbol_id = ? AND doc_id = ?').get(symbol.id, doc.id)).toEqual({ review_status: 'auto' });
  });

  it('preserves a rejection for a newly discovered symbol through unrelated ack merges', () => {
    writeBaseline(db, root);
    upsertSymbol(db, { ...symbol, id: 'new-symbol', name: 'rejected', signature: 'new-signature' });
    createMapping(db, { symbol_id: 'new-symbol', doc_id: doc.id, rel_type: 'describes', confidence: 1 });
    docrelayReject(db, 'new-symbol', doc.id, 'describes', 'cli', root);
    expect(readBaseline(root)?.rejected?.some((row) => row.symbol_id === 'new-symbol')).toBe(true);
    writeBaseline(db, root, new Set([doc.id]));
    expect(readBaseline(root)?.rejected?.some((row) => row.symbol_id === 'new-symbol')).toBe(true);
  });

  it('publishes a rejection without hiding another accepted mapping', () => {
    writeBaseline(db, root);
    docrelayReject(db, symbol.id, doc.id, 'describes', 'cli', root);
    expect(compareWithBaseline(db, root).status).toBe('clean');
    expect(readBaseline(root)?.mappings).toHaveLength(0);
    expect(readBaseline(root)?.rejected).toEqual([{ symbol_id: symbol.id, doc_id: doc.id, rel_type: 'describes' }]);
    db.prepare("UPDATE mappings SET review_status = 'auto', confidence = 1 WHERE symbol_id = ? AND doc_id = ?").run(symbol.id, doc.id);
    expect(compareWithBaseline(db, root).status).toBe('clean');
    expect(acknowledgeRemovedDoc(db, root, doc.id, new Set())).toBe(true);
    expect(readBaseline(root)?.rejected).toBeUndefined();
  });

  it('accepts removal of an observed doc and its baseline mapping', () => {
    writeBaseline(db, root);
    db.prepare('DELETE FROM mappings').run();
    db.prepare('DELETE FROM doc_sections').run();
    writeBaseline(db, root, new Set([doc.id]), undefined, undefined, new Set([symbol.id]), new Set());
    const accepted = readBaseline(root)!;
    expect(accepted.docs).toHaveLength(0);
    expect(accepted.mappings).toHaveLength(0);
    expect(compareWithBaseline(db, root, new Set(), new Set([symbol.id]), new Set()).status).toBe('clean');
  });

  it('captures rejected relationships and symbol/doc identity aliases', () => {
    db.prepare("UPDATE mappings SET review_status = 'rejected'").run();
    db.prepare('INSERT INTO symbol_aliases (old_id, symbol_id) VALUES (?, ?)').run('old-symbol', symbol.id);
    db.prepare('INSERT INTO doc_aliases (old_id, doc_id) VALUES (?, ?)').run('src/a.ts#inline:old', 'src/a.ts#inline:new');
    const snapshot = captureBaseline(db);
    expect(snapshot.rejected).toEqual([{ symbol_id: symbol.id, doc_id: doc.id, rel_type: 'describes' }]);
    expect(snapshot.aliases).toEqual({ 'old-symbol': symbol.id, 'src/a.ts#inline:old': 'src/a.ts#inline:new' });
  });

  it('filters captured snapshots to the complete observed working tree', () => {
    const snapshot = captureBaseline(db, new Set(), new Set());
    expect(snapshot.symbols).toEqual([]);
    expect(snapshot.docs).toEqual([]);
    expect(snapshot.mappings).toEqual([]);
  });

  it('validates alias shape, self references, and cycles', () => {
    const file = path.join(root, BASELINE_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const aliases of [{ a: 'a' }, { a: 'b', b: 'a' }, { a: 1 }, []]) {
      fs.writeFileSync(file, JSON.stringify({ version: 1, symbols: [], docs: [], mappings: [], aliases }));
      expect(compareWithBaseline(db, root).status).toBe('invalid');
    }
  });

  it('treats mapping decisions without a baseline as local-only and handles missing removals', () => {
    expect(publishMappingDecision(db, root, { symbolId: symbol.id, docId: doc.id, relType: 'describes', status: 'confirmed' })).toBe(false);
    expect(acknowledgeRemovedDoc(db, root, doc.id)).toBe(false);
  });

  it('rejects stale concurrent mapping publication instead of overwriting a newer review', () => {
    writeBaseline(db, root);
    const original = fs.readFileSync(path.join(root, BASELINE_RELATIVE_PATH), 'utf-8');
    const proxy = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'transaction') {
          return (fn: () => void) => ({
            immediate: () => {
              fs.writeFileSync(path.join(root, BASELINE_RELATIVE_PATH), original.replace('"signature": "sig-1"', '"signature": "other"'));
              return fn();
            },
          });
        }
        return Reflect.get(target, property, receiver);
      },
    });
    expect(() => publishMappingDecision(proxy, root, { symbolId: symbol.id, docId: doc.id, relType: 'describes', status: 'rejected' }))
      .toThrow(/changed concurrently/);
  });

  it('reads complete observations defensively and unions inline and standalone docs', () => {
    expect(readCompleteObservation(db)).toEqual({ symbolIds: undefined, docIds: undefined });
    const set = (key: string, value: string) => db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    set('last_complete_symbol_ids', '{bad');
    set('last_complete_inline_doc_ids', JSON.stringify(['inline', 1]));
    set('last_complete_standalone_doc_ids', JSON.stringify(['standalone']));
    expect(readCompleteObservation(db)).toEqual({ symbolIds: undefined, docIds: undefined });
    set('last_complete_symbol_ids', JSON.stringify(['symbol']));
    set('last_complete_inline_doc_ids', JSON.stringify(['inline']));
    const observation = readCompleteObservation(db);
    expect(observation.symbolIds).toEqual(new Set(['symbol']));
    expect(observation.docIds).toEqual(new Set(['inline', 'standalone']));
  });

  it('rejects malformed confirmed arrays and relationships outside accepted mappings', () => {
    const file = path.join(root, BASELINE_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const accepted = { symbol_id: symbol.id, doc_id: doc.id, rel_type: 'describes' };
    for (const confirmed of [
      [{ symbol_id: 1 }],
      [accepted, accepted],
      [{ ...accepted, rel_type: 'references' }],
    ]) {
      fs.writeFileSync(file, JSON.stringify({ version: 1, symbols: [], docs: [], mappings: [accepted], confirmed }));
      expect(compareWithBaseline(db, root).status).toBe('invalid');
    }
    fs.writeFileSync(file, JSON.stringify({ version: 1, symbols: [], docs: [], mappings: [], confirmed: [accepted], rejected: [accepted] }));
    expect(compareWithBaseline(db, root).status).toBe('invalid');
  });

  it('rejects malformed baseline structure and oversized or non-regular files', () => {
    const file = path.join(root, BASELINE_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const value of [null, [], { version: '1' }, { version: 1, symbols: [], docs: [] }, { version: 1, symbols: [{ id: 's' }], docs: [], mappings: [] }]) {
      fs.writeFileSync(file, JSON.stringify(value));
      expect(compareWithBaseline(db, root).status).toBe('invalid');
    }
    fs.writeFileSync(file, JSON.stringify({ version: 1, symbols: [], docs: [], mappings: [], confirmed: { nope: true } }));
    expect(compareWithBaseline(db, root).status).toBe('invalid');
    fs.writeFileSync(file, JSON.stringify({ version: 1, symbols: [], docs: [], mappings: [], rejected: { nope: true } }));
    expect(compareWithBaseline(db, root).status).toBe('invalid');
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(() => readBaseline(root)).toThrow('not a regular file');
  });

  it('preserves durable rejected relationships across a fresh full acceptance', () => {
    writeBaseline(db, root);
    docrelayReject(db, symbol.id, doc.id, 'describes', 'cli', root);
    db.prepare("UPDATE mappings SET review_status = 'rejected'").run();
    const accepted = writeBaseline(db, root);
    expect(accepted.rejected).toEqual([{ symbol_id: symbol.id, doc_id: doc.id, rel_type: 'describes' }]);
  });

  it('does not treat empty body or signature hashes as rename evidence', () => {
    const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    db.prepare('UPDATE symbols SET signature = ?, body_hash = ?, raw_signature = ? WHERE id = ?').run(empty, empty, '', symbol.id);
    writeBaseline(db, root);
    upsertSymbol(db, { ...symbol, id: 'empty-renamed', name: 'emptyRenamed', signature: empty, body_hash: empty, raw_signature: '' });
    db.prepare('UPDATE mappings SET symbol_id = ? WHERE symbol_id = ?').run('empty-renamed', symbol.id);
    db.prepare('DELETE FROM symbols WHERE id = ?').run(symbol.id);
    const result = compareWithBaseline(db, root);
    expect(result.drift.map((row) => row.kind)).toContain('code_removed');
    expect(result.drift.map((row) => row.kind)).toContain('code_unreviewed');
  });

  it('infers unique move and same-body rename evidence for a fresh checkout', () => {
    db.prepare('UPDATE symbols SET location = ?, raw_signature = ?, body_hash = ? WHERE id = ?')
      .run('src/a.ts:1', 'export function login(user: string): boolean {', 'body-1', symbol.id);
    writeBaseline(db, root);
    upsertSymbol(db, { ...symbol, id: 'moved-symbol', location: 'src/b.ts:1', raw_signature: 'export function login(user: string): boolean {', body_hash: 'body-1' });
    db.prepare('UPDATE mappings SET symbol_id = ? WHERE symbol_id = ?').run('moved-symbol', symbol.id);
    db.prepare('DELETE FROM symbols WHERE id = ?').run(symbol.id);
    expect(compareWithBaseline(db, root).status).toBe('clean');
    upsertSymbol(db, { ...symbol, id: 'renamed-symbol', name: 'authenticate', location: 'src/b.ts:1', signature: 'sig-2', raw_signature: 'export function authenticate(user: string): boolean {', body_hash: 'body-1' });
    db.prepare('UPDATE mappings SET symbol_id = ? WHERE symbol_id = ?').run('renamed-symbol', 'moved-symbol');
    db.prepare('DELETE FROM symbols WHERE id = ?').run('moved-symbol');
    const renamed = compareWithBaseline(db, root);
    expect(renamed.drift.map((row) => row.kind)).toContain('code_changed');
    expect(renamed.drift.map((row) => row.kind)).not.toContain('code_removed');
  });

  it('leaves ambiguous identity candidates as explicit removal/addition review', () => {
    db.prepare('UPDATE symbols SET location = ?, body_hash = ? WHERE id = ?').run('src/a.ts:1', 'same-body', symbol.id);
    writeBaseline(db, root);
    db.prepare('DELETE FROM symbols WHERE id = ?').run(symbol.id);
    for (const id of ['candidate-1', 'candidate-2']) {
      upsertSymbol(db, { ...symbol, id, name: id, signature: id, location: `src/${id}.ts:1`, body_hash: 'same-body' });
      createMapping(db, { symbol_id: id, doc_id: doc.id, rel_type: 'describes', confidence: 1 });
    }
    const result = compareWithBaseline(db, root);
    expect(result.status).toBe('drift');
    expect(result.drift.map((row) => row.kind)).toContain('code_removed');
  });

  it('normalizes older rejected identities when publishing a new decision', () => {
    writeBaseline(db, root);
    const accepted = readBaseline(root)!;
    accepted.docs.push({ id: 'old-doc', file: 'src/a.ts', anchor: 'inline:old', content_hash: 'old', doc_type: 'inline' });
    accepted.rejected = [{ symbol_id: 'old-symbol', doc_id: 'old-doc', rel_type: 'references' }];
    accepted.aliases = { 'old-symbol': symbol.id, 'src/a.ts#inline:old': 'src/a.ts#inline:new' };
    fs.writeFileSync(path.join(root, BASELINE_RELATIVE_PATH), JSON.stringify(accepted));
    publishMappingDecision(db, root, { symbolId: symbol.id, docId: doc.id, relType: 'describes', status: 'rejected' });
    expect(readBaseline(root)?.rejected).toEqual(expect.arrayContaining([
      { symbol_id: symbol.id, doc_id: docSectionId('src/a.ts', 'inline:new'), rel_type: 'references' },
      { symbol_id: symbol.id, doc_id: doc.id, rel_type: 'describes' },
    ]));
  });

  it('publishes a confirmed mapping and its new symbol without a full baseline reset', () => {
    writeBaseline(db, root);
    upsertSymbol(db, { ...symbol, id: 'new-symbol', name: 'newFunction', body_hash: 'new-body' });
    createMapping(db, { symbol_id: 'new-symbol', doc_id: doc.id, rel_type: 'describes', confidence: 0.6 });
    docrelayConfirm(db, 'new-symbol', doc.id, 'describes', 'cli', root);
    const accepted = readBaseline(root)!;
    expect(accepted.symbols.some((row) => row.id === 'new-symbol')).toBe(true);
    expect(accepted.mappings.some((row) => row.symbol_id === 'new-symbol')).toBe(true);
    expect(compareWithBaseline(db, root).status).toBe('clean');
  });

  it('resolves identity aliases before accepting a removed section', () => {
    db.prepare('DELETE FROM mappings').run();
    db.prepare('DELETE FROM doc_sections').run();
    db.prepare('DELETE FROM symbols').run();
    upsertSymbol(db, { ...symbol, id: 'new-symbol', name: 'authenticate' });
    upsertDocSection(db, { ...doc, id: 'keep', file: 'docs/keep.md', anchor: 'authenticate' });
    createMapping(db, { symbol_id: 'new-symbol', doc_id: 'keep', rel_type: 'describes', confidence: 1 });
    const baseline = {
      version: 1,
      symbols: [{ id: 'old-symbol', signature: 'sig-old' }],
      docs: [
        { id: 'keep', file: 'docs/keep.md', anchor: 'authenticate', content_hash: 'keep', doc_type: 'standalone' },
        { id: 'remove', file: 'docs/remove.md', anchor: 'login', content_hash: 'remove', doc_type: 'standalone' },
      ],
      mappings: [
        { symbol_id: 'old-symbol', doc_id: 'keep', rel_type: 'describes' },
        { symbol_id: 'old-symbol', doc_id: 'remove', rel_type: 'describes' },
      ],
      rejected: [{ symbol_id: 'old-symbol', doc_id: 'other', rel_type: 'describes' }],
      aliases: { 'old-symbol': 'new-symbol' },
    };
    fs.mkdirSync(path.join(root, '.docrelay'), { recursive: true });
    fs.writeFileSync(path.join(root, BASELINE_RELATIVE_PATH), JSON.stringify(baseline));
    expect(acknowledgeRemovedDoc(db, root, 'remove', new Set(['new-symbol']))).toBe(true);
    const accepted = readBaseline(root)!;
    expect(accepted.symbols.map((row) => row.id)).toEqual(['old-symbol']);
    expect(accepted.mappings).toEqual([{ symbol_id: 'new-symbol', doc_id: 'keep', rel_type: 'describes' }]);
    expect(accepted.docs.map((row) => row.id)).toEqual(['keep']);
    expect(accepted.rejected).toEqual([{ symbol_id: 'new-symbol', doc_id: 'other', rel_type: 'describes' }]);
  });

  it('publishes a mechanically updated inline doc hash with its accepted mapping', () => {
    const inlineId = docSectionId('src/a.ts', 'inline:login');
    upsertDocSection(db, { id: inlineId, file: 'src/a.ts', anchor: 'inline:login', doc_type: 'inline', content_hash: 'old-doc' });
    createMapping(db, { symbol_id: symbol.id, doc_id: inlineId, rel_type: 'describes', confidence: 1 });
    writeBaseline(db, root);
    upsertDocSection(db, { id: inlineId, file: 'src/a.ts', anchor: 'inline:login', doc_type: 'inline', content_hash: 'new-doc' });
    db.prepare("UPDATE doc_sections SET status = 'stale' WHERE id = ?").run(inlineId);
    db.prepare('UPDATE symbols SET signature = ?, raw_signature = ? WHERE id = ?').run('new-sig', 'new-raw', symbol.id);
    db.prepare("UPDATE doc_sections SET status = 'in_sync' WHERE id = ?").run(inlineId);
    const accepted = writeBaseline(db, root, new Set([inlineId]));
    expect(accepted.docs.find((row) => row.id === inlineId)?.content_hash).toBe('new-doc');
    expect(accepted.symbols.find((row) => row.id === symbol.id)?.signature).toBe('new-sig');
  });

  it('restores confirmed and rejected decisions before auto-link refreshes evidence', () => {
    writeBaseline(db, root);
    docrelayConfirm(db, symbol.id, doc.id, 'describes', 'cli', root);
    db.prepare("UPDATE mappings SET review_status = 'auto'").run();
    restoreBaselineDecisions(db, root);
    expect(db.prepare('SELECT review_status FROM mappings').get()).toEqual({ review_status: 'confirmed' });
    docrelayReject(db, symbol.id, doc.id, 'describes', 'cli', root);
    db.prepare("UPDATE mappings SET review_status = 'auto'").run();
    restoreBaselineDecisions(db, root);
    expect(db.prepare('SELECT review_status FROM mappings').get()).toEqual({ review_status: 'rejected' });
    restoreBaselineDecisions(db, fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-no-baseline-')));
    fs.writeFileSync(path.join(root, BASELINE_RELATIVE_PATH), '{bad');
    expect(() => restoreBaselineDecisions(db, root)).not.toThrow();
    fs.rmSync(path.join(root, BASELINE_RELATIVE_PATH));
    expect(() => restoreBaselineDecisions(db, root)).not.toThrow();
  });

  it('cleans a temporary baseline when publication fails', () => {
    writeBaseline(db, root);
    const original = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      if (String(from).includes('.baseline-')) throw new Error('publication failed');
      return original(from, to);
    });
    expect(() => writeBaseline(db, root)).toThrow('publication failed');
    expect(fs.readdirSync(path.join(root, '.docrelay')).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('preserves the original publication error when temporary cleanup also fails', () => {
    writeBaseline(db, root);
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('publication failed'); });
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw new Error('cleanup failed'); });
    expect(() => writeBaseline(db, root)).toThrow('publication failed');
  });

  it('preserves confirmed and rejected decisions across acknowledgement merges and removals', () => {
    writeBaseline(db, root);
    docrelayConfirm(db, symbol.id, doc.id, 'describes', 'cli', root);
    upsertDocSection(db, { ...doc, id: 'rejected-doc', anchor: 'rejected' });
    createMapping(db, { symbol_id: symbol.id, doc_id: 'rejected-doc', rel_type: 'describes', confidence: 1 });
    docrelayReject(db, symbol.id, 'rejected-doc', 'describes', 'cli', root);
    db.prepare('UPDATE symbols SET signature = ? WHERE id = ?').run('sig-2', symbol.id);
    db.prepare("UPDATE doc_sections SET status = 'stale' WHERE id = ?").run(doc.id);
    writeBaseline(db, root, new Set([doc.id]));
    const merged = readBaseline(root)!;
    expect(merged.confirmed).toEqual([{ symbol_id: symbol.id, doc_id: doc.id, rel_type: 'describes' }]);
    expect(merged.rejected).toEqual([{ symbol_id: symbol.id, doc_id: 'rejected-doc', rel_type: 'describes' }]);
    expect(acknowledgeRemovedDoc(db, root, 'rejected-doc')).toBe(true);
    expect(readBaseline(root)?.rejected).toBeUndefined();
    expect(readBaseline(root)?.confirmed).toHaveLength(1);
  });

  it('accepts a renamed inline doc when removal uses its current alias', () => {
    const newId = docSectionId('src/a.ts', 'inline:authenticate');
    upsertDocSection(db, { ...doc, id: newId, file: 'src/a.ts', anchor: 'inline:authenticate', doc_type: 'inline' });
    createMapping(db, { symbol_id: symbol.id, doc_id: newId, rel_type: 'describes', confidence: 1 });
    writeBaseline(db, root);
    const accepted = readBaseline(root)!;
    accepted.aliases = { 'src/a.ts#inline:login': 'src/a.ts#inline:authenticate' };
    fs.writeFileSync(path.join(root, BASELINE_RELATIVE_PATH), JSON.stringify(accepted));
    expect(acknowledgeRemovedDoc(db, root, newId, new Set([symbol.id]))).toBe(true);
    const next = readBaseline(root)!;
    expect(next.docs.map((row) => row.anchor)).toEqual(['login']);
    expect(next.mappings).toEqual([{ symbol_id: symbol.id, doc_id: doc.id, rel_type: 'describes' }]);
  });

  it('keeps a still-referenced symbol when another doc removal is accepted', () => {
    const secondDoc = { ...doc, id: 'second-doc', anchor: 'other' };
    upsertDocSection(db, secondDoc);
    createMapping(db, { symbol_id: symbol.id, doc_id: secondDoc.id, rel_type: 'describes', confidence: 1 });
    writeBaseline(db, root);
    expect(acknowledgeRemovedDoc(db, root, doc.id, new Set([symbol.id]))).toBe(true);
    const accepted = readBaseline(root)!;
    expect(accepted.symbols.some((row) => row.id === symbol.id)).toBe(true);
    expect(accepted.mappings).toEqual([{ symbol_id: symbol.id, doc_id: secondDoc.id, rel_type: 'describes' }]);
  });
});
