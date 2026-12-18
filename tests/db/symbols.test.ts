import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { symbolId, docSectionId } from '../../src/utils/hash.js';
import { getDb, closeAllDbs } from '../../src/db/connection.js';
import { runMigrations } from '../../src/db/schema.js';
import { upsertSymbol, getSymbol, listSymbols, deleteSymbol, markSignatureChanged, findSymbolsByName, resolveSymbolId } from '../../src/db/symbols.js';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

describe('symbolId', () => {
  it('generates a stable 64-char hex string', () => {
    const id = symbolId('typescript', 'src/auth::login', 'function');
    expect(id).toHaveLength(64);
    expect(/^[a-f0-9]+$/.test(id)).toBe(true);
  });

  it('is deterministic — same inputs produce same id', () => {
    const a = symbolId('typescript', 'src/auth::login', 'function');
    const b = symbolId('typescript', 'src/auth::login', 'function');
    expect(a).toBe(b);
  });

  it('differs when language differs', () => {
    const ts = symbolId('typescript', 'login', 'function');
    const py = symbolId('python', 'login', 'function');
    expect(ts).not.toBe(py);
  });

  it('differs when kind differs', () => {
    const fn = symbolId('typescript', 'login', 'function');
    const cls = symbolId('typescript', 'login', 'class');
    expect(fn).not.toBe(cls);
  });

  it('normalizes FQN whitespace', () => {
    const a = symbolId('typescript', '  src/auth::login  ', 'function');
    const b = symbolId('typescript', 'src/auth::login', 'function');
    expect(a).toBe(b);
  });
});

describe('docSectionId', () => {
  it('generates a stable 64-char hex string', () => {
    const id = docSectionId('docs/api.md', 'authentication');
    expect(id).toHaveLength(64);
  });

  it('is deterministic', () => {
    const a = docSectionId('docs/api.md', 'authentication');
    const b = docSectionId('docs/api.md', 'authentication');
    expect(a).toBe(b);
  });
});

