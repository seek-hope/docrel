import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getDb, closeAllDbs } from '../../src/db/connection.js';
import { runMigrations } from '../../src/db/schema.js';
import { BuiltinExtractor } from '../../src/extractors/builtin.js';
import { scanProject } from '../../src/discovery/scanner.js';
import { createMapping } from '../../src/db/mappings.js';
import { recordReviewAction, listReviewHistory } from '../../src/db/review-history.js';
import { docSectionId, symbolId } from '../../src/utils/hash.js';
import { getSymbol, resolveSymbolId } from '../../src/db/symbols.js';
import { getDocSection, upsertDocSection } from '../../src/db/docs.js';
import type { DocRelayConfig } from '../../src/utils/config.js';
import type { SymbolExtractor, ExtractedSymbol } from '../../src/extractors/interface.js';

const config: DocRelayConfig = {
  version: 1, project: 'identity', doc_dirs: [], code_dirs: ['src'],
  strategies: { inline: 'auto_update', standalone: 'auto_update', generated: 'auto_update', architecture: 'mark_stale' },
};

describe('symbol identity across rename and move', () => {
  let root: string;
  let db: ReturnType<typeof getDb>;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-identity-'));
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    db = getDb(root);
    runMigrations(db);
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Logs in a user. */\nexport function login(user: string): boolean {\n  return user.length > 0;\n}\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# login\n\nAuthentication details.\n');
  });
  afterEach(() => {
    closeAllDbs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function seedLinks() {
    const oldId = symbolId('typescript', 'src/auth.ts::login', 'function');
    const docId = docSectionId('docs/api.md', 'login');
    upsertDocSection(db, { id: docId, file: 'docs/api.md', anchor: 'login', doc_type: 'standalone', content_hash: 'old' });
    createMapping(db, { symbol_id: oldId, doc_id: docId, rel_type: 'describes', review_status: 'confirmed', confidence: 1 });
    recordReviewAction(db, { symbol_id: oldId, doc_id: docId, rel_type: 'describes', action: 'confirmed' });
    return { oldId, docId };
  }

  it('migrates a rename and its inline doc, mappings, and review history', async () => {
    await scanProject(new BuiltinExtractor(), db, config, root);
    const { oldId, docId } = seedLinks();
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Logs in a user. */\nexport function authenticate(user: string): boolean {\n  return user.length > 0;\n}\n');
    const report = await scanProject(new BuiltinExtractor(), db, config, root);
    expect(report.migratedSymbols).toBe(1);
    expect(report.newSymbols).toBe(0);
    expect(db.prepare('SELECT 1 FROM symbols WHERE id = ?').get(oldId)).toBeUndefined();
    expect(db.prepare('SELECT symbol_id FROM mappings WHERE doc_id = ?').get(docId)).toEqual({ symbol_id: report.scannedIds[0] });
    expect(listReviewHistory(db, { symbol_id: report.scannedIds[0] })).toHaveLength(1);
    expect(resolveSymbolId(db, oldId)).toEqual({ id: report.scannedIds[0], via: 'id' });
    expect(getDocSection(db, docSectionId('src/auth.ts', 'inline:authenticate'))).toBeTruthy();
    expect(getDocSection(db, docSectionId('src/auth.ts', 'inline:login'))).toBeUndefined();
    expect(db.prepare("SELECT change_type FROM changelog WHERE symbol_id = ? AND change_type = 'renamed'").get(report.scannedIds[0])).toBeTruthy();
  });

  it('migrates a same-signature cross-file move', async () => {
    await scanProject(new BuiltinExtractor(), db, config, root);
    const { oldId, docId } = seedLinks();
    fs.renameSync(path.join(root, 'src', 'auth.ts'), path.join(root, 'src', 'session.ts'));
    const report = await scanProject(new BuiltinExtractor(), db, config, root);
    expect(report.migratedSymbols).toBe(1);
    expect(db.prepare('SELECT symbol_id FROM mappings WHERE doc_id = ?').get(docId)).toEqual({ symbol_id: report.scannedIds[0] });
    expect(getDocSection(db, docSectionId('src/session.ts', 'inline:login'))).toBeTruthy();
    expect(db.prepare('SELECT 1 FROM symbols WHERE id = ?').get(oldId)).toBeUndefined();
  });

  it('refuses to guess when one removed symbol could match two additions', async () => {
    await scanProject(new BuiltinExtractor(), db, config, root);
    const { oldId, docId } = seedLinks();
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), 'export function first(user: string): boolean {\n  return user.length > 0;\n}\n\nexport function second(user: string): boolean {\n  return user.length > 0;\n}\n');
    const report = await scanProject(new BuiltinExtractor(), db, config, root);
    expect(report.migratedSymbols).toBe(0);
    expect(report.newSymbols).toBe(2);
    expect(getSymbol(db, oldId)).toBeTruthy();
    expect(db.prepare('SELECT symbol_id FROM mappings WHERE doc_id = ?').get(docId)).toEqual({ symbol_id: oldId });
  });

  it('upgrades an incremental rename to a full identity-preserving scan', async () => {
    await scanProject(new BuiltinExtractor(), db, config, root);
    const { docId } = seedLinks();
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Logs in a user. */\nexport function authenticate(user: string): boolean {\n  return user.length > 0;\n}\n');
    const future = Date.now() + 10_000;
    fs.utimesSync(path.join(root, 'src', 'auth.ts'), future / 1000, future / 1000);
    const report = await scanProject(new BuiltinExtractor(), db, config, root, false);
    expect(report.migratedSymbols).toBe(1);
    expect(db.prepare('SELECT symbol_id FROM mappings WHERE doc_id = ?').get(docId)).toEqual({ symbol_id: report.scannedIds[0] });
  });

  it('keeps an incremental implementation edit incremental', async () => {
    await scanProject(new BuiltinExtractor(), db, config, root);
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Logs in a user. */\nexport function login(user: string): boolean {\n  return user.length > 2;\n}\n');
    const future = Date.now() + 10_000;
    fs.utimesSync(path.join(root, 'src', 'auth.ts'), future / 1000, future / 1000);
    const report = await scanProject(new BuiltinExtractor(), db, config, root, false);
    expect(report.migratedSymbols).toBe(0);
    expect(report.newSymbols).toBe(0);
    expect(report.updatedSymbols).toBe(1);
  });

  it('does not infer identity from empty or missing implementation evidence', async () => {
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), 'export function login(): void {}\n');
    await scanProject(new BuiltinExtractor(), db, config, root);
    const { oldId } = seedLinks();
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), 'export function authenticate(): void {}\n');
    const report = await scanProject(new BuiltinExtractor(), db, config, root);
    expect(report.migratedSymbols).toBe(0);
    expect(getSymbol(db, oldId)).toBeTruthy();
  });

  it('migrates across code_dirs only after every directory is extracted', async () => {
    const multiConfig = { ...config, code_dirs: ['src', 'lib'] };
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    const extractor: SymbolExtractor = { name: 'multi', extract: async (dir, rootDir) => new BuiltinExtractor().extract(dir, rootDir), isAvailable: async () => true };
    await scanProject(extractor, db, multiConfig, root);
    const { docId, oldId } = seedLinks();
    fs.renameSync(path.join(root, 'src', 'auth.ts'), path.join(root, 'lib', 'session.ts'));
    const report = await scanProject(extractor, db, multiConfig, root);
    expect(report.migratedSymbols).toBe(1);
    expect(db.prepare('SELECT project FROM symbols WHERE id = ?').get(report.scannedIds[0])).toEqual({ project: 'lib' });
    expect(db.prepare('SELECT symbol_id FROM mappings WHERE doc_id = ?').get(docId)).toEqual({ symbol_id: report.scannedIds[0] });
    expect(db.prepare('SELECT 1 FROM symbols WHERE id = ?').get(oldId)).toBeUndefined();
  });

  it('does not migrate identities when one code_dir fails extraction', async () => {
    const multiConfig = { ...config, code_dirs: ['src', 'lib'] };
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    const extractor: SymbolExtractor = { name: 'multi', extract: async (dir, rootDir) => new BuiltinExtractor().extract(dir, rootDir), isAvailable: async () => true };
    await scanProject(extractor, db, multiConfig, root);
    const { oldId } = seedLinks();
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), 'export function authenticate(user: string): boolean { return user.length > 0; }');
    const broken: SymbolExtractor = {
      name: 'broken',
      extract: async (dir, rootDir): Promise<ExtractedSymbol[]> => {
        if (dir === 'lib') throw new Error('index unavailable');
        return new BuiltinExtractor().extract(dir, rootDir);
      },
      isAvailable: async () => true,
    };
    const report = await scanProject(broken, db, multiConfig, root);
    expect(report.failedDirs).toEqual(['lib']);
    expect(report.migratedSymbols).toBe(0);
    expect(getSymbol(db, oldId)).toBeTruthy();
  });

  it('does not let a later empty directory overwrite an earlier incomplete extraction', async () => {
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    const multiConfig = { ...config, code_dirs: ['src', 'lib'] };
    let complete = true;
    const extractor: SymbolExtractor = {
      name: 'codegraph',
      get lastExtractionComplete() { return complete; },
      extract: async (dir): Promise<ExtractedSymbol[]> => {
        if (dir === 'lib') { complete = true; return []; }
        complete = false;
        return [];
      },
      isAvailable: async () => true,
    };
    const report = await scanProject(extractor, db, multiConfig, root);
    expect(report.complete).toBe(false);
    expect(report.failedDirs).toEqual(['src', 'lib']);
    expect(report.observedIds).toBeUndefined();
  });
});