import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { getDb, closeAllDbs } from '../../src/db/connection.js';
import { runMigrations } from '../../src/db/schema.js';
import { upsertSymbol, type SymbolRow } from '../../src/db/symbols.js';
import { upsertDocSection } from '../../src/db/docs.js';
import { autoLink, ingestDocSections } from '../../src/discovery/auto-linker.js';
import type { ParsedDocSection } from '../../src/discovery/doc-parser.js';
import { symbolId, docSectionId, contentHash } from '../../src/utils/hash.js';
import { listAllMappings, createMapping } from '../../src/db/mappings.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

describe('autoLink', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-autolink-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    db = getDb(tmpDir);
    runMigrations(db);
  });

  afterEach(() => {
    closeAllDbs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeSymbol(name: string, kind: SymbolRow['kind'] = 'function', location: string = 'src/index.ts:42'): SymbolRow {
    const symId = symbolId('typescript', `${location}::${name}`, kind);
    return upsertSymbol(db, { id: symId, name, kind, location, signature: 'abc' });
  }

  /** Create a ParsedDocSection and also upsert it into the DB so FK constraints pass. */
  function makeDocSection(
    file: string,
    anchor: string,
    content: string,
    codeRefs: ParsedDocSection['codeRefs'] = [],
  ): ParsedDocSection {
    const section: ParsedDocSection = { file, anchor, content, codeRefs };
    const id = docSectionId(file, anchor);
    const hash = contentHash(content);
    upsertDocSection(db, { id, file, anchor, content_hash: hash, doc_type: 'standalone' });
    return section;
  }

  // ── Rule 1: Exact name match in heading (confidence 1.0) ──────────────────

  it('matches exact symbol name in heading (confidence 1.0)', () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/api.md', 'Login', 'Some content about login.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(1);
    expect(result.highConfidence).toBe(1);

    const mappings = listAllMappings(db);
    expect(mappings).toHaveLength(1);
    expect(mappings[0].symbol_id).toBe(sym.id);
    expect(mappings[0].review_status).toBe('auto');
  });

  it('creates durable review decisions directly and protects them from pruning', () => {
    const confirmed = makeSymbol('confirmed');
    const rejected = makeSymbol('rejected');
    const confirmedDoc = makeDocSection('docs/confirmed.md', 'confirmed', 'Confirmed docs.');
    const rejectedDoc = makeDocSection('docs/rejected.md', 'rejected', 'Rejected docs.');
    const keys = new Set([confirmed, rejected].map((symbol, index) => `${symbol.id}\0${docSectionId(index === 0 ? 'docs/confirmed.md' : 'docs/rejected.md', index === 0 ? 'confirmed' : 'rejected')}\0describes`));
    const decisions = new Map([
      [`${confirmed.id}\0${docSectionId('docs/confirmed.md', 'confirmed')}\0describes`, 'confirmed' as const],
      [`${rejected.id}\0${docSectionId('docs/rejected.md', 'rejected')}\0describes`, 'rejected' as const],
    ]);
    autoLink(db, [confirmed, rejected], [confirmedDoc, rejectedDoc], 0.5, keys, decisions);
    expect(listAllMappings(db).map((row) => row.review_status).sort()).toEqual(['confirmed', 'rejected']);
    autoLink(db, [confirmed, rejected], [{ ...confirmedDoc, content: 'No match.' }, { ...rejectedDoc, content: 'No match.' }], 0.5, keys, decisions);
    expect(listAllMappings(db)).toHaveLength(2);
    const historical = new Map([['missing-symbol\0missing-doc\0describes', 'confirmed' as const]]);
    expect(() => autoLink(db, [], [], 0.5, new Set(), historical)).not.toThrow();
    expect(listAllMappings(db)).toHaveLength(2);
  });

  it('restores weak decisions before pass 1 and keeps rejections out of match counts', () => {
    const sym = makeSymbol('login');
    const strong = makeDocSection('docs/strong.md', 'login', 'Strong evidence.');
    const weak = makeDocSection('docs/weak.md', 'Overview', 'Unrelated evidence.');
    const strongId = docSectionId('docs/strong.md', 'login');
    const weakId = docSectionId('docs/weak.md', 'Overview');
    const decisions = new Map([
      [`${sym.id}\0${weakId}\0describes`, 'confirmed' as const],
      [`${sym.id}\0${strongId}\0describes`, 'rejected' as const],
    ]);
    const protectedMappings = new Set([...decisions].map(([key]) => key));
    const result = autoLink(db, [sym], [strong, weak], 0.5, protectedMappings, decisions);
    expect(listAllMappings(db).map((row) => ({ doc_id: row.doc_id, status: row.review_status })).sort((a, b) => a.doc_id.localeCompare(b.doc_id))).toEqual([
      { doc_id: strongId, status: 'rejected' },
      { doc_id: weakId, status: 'confirmed' },
    ]);
    expect(result.totalMatched).toBe(0);
    expect(result.highConfidence).toBe(0);
  });

  // ── Confidence persistence (schema v6) ────────────────────────────────────

  it('stores the computed evidence score on created mappings', () => {
    // Two symbols: a heading-exact strong pair (1.0) and, for a DIFFERENT
    // symbol, a bodytext+file-stem weak pair (0.5). (One symbol for both
    // would not work: pass-1 high-confidence winners skip pass 2.)
    const strong_sym = makeSymbol('login');
    const weak_sym = makeSymbol('render', 'function', 'src/guide.ts:42');
    const strong = makeDocSection('docs/api.md', 'Login', 'content');
    const weak = makeDocSection('docs/guide.md', 'Overview', 'The render pass.', [
      { symbolName: 'render', refType: 'bodytext', confidence: 0.15, lineInDoc: 1 },
    ]);

    autoLink(db, [strong_sym, weak_sym], [strong, weak]);

    const rows = db.prepare(
      'SELECT symbol_id, confidence FROM mappings ORDER BY confidence DESC',
    ).all() as Array<{ symbol_id: string; confidence: number }>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ symbol_id: strong_sym.id, confidence: 1.0 });
    expect(rows[1]).toEqual({ symbol_id: weak_sym.id, confidence: 0.5 });
  });

  it('refreshes the stored score of an auto mapping when re-evaluated', () => {
    const sym = makeSymbol('login', 'function', 'src/guide.ts:42');
    // First evaluation: weak bodytext evidence + file-stem boost (0.5).
    const weak = makeDocSection('docs/guide.md', 'Overview', 'The login flow.', [
      { symbolName: 'login', refType: 'bodytext', confidence: 0.15, lineInDoc: 1 },
    ]);
    autoLink(db, [sym], [weak]);
    const docId = docSectionId('docs/guide.md', 'Overview');
    const conf = () => (db.prepare('SELECT confidence FROM mappings WHERE symbol_id = ? AND doc_id = ?').get(sym.id, docId) as { confidence: number }).confidence;
    expect(conf()).toBe(0.5);

    // The doc is rewritten to quote the symbol in backticks — re-evaluation
    // must raise the stored score (and with it, staleness propagation).
    const strong = makeDocSection('docs/guide.md', 'Overview', 'Call `login()` here.', [
      { symbolName: 'login()', refType: 'backtick', confidence: 0.9, lineInDoc: 1 },
    ]);
    autoLink(db, [sym], [strong]);
    expect(conf()).toBe(1.0); // 0.9 backtick + 0.1 file-stem boost
  });

  it('does not refresh the stored score of a CONFIRMED mapping', () => {
    const sym = makeSymbol('login', 'function', 'src/guide.ts:42');
    const weak = makeDocSection('docs/guide.md', 'Overview', 'The login flow.', [
      { symbolName: 'login', refType: 'bodytext', confidence: 0.15, lineInDoc: 1 },
    ]);
    autoLink(db, [sym], [weak]);
    const docId = docSectionId('docs/guide.md', 'Overview');
    db.prepare("UPDATE mappings SET review_status = 'confirmed' WHERE symbol_id = ? AND doc_id = ?").run(sym.id, docId);

    const strong = makeDocSection('docs/guide.md', 'Overview', 'Call `login()` here.', [
      { symbolName: 'login()', refType: 'backtick', confidence: 0.9, lineInDoc: 1 },
    ]);
    autoLink(db, [sym], [strong]);

    const row = db.prepare('SELECT confidence, review_status FROM mappings WHERE symbol_id = ? AND doc_id = ?').get(sym.id, docId) as { confidence: number; review_status: string };
    // The human's review decision freezes the row — including its score.
    expect(row.review_status).toBe('confirmed');
    expect(row.confidence).toBe(0.5);
  });

  it('matches symbol name in heading with extra text (confidence 1.0)', () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/api.md', 'The login function', 'Content.');

    const result = autoLink(db, [sym], [section]);
    expect(result.highConfidence).toBe(1);
  });

  it('does not match unrelated heading', () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/api.md', 'Payment Processing', 'Content about payments.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(0);
  });

  // ── Rule 2: Backtick match (confidence 0.9) ────────────────────────────────

  it('matches backtick code ref in section content (confidence 0.9)', () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/api.md', 'Overview', 'Calls the login system.', [
      { symbolName: 'login()', refType: 'backtick', confidence: 0.9, lineInDoc: 2 },
    ]);

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(1);
    expect(result.highConfidence).toBe(1);

    const mappings = listAllMappings(db);
    expect(mappings[0].review_status).toBe('auto');
  });

  it('matches backtick with method-style name', () => {
    const sym = makeSymbol('AuthService.login');
    const section = makeDocSection('docs/api.md', 'Auth', 'Use the auth service.', [
      { symbolName: 'AuthService.login(user)', refType: 'backtick', confidence: 0.9, lineInDoc: 2 },
    ]);

    const result = autoLink(db, [sym], [section]);
    expect(result.highConfidence).toBe(1);
  });

  // ── Rule 3: Code block match (confidence 0.7) ─────────────────────────────

  it('matches code block ref (confidence 0.7)', () => {
    const sym = makeSymbol('authenticate');
    const section = makeDocSection('docs/api.md', 'Example', 'Code example:', [
      { symbolName: 'authenticate(user)', refType: 'codeblock', confidence: 0.9, lineInDoc: 3 },
    ]);

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(1);
    expect(result.mediumConfidence).toBe(1); // 0.7 is medium (0.5–0.8)

    const mappings = listAllMappings(db);
    expect(mappings[0].review_status).toBe('auto');
  });

  // ── Rule 4: Fuzzy heading match (confidence 0.6) ──────────────────────────

  it('matches fuzzy heading — Authentication vs authenticate (confidence 0.6)', () => {
    const sym = makeSymbol('authenticate');
    const section = makeDocSection('docs/auth.md', 'Authentication', 'Auth docs.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(1);
    expect(result.mediumConfidence).toBe(1);

    const mappings = listAllMappings(db);
    expect(mappings[0].review_status).toBe('auto');
  });

  it('matches fuzzy heading — Config vs configure (confidence 0.6)', () => {
    const sym = makeSymbol('configure');
    const section = makeDocSection('docs/setup.md', 'Configuration', 'Setup docs.');

    const result = autoLink(db, [sym], [section]);
    expect(result.mediumConfidence).toBe(1);
  });

  it('does not fuzzy match very different headings', () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/api.md', 'Payment Gateway Integration', 'Not related.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(0);
  });

  // ── Rule 5: File-name convention (boost only) ─────────────────────────────
  // Identical file stems are no longer a standalone match — they only +0.1
  // boost confidence when *other* evidence (name/ref hit) already exists.

  it('does NOT link on identical file stem alone when content is unrelated (P1 fix)', () => {
    const sym = makeSymbol('doSomething', 'function', 'src/auth.ts:42');
    // Same stem (src/auth.ts ↔ docs/auth.md) but nothing in the section
    // mentions 'doSomething' — must NOT be auto-linked.
    const section = makeDocSection('docs/auth.md', 'Overview', 'Entirely unrelated content.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(0);
    expect(listAllMappings(db)).toHaveLength(0);
  });

  it('boosts a real name match when file stems match', () => {
    const sym = makeSymbol('doSomething', 'function', 'src/auth.ts:42');
    // Body-text bare mention (0.4) + matching file stem boost (+0.1) = 0.5.
    const section = makeDocSection('docs/auth.md', 'Overview', 'We use the doSomething routine here.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(1);
    expect(result.mediumConfidence).toBe(1);

    const mappings = listAllMappings(db);
    expect(mappings).toHaveLength(1);
    expect(mappings[0].review_status).toBe('auto');
  });

  it('does not match file-name convention with different stems', () => {
    const sym = makeSymbol('foo', 'function', 'src/auth.ts:42');
    const section = makeDocSection('docs/payments.md', 'Overview', 'Not matching.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(0);
  });

  // ── minConfidence ──────────────────────────────────────────────────────────

  it('respects minConfidence filter — file stem boost alone stays below threshold', () => {
    const sym = makeSymbol('doSomething', 'function', 'src/auth.ts:42');
    const section = makeDocSection('docs/auth.md', 'Overview', 'Auth docs.');

    const result = autoLink(db, [sym], [section], 0.6);
    expect(result.totalMatched).toBe(0);
  });

  it('file stem alone never reaches default minConfidence 0.5', () => {
    const sym = makeSymbol('doSomething', 'function', 'src/auth.ts:42');
    const section = makeDocSection('docs/auth.md', 'Overview', 'Auth docs.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(0);
  });

  it('with minConfidence 0.9 only gets exact and backtick matches', () => {
    const sym1 = makeSymbol('login', 'function', 'src/login.ts:10');
    const sym2 = makeSymbol('processPayment', 'function', 'src/payments.ts:10');

    const section = makeDocSection('docs/api.md', 'Login', 'Use `login()` to authenticate.', [
      { symbolName: 'login()', refType: 'backtick', confidence: 0.9, lineInDoc: 2 },
    ]);

    const result = autoLink(db, [sym1, sym2], [section], 0.9);
    // login matches via heading (1.0) and backtick (0.9) — counts once per symbol
    // processPayment has no match
    expect(result.totalMatched).toBe(1);
    expect(result.highConfidence).toBe(1);
  });

  // ── Duplicate handling ────────────────────────────────────────────────────

  it('skips already-existing mappings', () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/api.md', 'login', 'Login docs.');
    const docId = docSectionId(section.file, section.anchor);

    // Now that makeDocSection upserts the section, the FK constraint will pass
    db.prepare(
      'INSERT INTO mappings (symbol_id, doc_id, rel_type, review_status) VALUES (?, ?, ?, ?)'
    ).run(sym.id, docId, 'describes', 'auto');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(0); // skipped because already exists

    const mappings = listAllMappings(db);
    expect(mappings).toHaveLength(1);
    expect(mappings[0].review_status).toBe('auto'); // original auto status preserved
  });

  // ── Priority: strongest match wins ────────────────────────────────────────

  it('returns highest confidence for a symbol when multiple rules apply', () => {
    const sym = makeSymbol('login', 'function', 'src/auth.ts:10');
    // This section triggers both heading match (1.0) and file-name match (0.5)
    const section = makeDocSection('docs/auth.md', 'login', 'Auth and login.', [
      { symbolName: 'login()', refType: 'backtick', confidence: 0.9, lineInDoc: 2 },
    ]);

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(1);
    expect(result.highConfidence).toBe(1);

    const mappings = listAllMappings(db);
    expect(mappings).toHaveLength(1);
    // The highest confidence should be recorded (heading match = 1.0)
    expect(mappings[0].review_status).toBe('auto');
  });

  // ── Multiple symbols and sections ─────────────────────────────────────────

  it('links multiple symbols across multiple sections', () => {
    const loginSym = makeSymbol('login');
    const authSym = makeSymbol('authenticate');
    const paySym = makeSymbol('processPayment');

    const authSection = makeDocSection('docs/auth.md', 'Login', 'Use `login()`.', [
      { symbolName: 'login()', refType: 'backtick', confidence: 0.9, lineInDoc: 2 },
    ]);
    const paySection = makeDocSection('docs/payments.md', 'Payment Processing', 'Processing.', [
      { symbolName: 'processPayment(order)', refType: 'codeblock', confidence: 0.9, lineInDoc: 3 },
    ]);

    const result = autoLink(db, [loginSym, authSym, paySym], [authSection, paySection]);
    expect(result.totalMatched).toBeGreaterThanOrEqual(2);
    expect(result.highConfidence).toBeGreaterThanOrEqual(1);
  });

  // ── Empty inputs ───────────────────────────────────────────────────────────

  it('returns zero results for empty symbols', () => {
    const section = makeDocSection('docs/api.md', 'login', 'Content.');
    const result = autoLink(db, [], [section]);
    expect(result.totalMatched).toBe(0);
  });

  it('returns zero results for empty sections', () => {
    const sym = makeSymbol('login');
    const result = autoLink(db, [sym], []);
    expect(result.totalMatched).toBe(0);
  });

  it('returns zero results for both empty', () => {
    const result = autoLink(db, [], []);
    expect(result.totalMatched).toBe(0);
  });

  // ── Edge cases ─────────────────────────────────────────────────────────────

  it('handles symbols with special characters in name', () => {
    const sym = makeSymbol('$special_fn');
    const section = makeDocSection('docs/api.md', '$special_fn', 'Special function.');

    const result = autoLink(db, [sym], [section]);
    expect(result.highConfidence).toBe(1);
  });

  it('handles very short symbol names', () => {
    const sym = makeSymbol('x');
    const section = makeDocSection('docs/api.md', 'x', 'Variable x.');

    const result = autoLink(db, [sym], [section]);
    expect(result.highConfidence).toBe(1);
  });

  it('throws for invalid minConfidence', () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/api.md', 'login', 'Content.');
    expect(() => autoLink(db, [sym], [section], -0.1)).toThrow();
    expect(() => autoLink(db, [sym], [section], 1.1)).toThrow();
  });

  it('heading ref codeRef triggers fuzzy match (confidence 0.6)', () => {
    const sym = makeSymbol('authenticate');
    const section = makeDocSection('docs/auth.md', 'Some Section', 'Content.', [
      { symbolName: 'authenticate()', refType: 'heading', confidence: 0.8, lineInDoc: 1 },
    ]);

    const result = autoLink(db, [sym], [section]);
    expect(result.mediumConfidence).toBe(1);
  });

  // ── Rule 7: Bare identifier in prose (bodytext weak ref) ──────────────────

  it('binds a lowercase bare identifier (bodytext) with name evidence to a chain (test ③)', () => {
    // 'login' is all-lowercase, so rule 6 (which rejects lowercase words) does
    // not catch it — only a bodytext codeRef can. Combined with the matching
    // file stem boost (+0.1), the weak 0.4 bodytext hit reaches 0.5.
    const sym = makeSymbol('login', 'function', 'src/auth.ts:42');
    const section = makeDocSection('docs/auth.md', 'Login Flow',
      'The login function is called at startup.', [
        { symbolName: 'login', refType: 'bodytext', confidence: 0.15, lineInDoc: 2 },
      ]);

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(1);

    const mappings = listAllMappings(db);
    expect(mappings).toHaveLength(1);
    expect(mappings[0].symbol_id).toBe(sym.id);
  });

  it('bodytext ref alone (no file-stem name evidence) does not reach minConfidence', () => {
    const sym = makeSymbol('login', 'function', 'src/other.ts:42');
    // Same doc stem as the symbol? No — different stems, so no +0.1 boost.
    const section = makeDocSection('docs/api.md', 'Overview',
      'The login function is called at startup.', [
        { symbolName: 'login', refType: 'bodytext', confidence: 0.15, lineInDoc: 2 },
      ]);

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(0);
  });

  it('does not match a common English word via bodytext', () => {
    // 'function' is a stopword — never becomes a weak ref, so nothing links.
    const sym = makeSymbol('function', 'function', 'src/anything.ts:42');
    const section = makeDocSection('docs/api.md', 'Overview', 'The function is called here.', [
      { symbolName: 'function', refType: 'bodytext', confidence: 0.15, lineInDoc: 2 },
    ]);

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(0);
  });
});