describe('symbols CRUD', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;

  const testSymbol = {
    id: symbolId('typescript', 'src/auth::login', 'function'),
    name: 'login',
    kind: 'function' as const,
    project: 'src/auth',
    location: 'src/auth.ts:42',
    signature: 'abc123',
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-test-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    db = getDb(tmpDir);
    runMigrations(db);
  });

  afterEach(() => {
    closeAllDbs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('upsertSymbol', () => {
    it('inserts a new symbol', () => {
      const row = upsertSymbol(db, testSymbol);
      expect(row.id).toBe(testSymbol.id);
      expect(row.name).toBe('login');
    });

    it('updates an existing symbol by id', () => {
      upsertSymbol(db, testSymbol);
      const updated = upsertSymbol(db, { ...testSymbol, location: 'src/auth.ts:88', signature: 'def456' });
      expect(updated.location).toBe('src/auth.ts:88');
      expect(updated.signature).toBe('def456');

      const fetched = getSymbol(db, testSymbol.id);
      expect(fetched?.signature).toBe('def456');
    });

    it('preserves updated_at on a byte-identical re-upsert (updated_at = last CHANGE time)', () => {
      upsertSymbol(db, testSymbol);
      // Backdate directly — datetime('now') has second precision, so a
      // sentinel is more reliable than sleeping.
      db.prepare("UPDATE symbols SET updated_at = '2020-01-01 00:00:00' WHERE id = ?").run(testSymbol.id);

      const row = upsertSymbol(db, { ...testSymbol });
      expect(row.updated_at).toBe('2020-01-01 00:00:00');
      expect(getSymbol(db, testSymbol.id)?.updated_at).toBe('2020-01-01 00:00:00');
    });

    it('bumps updated_at when any stored field changes', () => {
      upsertSymbol(db, testSymbol);
      db.prepare("UPDATE symbols SET updated_at = '2020-01-01 00:00:00' WHERE id = ?").run(testSymbol.id);

      const row = upsertSymbol(db, { ...testSymbol, location: 'src/auth.ts:99' });
      expect(row.location).toBe('src/auth.ts:99');
      expect(row.updated_at).not.toBe('2020-01-01 00:00:00');
    });

    it('treats metadata key order as a change (safeStringify is not canonicalizing)', () => {
      // Documenting conservative behavior: a different metadata string bumps
      // updated_at rather than risk missing a real change.
      upsertSymbol(db, { ...testSymbol, metadata: { a: 1, b: 2 } });
      db.prepare("UPDATE symbols SET updated_at = '2020-01-01 00:00:00' WHERE id = ?").run(testSymbol.id);

      const same = upsertSymbol(db, { ...testSymbol, metadata: { a: 1, b: 2 } });
      expect(same.updated_at).toBe('2020-01-01 00:00:00');
      const reordered = upsertSymbol(db, { ...testSymbol, metadata: { b: 2, a: 1 } });
      expect(reordered.updated_at).not.toBe('2020-01-01 00:00:00');
    });
  });

  describe('getSymbol', () => {
    it('returns undefined for non-existent symbol', () => {
      expect(getSymbol(db, 'nonexistent')).toBeUndefined();
    });

    it('returns the inserted symbol', () => {
      upsertSymbol(db, testSymbol);
      const row = getSymbol(db, testSymbol.id);
      expect(row).toBeDefined();
      expect(row!.name).toBe('login');
    });
  });

  describe('listSymbols', () => {
    it('returns all symbols when no filter', () => {
      upsertSymbol(db, testSymbol);
      upsertSymbol(db, { ...testSymbol, id: symbolId('typescript', 'src/auth::logout', 'function'), name: 'logout' });
      expect(listSymbols(db)).toHaveLength(2);
    });

    it('filters by kind', () => {
      upsertSymbol(db, testSymbol);
      upsertSymbol(db, { ...testSymbol, id: symbolId('typescript', 'Auth', 'class'), name: 'Auth', kind: 'class' });
      expect(listSymbols(db, { kind: 'class' })).toHaveLength(1);
    });

    it('filters by project', () => {
      upsertSymbol(db, testSymbol);
      upsertSymbol(db, { ...testSymbol, id: symbolId('typescript', 'other::fn', 'function'), project: 'other' });
      expect(listSymbols(db, { project: 'src/auth' })).toHaveLength(1);
    });
  });

  describe('resolveSymbolId', () => {
    it('resolves an exact ID even when a symbol shares the name', () => {
      upsertSymbol(db, testSymbol);
      const other = { ...testSymbol, id: symbolId('typescript', 'src/other::x', 'function'), name: testSymbol.id };
      upsertSymbol(db, other);
      const r = resolveSymbolId(db, testSymbol.id);
      expect(r).toEqual({ id: testSymbol.id, via: 'id' });
    });

    it('resolves a unique bare name', () => {
      upsertSymbol(db, testSymbol);
      expect(resolveSymbolId(db, 'login')).toEqual({ id: testSymbol.id, via: 'name' });
    });

    it('rejects an ambiguous name with a candidate list', () => {
      upsertSymbol(db, testSymbol);
      upsertSymbol(db, { ...testSymbol, id: symbolId('typescript', 'src/b::login', 'function'), location: 'src/b.ts:9' });
      const r = resolveSymbolId(db, 'login');
      expect('error' in r && r.error).toContain('matches 2 symbols');
      expect('error' in r && r.error).toContain(testSymbol.id);
      expect('error' in r && r.error).toContain('src/b.ts:9');
    });

    it('reports not-found for unknown input', () => {
      const r = resolveSymbolId(db, 'nope');
      expect('error' in r && r.error).toContain('Symbol not found: nope');
    });
  });

  describe('findSymbolsByName', () => {
    it('matches only exact names', () => {
      upsertSymbol(db, testSymbol);
      upsertSymbol(db, { ...testSymbol, id: symbolId('typescript', 'src/auth::loginHelper', 'function'), name: 'loginHelper' });
      expect(findSymbolsByName(db, 'login')).toHaveLength(1);
    });
  });

  describe('deleteSymbol', () => {
    it('removes the symbol from the database', () => {
      upsertSymbol(db, testSymbol);
      deleteSymbol(db, testSymbol.id);
      expect(getSymbol(db, testSymbol.id)).toBeUndefined();
    });
  });

  describe('markSignatureChanged', () => {
    it('records a changelog entry and updates the symbol signature', () => {
      upsertSymbol(db, testSymbol);
      markSignatureChanged(db, testSymbol.id, 'abc123', 'new456');

      const updated = getSymbol(db, testSymbol.id);
      expect(updated?.signature).toBe('new456');

      const log = db.prepare('SELECT * FROM changelog WHERE symbol_id = ?').get(testSymbol.id) as any;
      expect(log.change_type).toBe('signature_changed');
      expect(log.old_sig).toBe('abc123');
      expect(log.new_sig).toBe('new456');
    });
  });
});

