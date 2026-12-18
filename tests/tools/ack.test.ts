/**
 * docrelayAck: the acknowledgement path for stale-but-accurate doc sections.
 * Covers single-doc transitions (stale -> in_sync, not-stale, missing),
 * --all batch semantics, and argument validation.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getDb, closeAllDbs } from '../../src/db/connection.js';
import { runMigrations } from '../../src/db/schema.js';
import { upsertDocSection, getDocSection } from '../../src/db/docs.js';
import { docSectionId, symbolId } from '../../src/utils/hash.js';
import { docrelayAck, refreshAcceptedBaseline } from '../../src/tools/ack.js';
import { upsertSymbol } from '../../src/db/symbols.js';
import { createMapping } from '../../src/db/mappings.js';
import { writeBaseline, compareWithBaseline, BASELINE_RELATIVE_PATH } from '../../src/sync/baseline.js';

describe('docrelayAck', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;

  const seed = (anchor: string, status: 'stale' | 'in_sync' = 'stale', file = 'docs/guide.md'): string => {
    const id = docSectionId(file, anchor);
    upsertDocSection(db, { id, file, anchor, doc_type: 'standalone', status });
    return id;
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-ack-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    db = getDb(tmpDir);
    runMigrations(db);
  });

  afterEach(() => {
    closeAllDbs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('transitions a stale section back to in_sync', () => {
    const id = seed('Install');
    const report = docrelayAck(db, { docId: id });

    expect(report.acknowledged).toEqual([{ id, file: 'docs/guide.md', anchor: 'Install' }]);
    expect(report.notStale).toEqual([]);
    expect(report.notFound).toEqual([]);
    expect(getDocSection(db, id)?.status).toBe('in_sync');
  });

  it('reports a non-stale section as notStale without touching it', () => {
    const id = seed('Fresh Section', 'in_sync');
    const report = docrelayAck(db, { docId: id });

    expect(report.acknowledged).toEqual([]);
    expect(report.notStale).toEqual([{ id, file: 'docs/guide.md', anchor: 'Fresh Section', status: 'in_sync' }]);
    expect(getDocSection(db, id)?.status).toBe('in_sync');
  });

  it('reports an unknown id as notFound', () => {
    const report = docrelayAck(db, { docId: docSectionId('docs/ghost.md', 'Nope') });
    expect(report.acknowledged).toEqual([]);
    expect(report.notFound).toHaveLength(1);
  });

  it('acknowledges by file#anchor', () => {
    const id = seed('Install');
    const report = docrelayAck(db, { docId: 'docs/guide.md#Install' });
    expect(report.acknowledged).toEqual([{ id, file: 'docs/guide.md', anchor: 'Install' }]);
    expect(getDocSection(db, id)?.status).toBe('in_sync');
  });

  it('acknowledges by a unique bare anchor', () => {
    const id = seed('Install');
    const report = docrelayAck(db, { docId: 'Install' });
    expect(report.acknowledged).toEqual([{ id, file: 'docs/guide.md', anchor: 'Install' }]);
  });

  it('throws with candidates on an ambiguous bare anchor', () => {
    seed('Setup', 'stale', 'docs/a.md');
    seed('Setup', 'stale', 'docs/b.md');
    expect(() => docrelayAck(db, { docId: 'Setup' })).toThrow('matches 2 doc sections');
  });

  it('--all acknowledges every stale section across files and leaves in_sync rows alone', () => {
    const a = seed('A');
    const b = seed('B', 'stale', 'README.md');
    const c = seed('C', 'in_sync');
    const report = docrelayAck(db, { all: true });

    expect(report.acknowledged.map((e) => e.id).sort()).toEqual([a, b].sort());
    expect(report.notStale).toEqual([]);
    expect(getDocSection(db, a)?.status).toBe('in_sync');
    expect(getDocSection(db, b)?.status).toBe('in_sync');
    expect(getDocSection(db, c)?.status).toBe('in_sync');
  });

  it('--all on a clean database acknowledges nothing', () => {
    seed('Clean', 'in_sync');
    const report = docrelayAck(db, { all: true });
    expect(report.acknowledged).toEqual([]);
    expect(report.notFound).toEqual([]);
  });

  it('throws when neither docId nor all is given', () => {
    expect(() => docrelayAck(db, {})).toThrow('ack requires a doc id or all=true');
  });

  it('keeps multi-doc changes pending until every affected section is acknowledged', () => {
    const first = seed('First');
    const second = seed('Second');
    const sid = symbolId('typescript', 'src/a.ts::login', 'function');
    upsertSymbol(db, { id: sid, name: 'login', kind: 'function' });
    db.prepare("INSERT INTO changelog (symbol_id, change_type, affected_docs, sync_status) VALUES (?, 'signature_changed', ?, 'pending')")
      .run(sid, JSON.stringify([first, second]));
    docrelayAck(db, { docId: first }, tmpDir);
    expect(db.prepare("SELECT sync_status FROM changelog WHERE symbol_id = ?").get(sid)).toEqual({ sync_status: 'pending' });
    docrelayAck(db, { docId: second }, tmpDir);
    expect(db.prepare("SELECT sync_status FROM changelog WHERE symbol_id = ?").get(sid)).toEqual({ sync_status: 'applied' });
  });

  it('refreshes clean baselines and reports missing or invalid state', () => {
    expect(refreshAcceptedBaseline(db)).toBe(false);
    expect(refreshAcceptedBaseline(db, tmpDir)).toBe(false);
    writeBaseline(db, tmpDir);
    expect(refreshAcceptedBaseline(db, tmpDir)).toBe(true);
    fs.writeFileSync(path.join(tmpDir, BASELINE_RELATIVE_PATH), '{broken');
    expect(() => refreshAcceptedBaseline(db, tmpDir)).toThrow(/Cannot read/);
  });

  it('handles explicit removal only with a project baseline', () => {
    expect(() => docrelayAck(db, { removedId: 'docs/guide.md#Install' })).toThrow(/project root/);
    expect(docrelayAck(db, { removedId: 'docs/guide.md#Install' }, tmpDir).notFound).toHaveLength(1);
    const id = seed('Removed', 'in_sync');
    writeBaseline(db, tmpDir);
    const result = docrelayAck(db, { removedId: 'docs/guide.md#Removed' }, tmpDir);
    expect(result.acknowledged).toEqual([{ id, file: 'docs/guide.md', anchor: 'Removed' }]);
    expect(() => docrelayAck(db, { removedId: id, all: true }, tmpDir)).toThrow(/mutually exclusive/);
    seed('Removed', 'in_sync', 'docs/other.md');
    writeBaseline(db, tmpDir);
    expect(() => docrelayAck(db, { removedId: 'Removed' }, tmpDir)).toThrow(/matches 2 doc sections/);
  });

  it('requires a baseline for acknowledgement merges', () => {
    const id = seed('Install');
    expect(() => writeBaseline(db, tmpDir, new Set([id]))).toThrow('without an existing baseline');
  });

  it('accepts a documentation-only edit and advances the durable baseline', () => {
    const docId = seed('Install', 'in_sync');
    const sid = symbolId('typescript', 'src/a.ts::login', 'function');
    upsertSymbol(db, { id: sid, name: 'login', kind: 'function' });
    createMapping(db, { symbol_id: sid, doc_id: docId, rel_type: 'describes', confidence: 1 });
    writeBaseline(db, tmpDir);
    upsertDocSection(db, { id: docId, file: 'docs/guide.md', anchor: 'Install', doc_type: 'standalone', content_hash: 'edited' });
    expect(compareWithBaseline(db, tmpDir).status).toBe('drift');
    const report = docrelayAck(db, { docId }, tmpDir);
    expect(report.acknowledged).toHaveLength(1);
    expect(compareWithBaseline(db, tmpDir).status).toBe('clean');
    const baseline = JSON.parse(fs.readFileSync(path.join(tmpDir, BASELINE_RELATIVE_PATH), 'utf-8')) as { docs: Array<{ content_hash: string }> };
    expect(baseline.docs[0].content_hash).toBe('edited');
  });

  it('ack --all admits baseline drift and advances all acknowledged sections', () => {
    const id = seed('Install', 'in_sync');
    const sid = symbolId('typescript', 'src/a.ts::login', 'function');
    upsertSymbol(db, { id: sid, name: 'login', kind: 'function' });
    createMapping(db, { symbol_id: sid, doc_id: id, rel_type: 'describes', confidence: 1 });
    writeBaseline(db, tmpDir);
    upsertDocSection(db, { id, file: 'docs/guide.md', anchor: 'Install', doc_type: 'standalone', content_hash: 'changed' });
    expect(docrelayAck(db, { all: true }, tmpDir).acknowledged).toHaveLength(1);
    expect(compareWithBaseline(db, tmpDir).status).toBe('clean');
  });

  it('leaves a missing baseline untouched and reports invalid baselines', () => {
    const id = seed('Install');
    expect(docrelayAck(db, { docId: id }, tmpDir).acknowledged).toHaveLength(1);
    expect(fs.existsSync(path.join(tmpDir, BASELINE_RELATIVE_PATH))).toBe(false);
    seed('Broken');
    fs.mkdirSync(path.join(tmpDir, '.docrelay'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, BASELINE_RELATIVE_PATH), '{bad');
    expect(() => docrelayAck(db, { docId: 'Broken' }, tmpDir)).toThrow();
  });

  it('keeps other pending drift unaccepted when acknowledging one section', () => {
    const first = seed('First');
    db.prepare("UPDATE doc_sections SET status = 'in_sync' WHERE id = ?").run(first);
    const second = seed('Second', 'in_sync', 'docs/second.md');
    const sid = symbolId('typescript', 'src/a.ts::login', 'function');
    upsertSymbol(db, { id: sid, name: 'login', kind: 'function' });
    createMapping(db, { symbol_id: sid, doc_id: second, rel_type: 'describes', confidence: 1 });
    writeBaseline(db, tmpDir);
    db.prepare("UPDATE doc_sections SET status = 'stale' WHERE id = ?").run(first);
    upsertDocSection(db, { id: second, file: 'docs/second.md', anchor: 'Second', doc_type: 'standalone', content_hash: 'edited' });
    db.prepare("INSERT INTO changelog (symbol_id, change_type, sync_status) VALUES (?, 'created', 'pending')").run(sid);
    expect(docrelayAck(db, { docId: first }, tmpDir).acknowledged).toHaveLength(1);
    expect(compareWithBaseline(db, tmpDir).status).toBe('drift');
  });
});