describe('ingestDocSections disambiguation', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-ingest-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    db = getDb(tmpDir);
    runMigrations(db);
  });

  afterEach(() => {
    closeAllDbs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeSymbol(name: string, location: string): SymbolRow {
    const symId = symbolId('typescript', `${location}::${name}`, 'function');
    return upsertSymbol(db, { id: symId, name, kind: 'function', location, signature: 'abc' });
  }

  function makeSection(file: string, anchor: string, content: string, refs: ParsedDocSection['codeRefs']): ParsedDocSection {
    const section = { file, anchor, content, codeRefs: refs };
    const id = docSectionId(file, anchor);
    upsertDocSection(db, { id, file, anchor, content_hash: contentHash(content), doc_type: 'standalone' });
    return section;
  }

  it('stores the ref-type evidence weight on ingest-created mappings', () => {
    makeSymbol('login', 'src/auth.ts:42');
    makeSymbol('render', 'src/ui.ts:42');
    const section = makeSection('docs/api.md', 'Overview', '', [
      { symbolName: 'login()', refType: 'backtick', confidence: 0.9, lineInDoc: 1 },
      { symbolName: 'render', refType: 'heading', confidence: 0.7, lineInDoc: 2 },
    ]);

    ingestDocSections(db, [section]);

    const rows = db.prepare(
      'SELECT s.name, m.confidence FROM mappings m JOIN symbols s ON s.id = m.symbol_id ORDER BY m.confidence DESC',
    ).all() as Array<{ name: string; confidence: number }>;
    expect(rows).toEqual([
      { name: 'login', confidence: 0.9 },
      { name: 'render', confidence: 0.6 },
    ]);
  });

  it('does not create mappings from weak bodytext refs (autoLink owns prose evidence)', () => {
    makeSymbol('render', 'src/ui.ts:42');
    const section = makeSection('docs/api.md', 'Overview', '', [
      { symbolName: 'render', refType: 'bodytext', confidence: 0.15, lineInDoc: 1 },
    ]);

    const result = ingestDocSections(db, [section]);

    // A 0.4 bodytext mapping could never survive the auto-link prune pass
    // (floor 0.5) — creating it in ingest caused a create/prune churn cycle
    // on every scan. autoLink's scored pass remains free to link it.
    expect(result.newMappings).toBe(0);
    expect(listAllMappings(db)).toHaveLength(0);
  });

  it('creates mappings from explicit link annotations at full evidence weight', () => {
    makeSymbol('login', 'src/auth.ts:42');
    const section = makeSection('docs/api.md', 'Overview', '', [
      { symbolName: 'login', refType: 'link', confidence: 0.9, lineInDoc: 1 },
    ]);

    ingestDocSections(db, [section]);

    const rows = listAllMappings(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.confidence).toBe(0.9);
  });

  it('links when a name is unique (one symbol of that name)', () => {
    makeSymbol('login', 'src/auth.ts:42');
    const section = makeSection('docs/api.md', 'Overview', '', [
      { symbolName: 'login', refType: 'backtick', confidence: 0.6, lineInDoc: 1 },
    ]);

    const result = ingestDocSections(db, [section]);
    expect(result.newMappings).toBe(1);
  });

  it('disambiguates same-name symbols by unique file stem (test ②)', () => {
    // Two different modules both export 'login'; only the httpAuth symbol's
    // source file stem (httpAuth) matches the doc stem.
    const httpAuthSym = makeSymbol('login', 'src/auth/httpAuth.ts:10');
    makeSymbol('login', 'src/utils/auth.ts:10');

    const section = makeSection('docs/httpAuth.md', 'Overview', '', [
      { symbolName: 'login', refType: 'backtick', confidence: 0.6, lineInDoc: 1 },
    ]);

    const result = ingestDocSections(db, [section]);
    expect(result.newMappings).toBe(1);
    const mappings = listAllMappings(db);
    expect(mappings).toHaveLength(1);
    expect(mappings[0].symbol_id).toBe(httpAuthSym.id);
  });

  it('skips (no link) when same-name symbols cannot be disambiguated by stem', () => {
    // Two same-name symbols but neither file stem matches the doc stem.
    makeSymbol('login', 'src/auth/login.ts:10');
    makeSymbol('login', 'src/utils/login.ts:10');

    // docs/general.md — stem 'general' matches no symbol stem → skip.
    const section = makeSection('docs/general.md', 'Overview', '', [
      { symbolName: 'login', refType: 'backtick', confidence: 0.6, lineInDoc: 1 },
    ]);

    const result = ingestDocSections(db, [section]);
    expect(result.newMappings).toBe(0);
    expect(listAllMappings(db)).toHaveLength(0);
  });
});