describe('upsertSymbol / markSignatureChanged guards', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-dbsymbols-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    db = getDb(tmpDir);
    runMigrations(db);
  });

  afterEach(() => {
    closeAllDbs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects symbols with an empty id or name', () => {
    expect(() => upsertSymbol(db, { id: '', name: 'x', kind: 'function' }))
      .toThrow('Symbol id cannot be empty');
    expect(() => upsertSymbol(db, { id: 'x', name: '  ', kind: 'function' }))
      .toThrow('Symbol name cannot be empty');
  });

  it('defaults an unknown kind with a warning instead of failing', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const row = upsertSymbol(db, { id: 'sym-1', name: 'Thing', kind: 'struct' as never });

    expect(row.kind).toBe('unknown');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("unknown kind 'struct'"));
  });

  it('serializes circular metadata as an empty object', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    upsertSymbol(db, { id: 'sym-circular', name: 'Circ', kind: 'function', metadata: circular });

    const row = db.prepare('SELECT metadata AS m FROM symbols WHERE id = ?').get('sym-circular') as { m: string };
    expect(row.m).toBe('{}');
  });

  it('preserves identity metadata when callers omit metadata', () => {
    const id = symbolId('ts', 'src/a.ts::login', 'function');
    upsertSymbol(db, { id, name: 'login', kind: 'function', metadata: { identity: { evidence: 'same_body' } } });
    const row = upsertSymbol(db, { id, name: 'login', kind: 'function', signature: 'next' });
    expect(JSON.parse(row.metadata)).toEqual({ identity: { evidence: 'same_body' } });
    const replaced = upsertSymbol(db, { id, name: 'login', kind: 'function', metadata: { custom: true } });
    expect(JSON.parse(replaced.metadata)).toEqual({ custom: true });
  });

  it('resolves alias chains without looping on corrupt cycles', () => {
    const target = upsertSymbol(db, { id: 'target', name: 'target', kind: 'function' });
    db.prepare("INSERT INTO symbol_aliases (old_id, symbol_id) VALUES ('old', 'target')").run();
    expect(getSymbol(db, 'old')).toEqual(target);
    db.pragma('foreign_keys = OFF');
    db.prepare("INSERT INTO symbol_aliases (old_id, symbol_id) VALUES ('cycle-a', 'cycle-b'), ('cycle-b', 'cycle-a')").run();
    db.pragma('foreign_keys = ON');
    expect(getSymbol(db, 'cycle-a')).toBeUndefined();
  });

  it('markSignatureChanged warns and returns false for a missing symbol', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(markSignatureChanged(db, 'no-such-symbol', 'old', 'new')).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('markSignatureChanged called for non-existent symbol'));
    const count = (db.prepare('SELECT COUNT(*) AS c FROM changelog').get() as { c: number }).c;
    expect(count).toBe(0);
  });
});