describe('autoLink edge paths', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-autolink-edge-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    db = getDb(tmpDir);
    runMigrations(db);
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    closeAllDbs();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeSymbol(name: string, kind: SymbolRow['kind'] = 'function', location: string = 'src/index.ts:42'): SymbolRow {
    const symId = symbolId('typescript', `${location}::${name}`, kind);
    return upsertSymbol(db, { id: symId, name, kind, location, signature: 'abc' });
  }

  function makeDocSection(
    file: string,
    anchor: string,
    content: string,
    codeRefs: ParsedDocSection['codeRefs'] = [],
  ): ParsedDocSection {
    const section: ParsedDocSection = { file, anchor, content, codeRefs };
    upsertDocSection(db, { id: docSectionId(file, anchor), file, anchor, content_hash: contentHash(content), doc_type: 'standalone' });
    return section;
  }

  it('counts sub-0.5 bodytext matches as low confidence', () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/guide.md', 'Unrelated', 'prose', [
      { symbolName: 'login', refType: 'bodytext', confidence: 0.4, lineInDoc: 1 },
    ]);

    const result = autoLink(db, [sym], [section], 0.4);

    expect(result.lowConfidence).toBe(1);
    expect(result.totalMatched).toBe(1);
  });

  it('treats snake_case and leading-underscore names as code-like in body text', () => {
    const snake = makeSymbol('get_user');
    const priv = makeSymbol('_privateFn');
    // Multi-char headings avoid degenerate single-char fuzzy-substring hits.
    const s1 = makeDocSection('docs/a.md', 'Intro', 'call get_user here');
    const s2 = makeDocSection('docs/b.md', 'Usage', '_privateFn does things');

    const result = autoLink(db, [snake, priv], [s1, s2], 0.4);

    expect(result.totalMatched).toBe(2);
    expect(result.lowConfidence).toBe(2);
    expect(listAllMappings(db)).toHaveLength(2);
  });

  it('silently skips mappings whose doc section is missing (FK constraint)', () => {
    const sym = makeSymbol('login');
    // Deliberately NOT upserted into doc_sections — the INSERT violates the FK.
    const section: ParsedDocSection = { file: 'docs/ghost.md', anchor: 'Login', content: 'x', codeRefs: [] };

    const result = autoLink(db, [sym], [section]);

    expect(result.totalMatched).toBe(0);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('isolates a mapping write failure and continues linking other sections', () => {
    const first = makeSymbol('firstLogin');
    const second = makeSymbol('secondLogin');
    const firstDoc = makeDocSection('docs/first.md', 'firstLogin', 'First.');
    const secondDoc = makeDocSection('docs/second.md', 'secondLogin', 'Second.');
    const original = db.prepare.bind(db);
    const proxy = {
      prepare(sql: string) {
        if (sql.includes('INSERT INTO mappings')) {
          return { get: () => { throw new Error('disk full'); }, run: () => { throw new Error('disk full'); } };
        }
        return original(sql);
      },
      transaction: (fn: () => void) => db.transaction(fn),
    } as unknown as Database.Database;
    expect(() => autoLink(proxy, [first, second], [firstDoc, secondDoc])).not.toThrow();
    expect(listAllMappings(db)).toHaveLength(0);
  });

  it('warns when mapping creation fails with a non-constraint error', () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/guide.md', 'Login', 'x');
    const proxy = {
      prepare(sql: string) {
        if (sql.includes('INSERT INTO mappings')) {
          return { get: () => { throw new Error('disk I/O error'); } };
        }
        return db.prepare(sql);
      },
    } as unknown as Database.Database;

    const result = autoLink(proxy, [sym], [section]);

    expect(result.totalMatched).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith('DocRelay: autoLink createMapping failed:', 'disk I/O error');
  });

  it('returns partial results when pass 1 times out', () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/guide.md', 'Login', 'x');
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (calls++ === 0 ? 1_000 : 100_000));

    const result = autoLink(db, [sym], [section]);

    expect(result.totalMatched).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('timed out after 30000ms during pass 1'));
  });

  it('returns partial results when pass 2 times out', () => {
    const sym = makeSymbol('noMatchAnywhere');
    const section = makeDocSection('docs/guide.md', 'Other', 'unrelated content');
    let calls = 0;
    // start, pass-1 timedOut (false), pass-2 timedOut (true)
    vi.spyOn(Date, 'now').mockImplementation(() => (calls++ < 2 ? 1_000 : 100_000));

    const result = autoLink(db, [sym], [section]);

    expect(result.totalMatched).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('timed out after 30000ms during pass 2'));
  });

  it('rejects an out-of-range minConfidence', () => {
    expect(() => autoLink(db, [], [], 1.5)).toThrow(/minConfidence must be between 0.0 and 1.0/);
    expect(() => autoLink(db, [], [], -0.1)).toThrow(/minConfidence must be between 0.0 and 1.0/);
  });
});

describe('ingestDocSections edge paths', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-ingest-edge-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    db = getDb(tmpDir);
    runMigrations(db);
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    closeAllDbs();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not link same-named symbols when the stem match is ambiguous', () => {
    const a = upsertSymbol(db, { id: symbolId('ts', 'src/auth/login.ts::login', 'function'), name: 'login', kind: 'function', location: 'src/auth/login.ts:1' });
    upsertSymbol(db, { id: symbolId('ts', 'src/api/login.ts::login', 'function'), name: 'login', kind: 'function', location: 'src/api/login.ts:1' });
    void a;
    const sections: ParsedDocSection[] = [{
      file: 'docs/login.md',
      anchor: 'Guide',
      content: 'See `login`.',
      codeRefs: [{ symbolName: 'login', refType: 'backtick', confidence: 0.9, lineInDoc: 1 }],
    }];

    ingestDocSections(db, sections);

    // Both candidates own the 'login' stem → AMBIGUOUS → no mapping.
    expect(listAllMappings(db)).toHaveLength(0);
  });

  it('performs no write when re-ingesting an unchanged section', () => {
    const section: ParsedDocSection = { file: 'docs/api.md', anchor: 'Overview', content: 'Some content.', codeRefs: [] };
    ingestDocSections(db, [section]);
    const id = docSectionId('docs/api.md', 'Overview');
    db.prepare("UPDATE doc_sections SET updated_at = '2020-01-01 00:00:00' WHERE id = ?").run(id);

    // Second ingest with identical content: must skip the upsert entirely —
    // updated_at stays backdated, proving no write hit the row.
    const result = ingestDocSections(db, [section]);

    expect(result.newDocSections).toBe(0);
    const row = db.prepare('SELECT updated_at FROM doc_sections WHERE id = ?').get(id) as { updated_at: string };
    expect(row.updated_at).toBe('2020-01-01 00:00:00');
  });

  it('writes when content changed, preserving the stale-mark timestamp', () => {
    const original: ParsedDocSection = { file: 'docs/api.md', anchor: 'Overview', content: 'Old content.', codeRefs: [] };
    ingestDocSections(db, [original]);
    const id = docSectionId('docs/api.md', 'Overview');
    db.prepare("UPDATE doc_sections SET status = 'stale', updated_at = '2020-01-01 00:00:00' WHERE id = ?").run(id);

    const edited: ParsedDocSection = { file: 'docs/api.md', anchor: 'Overview', content: 'New content.', codeRefs: [] };
    ingestDocSections(db, [edited]);

    const row = db.prepare('SELECT content_hash, status, updated_at FROM doc_sections WHERE id = ?').get(id) as
      { content_hash: string; status: string; updated_at: string };
    expect(row.content_hash).toBe(contentHash('New content.'));
    expect(row.status).toBe('stale');
    expect(row.updated_at).toBe('2020-01-01 00:00:00');
  });

  it('skips malformed sections with a warning instead of aborting the batch', () => {
    const good: ParsedDocSection = { file: 'docs/good.md', anchor: 'Good', content: 'ok', codeRefs: [] };
    const bad: ParsedDocSection = { file: '', anchor: 'Bad', content: 'no file', codeRefs: [] };

    const result = ingestDocSections(db, [bad, good]);

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('skipping malformed section'));
    expect(result.newDocSections).toBe(1);
  });
});

describe('autoLink prose-word precision (dogfood regressions)', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-precision-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    db = getDb(tmpDir);
    runMigrations(db);
  });

  afterEach(() => {
    closeAllDbs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeSymbol(name: string, location: string = 'src/index.ts:42'): SymbolRow {
    return upsertSymbol(db, { id: symbolId('typescript', `${location}::${name}`, 'function'), name, kind: 'function', location, signature: 'abc' });
  }

  function makeDocSection(
    file: string,
    anchor: string,
    content: string,
    codeRefs: ParsedDocSection['codeRefs'] = [],
  ): ParsedDocSection {
    const section: ParsedDocSection = { file, anchor, content, codeRefs };
    upsertDocSection(db, { id: docSectionId(file, anchor), file, anchor, content_hash: contentHash(content), doc_type: 'standalone' });
    return section;
  }

  function countMappings(): number {
    return (db.prepare('SELECT COUNT(*) AS c FROM mappings').get() as { c: number }).c;
  }

  it("'shutdown' does not match headings containing 'markdown' (4-char 'down' LCS bridge)", () => {
    const sym = makeSymbol('shutdown');
    const section = makeDocSection('docs/cli.md', '`status [--format json|markdown]`', 'Show sync status.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(0);
    expect(countMappings()).toBe(0);
  });

  it("'main' does not match the prose word 'Maintenance' (substring/prefix accident)", () => {
    const sym = makeSymbol('main');
    const section = makeDocSection('docs/cli.md', 'Maintenance', 'Housekeeping commands.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(0);
    expect(countMappings()).toBe(0);
  });

  it("keeps fuzzy identifier matches: 'loginUser' vs 'userLogin' heading", () => {
    const sym = makeSymbol('loginUser');
    const section = makeDocSection('docs/api.md', 'userLogin', 'How users authenticate.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(1);
    expect(countMappings()).toBe(1);
  });

  it("keeps identifier-substring matches: 'login' inside the code-like token 'loginUser'", () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/api.md', 'loginUser flow', 'Authentication flow.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(1);
    const conf = db.prepare('SELECT confidence FROM mappings').get() as { confidence: number };
    expect(conf.confidence).toBeGreaterThanOrEqual(0.7);
  });

  it("keeps exact prose word matches: 'shutdown' as an exact heading word still links at 1.0", () => {
    const sym = makeSymbol('shutdown');
    const section = makeDocSection('docs/api.md', 'Shutdown', 'Graceful shutdown procedure.');

    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(1);
    expect(result.highConfidence).toBe(1);
  });
});

describe('autoLink prune of unjustified auto mappings', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-prune-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    db = getDb(tmpDir);
    runMigrations(db);
  });

  afterEach(() => {
    closeAllDbs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeSymbol(name: string, location: string = 'src/index.ts:42'): SymbolRow {
    return upsertSymbol(db, { id: symbolId('typescript', `${location}::${name}`, 'function'), name, kind: 'function', location, signature: 'abc' });
  }

  function makeDocSection(
    file: string,
    anchor: string,
    content: string,
    codeRefs: ParsedDocSection['codeRefs'] = [],
  ): ParsedDocSection {
    const section: ParsedDocSection = { file, anchor, content, codeRefs };
    upsertDocSection(db, { id: docSectionId(file, anchor), file, anchor, content_hash: contentHash(content), doc_type: 'standalone' });
    return section;
  }

  function mapCount(): number {
    return (db.prepare('SELECT COUNT(*) AS c FROM mappings').get() as { c: number }).c;
  }

  it('prunes an auto mapping the scorer no longer justifies after the doc is edited', () => {
    const sym = makeSymbol('login');
    // First run: the section legitimately references login via a backtick ref.
    const good = makeDocSection('docs/api.md', 'overview', 'Calls `login` to authenticate.', [
      { symbolName: 'login', refType: 'backtick', confidence: 0.85, lineInDoc: 1 },
    ]);
    expect(autoLink(db, [sym], [good]).totalMatched).toBe(1);
    expect(mapCount()).toBe(1);

    // The doc is edited: same section (same doc id), but the login reference
    // is gone — the mapping's evidence has evaporated.
    const edited = makeDocSection('docs/api.md', 'overview', 'Completely unrelated prose.');

    const result = autoLink(db, [sym], [edited]);
    expect(result.totalMatched).toBe(0);
    expect(result.pruned).toBe(1); // the stale (login ↔ overview) mapping is gone
    expect(mapCount()).toBe(0);
  });

  it('never prunes confirmed or rejected rows', () => {
    const sym = makeSymbol('login');
    makeDocSection('docs/api.md', 'overview', 'Unrelated prose.');
    // Seed unjustified mappings directly with each review status.
    createMapping(db, { symbol_id: sym.id, doc_id: docSectionId('docs/api.md', 'overview'), rel_type: 'describes', review_status: 'confirmed' });
    upsertDocSection(db, { id: docSectionId('docs/api.md', 'other'), file: 'docs/api.md', anchor: 'other', content_hash: contentHash('x'), doc_type: 'standalone' });
    createMapping(db, { symbol_id: sym.id, doc_id: docSectionId('docs/api.md', 'other'), rel_type: 'describes', review_status: 'rejected' });
    // One unjustified auto mapping as the control.
    upsertDocSection(db, { id: docSectionId('docs/api.md', 'third'), file: 'docs/api.md', anchor: 'third', content_hash: contentHash('x'), doc_type: 'standalone' });
    createMapping(db, { symbol_id: sym.id, doc_id: docSectionId('docs/api.md', 'third'), rel_type: 'describes', review_status: 'auto', confidence: 1.0 });

    const sections: ParsedDocSection[] = ['overview', 'other', 'third'].map((anchor) => ({
      file: 'docs/api.md', anchor, content: 'Unrelated prose.', codeRefs: [],
    }));
    const result = autoLink(db, [sym], sections);

    expect(result.pruned).toBe(1); // only the 'auto' one
    const remaining = listAllMappings(db).map((m) => m.review_status).sort();
    expect(remaining).toEqual(['confirmed', 'rejected']);
  });

  it('leaves mappings whose symbol was not re-evaluated in this run untouched', () => {
    const login = makeSymbol('login');
    const logout = makeSymbol('logout', 'src/index.ts:43');
    const section = makeDocSection('docs/api.md', 'overview', 'Unrelated prose.');
    createMapping(db, { symbol_id: login.id, doc_id: docSectionId('docs/api.md', 'overview'), rel_type: 'describes', review_status: 'auto', confidence: 1.0 });
    createMapping(db, { symbol_id: logout.id, doc_id: docSectionId('docs/api.md', 'overview'), rel_type: 'describes', review_status: 'auto', confidence: 1.0 });

    // Incremental-style run: only `login` is re-evaluated; logout is not in scope.
    const result = autoLink(db, [login], [section]);
    expect(result.pruned).toBe(1);
    const remaining = listAllMappings(db);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.symbol_id).toBe(logout.id);
  });

  it('keeps explicit link-annotation mappings through the prune pass', () => {
    const sym = makeSymbol('login');
    // An xref-style annotated section justifies its mapping at 0.9 — the
    // prune pass must not delete explicit documentation annotations.
    const section = makeDocSection('docs/api.md', 'overview', 'See xref:login for details.', [
      { symbolName: 'login', refType: 'link', confidence: 0.9, lineInDoc: 1 },
    ]);
    ingestDocSections(db, [section]);
    expect(mapCount()).toBe(1);

    const result = autoLink(db, [sym], [section]);
    expect(result.pruned).toBe(0);
    expect(mapCount()).toBe(1);
    const conf = db.prepare('SELECT confidence FROM mappings').get() as { confidence: number };
    expect(conf.confidence).toBe(0.9);
  });

  it('reports pruned: 0 and creates mappings normally on a fully-justified run', () => {
    const sym = makeSymbol('login');
    const section = makeDocSection('docs/api.md', 'login', 'How login works.');
    const result = autoLink(db, [sym], [section]);
    expect(result.totalMatched).toBe(1);
    expect(result.pruned).toBe(0);
  });
});
