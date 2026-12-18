import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { errMsg, createExtractor, scanWithFallback, isProjectInitialized, runDocsPipeline, refreshMappingsExportIfPresent, findProjectRoot } from '../src/cli-support.js';
import { getDb, closeAllDbs } from '../src/db/connection.js';
import { runMigrations } from '../src/db/schema.js';
import { upsertSymbol } from '../src/db/symbols.js';
import { upsertDocSection, getDocSection } from '../src/db/docs.js';
import { createMapping } from '../src/db/mappings.js';
import { symbolId, docSectionId } from '../src/utils/hash.js';
import { BuiltinExtractor } from '../src/extractors/builtin.js';
import type { SymbolExtractor } from '../src/extractors/interface.js';
import type { CodegraphClient } from '../src/codegraph/client.js';
import { writeBaseline, compareWithBaseline } from '../src/sync/baseline.js';
import { docrelayConfirm, docrelayReject } from '../src/tools/link.js';
import type { DocRelayConfig } from '../src/utils/config.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const config: DocRelayConfig = {
  version: 1,
  project: 'test',
  doc_dirs: ['docs'],
  code_dirs: ['src'],
  strategies: {
    inline: 'auto_update',
    standalone: 'auto_update',
    generated: 'auto_update',
    architecture: 'mark_stale',
  },
};

describe('project root discovery', () => {
  let tmpDir: string;
  const original = process.env.DOCRELAY_PROJECT_ROOT;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-root-'));
    delete process.env.DOCRELAY_PROJECT_ROOT;
  });
  afterEach(() => {
    if (original === undefined) delete process.env.DOCRELAY_PROJECT_ROOT;
    else process.env.DOCRELAY_PROJECT_ROOT = original;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  it('finds the nearest config, honors the environment, and falls back to start', () => {
    fs.mkdirSync(path.join(tmpDir, '.docrelay'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.docrelay', 'config.yaml'), 'project: root\n');
    const nested = path.join(tmpDir, 'sub', 'deep');
    fs.mkdirSync(nested, { recursive: true });
    expect(findProjectRoot(nested)).toBe(tmpDir);
    process.env.DOCRELAY_PROJECT_ROOT = path.join(tmpDir, 'sub');
    expect(findProjectRoot(nested)).toBe(path.join(tmpDir, 'sub'));
    delete process.env.DOCRELAY_PROJECT_ROOT;
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-no-root-'));
    try {
      expect(findProjectRoot(isolated)).toBe(isolated);
    } finally {
      fs.rmSync(isolated, { recursive: true, force: true });
    }
  });
});

describe('errMsg', () => {
  const root = '/home/user/project';

  it('extracts messages from Errors and redacts the project root', () => {
    expect(errMsg(new Error(`failed in ${root}/src/file.ts`), root)).toBe('failed in <projectRoot>/src/file.ts');
  });

  it('redacts common absolute path prefixes', () => {
    expect(errMsg(new Error('cannot read /etc/secrets/key.pem now'), root))
      .toBe('cannot read <path> now');
    expect(errMsg(new Error('bad /tmp/build-output.js'), root)).toBe('bad <path>');
  });

  it('passes strings through and maps unknown shapes to a placeholder', () => {
    expect(errMsg('plain failure', root)).toBe('plain failure');
    expect(errMsg({ code: 42 }, root)).toBe('unknown error');
    expect(errMsg(null, root)).toBe('unknown error');
    expect(errMsg(undefined, root)).toBe('unknown error');
  });

  it('appends actionable guidance to SQLITE_BUSY errors', () => {
    const msg = errMsg(new Error('database is locked'), root);
    expect(msg).toContain('database is locked');
    expect(msg).toContain('another DocRelay process');
    expect(msg).toContain('retry');
    const codeMsg = errMsg(new Error('SQLITE_BUSY: database is locked'), root);
    expect(codeMsg).toContain('another DocRelay process');
  });

  it('leaves non-lock errors without lock guidance', () => {
    expect(errMsg(new Error('plain failure'), root)).toBe('plain failure');
  });
});

describe('createExtractor', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-extractor-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns the codegraph extractor when available, builtin otherwise', async () => {
    const available = { isAvailable: vi.fn().mockResolvedValue(true) } as unknown as CodegraphClient;
    const ext1 = await createExtractor(available, config);
    expect(ext1.name).toBe('codegraph');

    const unavailable = { isAvailable: vi.fn().mockResolvedValue(false) } as unknown as CodegraphClient;
    const ext2 = await createExtractor(unavailable, config);
    expect(ext2.name).toBe('builtin');
  });

  it('skips codegraph silently when the project has no .codegraph/ directory', async () => {
    // Client claims availability (binary installed) but the project has no
    // index — enumeration would fail per-directory, so builtin wins and the
    // client is never even asked to connect.
    const isAvailable = vi.fn().mockResolvedValue(true);
    const available = { isAvailable } as unknown as CodegraphClient;
    const ext = await createExtractor(available, config, tmpDir);
    expect(ext.name).toBe('builtin');
    expect(isAvailable).not.toHaveBeenCalled();
  });

  it('warns and uses builtin when .codegraph/ exists but the index db is missing', async () => {
    fs.mkdirSync(path.join(tmpDir, '.codegraph'), { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const available = { isAvailable: vi.fn().mockResolvedValue(true) } as unknown as CodegraphClient;
    const ext = await createExtractor(available, config, tmpDir);
    expect(ext.name).toBe('builtin');
    expect(warn.mock.calls.flat().join(' ')).toContain('codegraph init');
    warn.mockRestore();
  });

  it('uses codegraph when the index db exists and the client is available', async () => {
    fs.mkdirSync(path.join(tmpDir, '.codegraph'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.codegraph', 'codegraph.db'), '');
    const isAvailable = vi.fn().mockResolvedValue(true);
    const available = { isAvailable } as unknown as CodegraphClient;
    const ext = await createExtractor(available, config, tmpDir);
    expect(ext.name).toBe('codegraph');
    expect(isAvailable).toHaveBeenCalled();
  });
});

describe('isProjectInitialized', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-init-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('is false with neither marker, true with .docrelay/ or .git/docrelay.db', () => {
    expect(isProjectInitialized(tmpDir)).toBe(false);

    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    expect(isProjectInitialized(tmpDir)).toBe(false); // .git without the DB is not enough
    fs.writeFileSync(path.join(tmpDir, '.git', 'docrelay.db'), '', 'utf-8');
    expect(isProjectInitialized(tmpDir)).toBe(true);
    fs.rmSync(path.join(tmpDir, '.git'), { recursive: true });

    fs.mkdirSync(path.join(tmpDir, '.docrelay'), { recursive: true });
    expect(isProjectInitialized(tmpDir)).toBe(true);
  });
});

describe('scanWithFallback', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-fallback-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'a.ts'),
      'export function alpha(): number { return 1; }\n',
      'utf-8',
    );
    db = getDb(tmpDir);
    runMigrations(db);
  });

  afterEach(() => {
    closeAllDbs();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const zeroExtractor: SymbolExtractor = {
    name: 'codegraph',
    extract: vi.fn().mockResolvedValue([]),
    isAvailable: vi.fn().mockResolvedValue(true),
  };

  it('falls back to the builtin extractor when codegraph finds 0 symbols in a non-empty dir', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const report = await scanWithFallback(zeroExtractor, db, config, tmpDir);

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('fell back to builtin'));
    expect(report.totalSymbols).toBeGreaterThanOrEqual(1); // builtin found alpha()
  });

  it('does not fall back when the extractor finds symbols', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const report = await scanWithFallback(new BuiltinExtractor(), db, config, tmpDir);

    expect(report.totalSymbols).toBeGreaterThanOrEqual(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('falls back when codegraph reports an incomplete directory even with residual symbols', async () => {
    const partialExtractor: SymbolExtractor = {
      name: 'codegraph',
      extract: vi.fn().mockResolvedValue([]),
      isAvailable: vi.fn().mockResolvedValue(true),
      lastExtractionComplete: false,
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const report = await scanWithFallback(partialExtractor, db, config, tmpDir);
    expect(report.complete).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('extraction was incomplete'));
  });

  it('warns when a full scan re-discovers only a fraction of the tracked symbols', async () => {
    // Seed a symbol table far larger than what the scan will find.
    for (let i = 0; i < 20; i++) {
      upsertSymbol(db, { id: `ghost-${i}`, name: `ghost${i}`, kind: 'function' });
    }
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const report = await scanWithFallback(new BuiltinExtractor(), db, config, tmpDir);

    expect(report.totalSymbols).toBeGreaterThanOrEqual(1); // alpha() still found
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('only 1 of 21'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('codegraph sync'));
  });

  it('does not warn on incremental scans (changed files only) or small databases', async () => {
    for (let i = 0; i < 20; i++) {
      upsertSymbol(db, { id: `ghost-${i}`, name: `ghost${i}`, kind: 'function' });
    }
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await scanWithFallback(new BuiltinExtractor(), db, config, tmpDir, false);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('runDocsPipeline', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;

  const ALPHA = symbolId('typescript', 'src/alpha.ts::alpha', 'function');
  const BETA = symbolId('typescript', 'src/beta.ts::beta', 'function');
  const GAMMA = symbolId('typescript', 'src/gamma.ts::gamma', 'function');
  const ALL_IDS = [ALPHA, BETA, GAMMA];

  // alpha/beta appear as backtick code refs (linked by ingestDocSections);
  // gamma appears ONLY in a heading, so it is linked by autoLink's pass-1
  // heading match — that is what makes autoLink.totalMatched non-zero.
  const DOC = [
    '# Alpha Guide',
    '',
    'The `alpha()` function does things.',
    '',
    '## Beta Notes',
    '',
    'See `beta()` for details.',
    '',
    '## Gamma Notes',
    '',
    'Gamma behavior is described in prose without code references.',
    '',
  ].join('\n');

  const docPath = () => path.join(tmpDir, 'docs', 'guide.md');
  const writeDoc = (body: string = DOC) => fs.writeFileSync(docPath(), body, 'utf-8');
  const seedSymbols = () => {
    upsertSymbol(db, { id: ALPHA, name: 'alpha', kind: 'function', location: 'src/alpha.ts' });
    upsertSymbol(db, { id: BETA, name: 'beta', kind: 'function', location: 'src/beta.ts' });
    upsertSymbol(db, { id: GAMMA, name: 'gamma', kind: 'function', location: 'src/gamma.ts' });
  };
  const mappingCount = () =>
    (db.prepare('SELECT COUNT(*) AS n FROM mappings').get() as { n: number }).n;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-pipeline-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
    db = getDb(tmpDir);
    runMigrations(db);
  });

  afterEach(() => {
    closeAllDbs();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('full run ingests doc sections and auto-links backtick references', async () => {
    writeDoc();
    seedSymbols();

    const report = await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);

    expect(report.docs.totalFiles).toBe(1);
    expect(report.docs.totalSections).toBeGreaterThanOrEqual(2);
    expect(report.docs.newDocSections).toBe(report.docs.totalSections);
    expect(report.autoLink.totalMatched).toBeGreaterThanOrEqual(1);
    expect(mappingCount()).toBeGreaterThanOrEqual(1);
  });

  it('no-change incremental skips ingest and performs zero linking work', async () => {
    writeDoc();
    seedSymbols();
    await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);

    // Age the doc past the 1s mtime tolerance so the delta filter excludes it.
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(docPath(), past, past);

    const report = await runDocsPipeline(db, config, tmpDir, Date.now(), ALL_IDS);

    expect(report.docs.newDocSections).toBe(0);
    expect(report.autoLink).toEqual({
      totalMatched: 0,
      highConfidence: 0,
      mediumConfidence: 0,
      lowConfidence: 0,
      pruned: 0,
    });
  });

  it('re-ingests changed docs and links new sections against all symbols', async () => {
    writeDoc('# Alpha Guide\n\nThe `alpha()` function does things.\n');
    seedSymbols();
    const first = await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);
    expect(first.docs.newDocSections).toBe(1);

    // Add sections (one heading-only gamma reference); the doc mtime is "now",
    // so a prevScanAt a few seconds back classifies it as changed.
    writeDoc(DOC);
    const report = await runDocsPipeline(db, config, tmpDir, Date.now() - 10_000, ALL_IDS);

    expect(report.docs.newDocSections).toBe(2); // Beta Notes + Gamma Notes
    expect(report.autoLink.totalMatched).toBeGreaterThanOrEqual(1);
  });

  it('prunes ghost sections whose headings vanished, cascading their mappings', async () => {
    writeDoc();
    seedSymbols();
    await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);
    const ghostId = docSectionId('docs/guide.md', 'Beta Notes');
    expect(getDocSection(db, ghostId)).toBeDefined();
    const ghostMappings = () =>
      (db.prepare('SELECT COUNT(*) AS n FROM mappings WHERE doc_id = ?').get(ghostId) as { n: number }).n;
    expect(ghostMappings()).toBeGreaterThanOrEqual(1); // `beta()` backtick ref

    // Rename the heading — the 'Beta Notes' row becomes a ghost.
    writeDoc(DOC.replace('## Beta Notes', '## Beta Guide'));
    const report = await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);

    expect(report.docs.prunedDocSections).toBe(1);
    expect(getDocSection(db, ghostId)).toBeUndefined();
    expect(ghostMappings()).toBe(0); // cascaded via the foreign key
    // The renamed heading was ingested as a new section; siblings survived.
    expect(getDocSection(db, docSectionId('docs/guide.md', 'Beta Guide'))).toBeDefined();
    expect(getDocSection(db, docSectionId('docs/guide.md', 'Alpha Guide'))).toBeDefined();
  });

  it('keeps rows for files that fail to parse — a transient error must not mass-delete', async () => {
    writeDoc();
    seedSymbols();
    await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);

    fs.chmodSync(docPath(), 0o000);
    try {
      const report = await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);
      expect(report.docs.failedFiles).toContain('docs/guide.md');
      expect(report.docs.prunedDocSections).toBe(0);
      expect(getDocSection(db, docSectionId('docs/guide.md', 'Alpha Guide'))).toBeDefined();
    } finally {
      fs.chmodSync(docPath(), 0o644);
    }
  });

  it('prunes generated ghosts from parsed files while retaining inline rows', async () => {
    writeDoc();
    seedSymbols();
    await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);
    const genId = docSectionId('docs/guide.md', 'Generated Ghost');
    upsertDocSection(db, { id: genId, file: 'docs/guide.md', anchor: 'Generated Ghost', doc_type: 'generated' });
    const inlineId = docSectionId('docs/guide.md', 'Inline Ghost');
    upsertDocSection(db, { id: inlineId, file: 'docs/guide.md', anchor: 'Inline Ghost', doc_type: 'inline' });

    const report = await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);

    expect(report.docs.prunedDocSections).toBe(1);
    expect(getDocSection(db, genId)).toBeUndefined();
    expect(getDocSection(db, inlineId)).toBeDefined();
  });

  it('prunes ALL standalone rows of a doc that was emptied of sections', async () => {
    writeDoc();
    seedSymbols();
    await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);
    expect(mappingCount()).toBeGreaterThanOrEqual(1);

    // An empty file parses successfully to zero sections — its old rows are ghosts.
    writeDoc('');
    const report = await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);

    expect(report.docs.prunedDocSections).toBe(3); // Alpha Guide, Beta Notes, Gamma Notes
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM doc_sections WHERE file = 'docs/guide.md'").get() as { n: number }).n,
    ).toBe(0);
    expect(mappingCount()).toBe(0);
  });

  it('prunes rows for doc FILES deleted from disk when under a configured doc_dir', async () => {
    writeDoc();
    seedSymbols();
    await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);
    expect(getDocSection(db, docSectionId('docs/guide.md', 'Alpha Guide'))).toBeDefined();

    fs.rmSync(docPath());
    const report = await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);

    expect(report.docs.prunedDocSections).toBe(3);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM doc_sections WHERE file = 'docs/guide.md'").get() as { n: number }).n,
    ).toBe(0);
  });

  it('keeps rows for deleted files OUTSIDE the configured doc_dirs', async () => {
    writeDoc();
    seedSymbols();
    await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);
    // A section tracked back when 'legacy/' was still a configured doc dir —
    // removing a dir from the config must not wipe its rows.
    upsertDocSection(db, {
      id: docSectionId('legacy/old.md', 'Legacy'),
      file: 'legacy/old.md',
      anchor: 'Legacy',
      doc_type: 'standalone',
    });
    fs.rmSync(docPath());

    const report = await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);

    expect(report.docs.prunedDocSections).toBe(3); // guide.md's rows only
    expect(getDocSection(db, docSectionId('legacy/old.md', 'Legacy'))).toBeDefined();
  });

  it('limits pass-1 linking to the changed-symbol subset on incremental scans', async () => {
    writeDoc();
    seedSymbols();

    // Only alpha was (re)scanned — beta stays out of the pass-1 symbol set.
    const report = await runDocsPipeline(db, config, tmpDir, undefined, [ALPHA]);

    expect(report.autoLink.totalMatched).toBeGreaterThanOrEqual(1);
    const linked = db
      .prepare('SELECT DISTINCT symbol_id FROM mappings')
      .all() as Array<{ symbol_id: string }>;
    expect(linked.map((r) => r.symbol_id)).toContain(ALPHA);
  });

  it('treats sections as changed when their file stat fails', async () => {
    writeDoc();
    seedSymbols();

    // The pipeline filter is the only statSync caller seeing the .md path
    // (scanDocs walks with Dirent and stats the directory, not the file).
    const real = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((p: any, ...rest: any[]) => {
      if (String(p).endsWith('guide.md')) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return real(p, ...rest as []);
    }) as typeof fs.statSync);

    const report = await runDocsPipeline(db, config, tmpDir, Date.now(), ALL_IDS);

    // Stat failure → included (correctness over speed): sections ingest even
    // though the doc would be "unchanged" by mtime.
    expect(report.docs.newDocSections).toBeGreaterThanOrEqual(3);
  });

  it('excludes ignored document types from ingest and observation IDs', async () => {
    writeDoc();
    seedSymbols();
    const ignoredConfig: DocRelayConfig = {
      ...config,
      architecture_docs: ['docs'],
      strategies: { ...config.strategies, architecture: 'ignore' },
    };
    const report = await runDocsPipeline(db, ignoredConfig, tmpDir, undefined, ALL_IDS);
    expect(report.docs.newDocSections).toBe(0);
    expect(report.docs.observedIds).toEqual([]);
    expect(report.autoLink.totalMatched).toBe(0);
    expect(db.prepare("SELECT value FROM metadata WHERE key = 'ignored_doc_types'").get()).toEqual({ value: 'architecture' });
  });

  it('reports zeroes and skippedMissing when the docs directory is absent', async () => {
    fs.rmSync(path.join(tmpDir, 'docs'), { recursive: true });
    seedSymbols();

    const report = await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);

    expect(report.docs.totalFiles).toBe(0);
    expect(report.docs.newDocSections).toBe(0);
    expect(report.docs.skippedMissing).toContain('docs');
    expect(report.autoLink.totalMatched).toBe(0);
  });

  it('preserves durable review decisions when both auto-link passes rebuild mappings', async () => {
    writeDoc();
    seedSymbols();
    await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);
    writeBaseline(db, tmpDir);
    const alphaDoc = docSectionId('docs/guide.md', 'Alpha Guide');
    const betaDoc = docSectionId('docs/guide.md', 'Beta Notes');
    docrelayConfirm(db, ALPHA, alphaDoc, 'describes', 'cli', tmpDir);
    docrelayReject(db, BETA, betaDoc, 'describes', 'cli', tmpDir);
    const accepted = compareWithBaseline(db, tmpDir, new Set(ALL_IDS));
    expect(accepted.status).toBe('clean');

    closeAllDbs();
    fs.rmSync(path.join(tmpDir, '.git', 'docrelay.db'), { force: true });
    db = getDb(tmpDir);
    runMigrations(db);
    seedSymbols();
    await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);

    expect(db.prepare('SELECT symbol_id, review_status FROM mappings WHERE doc_id IN (?, ?) ORDER BY symbol_id').all(alphaDoc, betaDoc)).toEqual([
      { symbol_id: ALPHA, review_status: 'confirmed' },
      { symbol_id: BETA, review_status: 'rejected' },
    ]);
    expect(compareWithBaseline(db, tmpDir, new Set(ALL_IDS)).status).toBe('clean');
  });

  it('restores explicit decisions through inline document aliases on a complete scan', async () => {
    writeDoc();
    seedSymbols();
    const oldId = docSectionId('src/alpha.ts', 'inline:oldAlpha');
    const newId = docSectionId('src/alpha.ts', 'inline:alpha');
    upsertDocSection(db, { id: newId, file: 'src/alpha.ts', anchor: 'inline:alpha', doc_type: 'inline' });
    const betaInline = docSectionId('src/beta.ts', 'inline:beta');
    upsertDocSection(db, { id: betaInline, file: 'src/beta.ts', anchor: 'inline:beta', doc_type: 'inline' });
    fs.mkdirSync(path.join(tmpDir, '.docrelay'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.docrelay', 'baseline.json'), JSON.stringify({
      version: 1,
      symbols: [ALPHA, BETA].map((id) => ({ id, signature: 'accepted' })),
      docs: [{ id: oldId, file: 'src/alpha.ts', anchor: 'inline:oldAlpha', content_hash: 'old', doc_type: 'inline' }],
      mappings: [{ symbol_id: ALPHA, doc_id: oldId, rel_type: 'references' }],
      confirmed: [{ symbol_id: ALPHA, doc_id: oldId, rel_type: 'references' }],
      rejected: [{ symbol_id: BETA, doc_id: betaInline, rel_type: 'describes' }],
      aliases: { 'src/alpha.ts#inline:oldAlpha': 'src/alpha.ts#inline:alpha' },
    }));
    db.prepare("INSERT INTO metadata (key, value) VALUES ('last_complete_symbol_ids', ?)").run(JSON.stringify(ALL_IDS));
    db.prepare("INSERT INTO metadata (key, value) VALUES ('last_complete_inline_doc_ids', ?)").run(JSON.stringify([newId, betaInline]));
    await runDocsPipeline(db, config, tmpDir, undefined, ALL_IDS);
    expect(db.prepare('SELECT symbol_id, doc_id, rel_type, review_status FROM mappings WHERE doc_id IN (?, ?) ORDER BY symbol_id').all(newId, betaInline)).toEqual([
      { symbol_id: BETA, doc_id: betaInline, rel_type: 'describes', review_status: 'rejected' },
    ]);
  });

  it('restores an explicit inline decision through a rename alias on a cold scan', async () => {
    writeDoc();
    seedSymbols();
    const oldId = docSectionId('src/alpha.ts', 'inline:oldAlpha');
    const newId = docSectionId('src/alpha.ts', 'inline:alpha');
    fs.mkdirSync(path.join(tmpDir, '.docrelay'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.docrelay', 'baseline.json'), JSON.stringify({
      version: 1,
      symbols: [{ id: ALPHA, signature: 'accepted' }],
      docs: [{ id: oldId, file: 'src/alpha.ts', anchor: 'inline:oldAlpha', content_hash: 'old', doc_type: 'inline' }],
      mappings: [{ symbol_id: ALPHA, doc_id: oldId, rel_type: 'describes' }],
      confirmed: [{ symbol_id: ALPHA, doc_id: oldId, rel_type: 'describes' }],
      aliases: { 'src/alpha.ts#inline:oldAlpha': 'src/alpha.ts#inline:alpha' },
    }));
    upsertDocSection(db, { id: newId, file: 'src/alpha.ts', anchor: 'inline:alpha', doc_type: 'inline' });
    db.prepare("INSERT INTO metadata (key, value) VALUES ('last_complete_symbol_ids', ?)").run(JSON.stringify([ALPHA]));
    db.prepare("INSERT INTO metadata (key, value) VALUES ('last_complete_inline_doc_ids', ?)").run(JSON.stringify([newId]));
    db.prepare("INSERT INTO metadata (key, value) VALUES ('last_complete_standalone_doc_ids', ?)").run('[]');
    await runDocsPipeline(db, config, tmpDir, undefined, [ALPHA]);
    expect(db.prepare('SELECT review_status FROM mappings WHERE symbol_id = ? AND doc_id = ?').get(ALPHA, newId), JSON.stringify(db.prepare('SELECT * FROM mappings').all())).toEqual({ review_status: 'confirmed' });
  });

  it('ignores a malformed inline alias during cold-start decision restoration', async () => {
    writeDoc();
    seedSymbols();
    const oldId = docSectionId('src/alpha.ts', 'inline:oldAlpha');
    fs.mkdirSync(path.join(tmpDir, '.docrelay'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.docrelay', 'baseline.json'), JSON.stringify({
      version: 1, symbols: [{ id: ALPHA, signature: 'accepted' }],
      docs: [{ id: oldId, file: 'src/alpha.ts', anchor: 'inline:oldAlpha', content_hash: 'old', doc_type: 'inline' }],
      mappings: [], rejected: [{ symbol_id: ALPHA, doc_id: oldId, rel_type: 'describes' }],
      aliases: { 'src/alpha.ts#inline:oldAlpha': 'invalid-inline-alias' },
    }));
    db.prepare("INSERT INTO metadata (key, value) VALUES ('last_complete_symbol_ids', ?)").run(JSON.stringify([ALPHA]));
    await runDocsPipeline(db, config, tmpDir, undefined, [ALPHA]);
    expect(db.prepare('SELECT 1 FROM mappings WHERE doc_id = ?').get(oldId)).toBeUndefined();
  });

  it('links nothing when the project has no symbols', async () => {
    writeDoc();

    const report = await runDocsPipeline(db, config, tmpDir, undefined, []);

    expect(report.docs.newDocSections).toBeGreaterThanOrEqual(3);
    expect(report.autoLink.totalMatched).toBe(0);
    expect(mappingCount()).toBe(0);
  });

});

describe('refreshMappingsExportIfPresent', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;
  const exportPath = () => path.join(tmpDir, '.docrelay', 'mappings.json');

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-mapexport-'));
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.docrelay'), { recursive: true });
    db = getDb(tmpDir);
    runMigrations(db);
  });

  afterEach(() => {
    closeAllDbs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does nothing when the export file does not exist (integration not in use)', () => {
    refreshMappingsExportIfPresent(db, tmpDir);
    expect(fs.existsSync(exportPath())).toBe(false);
  });

  it('rewrites an existing export with the current mappings', () => {
    fs.writeFileSync(exportPath(), '[]', 'utf-8');
    const sid = symbolId('typescript', 'src/a.ts::alpha', 'function');
    const did = docSectionId('docs/g.md', 'alpha');
    upsertSymbol(db, { id: sid, name: 'alpha', kind: 'function' });
    upsertDocSection(db, { id: did, file: 'docs/g.md', anchor: 'alpha', doc_type: 'standalone' });
    createMapping(db, { symbol_id: sid, doc_id: did, rel_type: 'describes' });

    refreshMappingsExportIfPresent(db, tmpDir);
    const rows = JSON.parse(fs.readFileSync(exportPath(), 'utf-8')) as Array<{ symbol_name: string; doc_file: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ symbol_name: 'alpha', doc_file: 'docs/g.md' });
  });

  it('warns (never throws) when the export cannot be rewritten', () => {
    // A directory at the export path makes writeFileSync fail with EISDIR.
    fs.mkdirSync(exportPath());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => refreshMappingsExportIfPresent(db, tmpDir)).not.toThrow();
    expect(warn.mock.calls.flat().join(' ')).toContain('could not refresh');
    warn.mockRestore();
  });

  it('runDocsPipeline refreshes the export after linking', async () => {
    fs.mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'docs', 'guide.md'), '# G\n\nThe `alpha()` fn.\n', 'utf-8');
    fs.writeFileSync(exportPath(), '[]', 'utf-8');
    const sid = symbolId('typescript', 'src/a.ts::alpha', 'function');
    upsertSymbol(db, { id: sid, name: 'alpha', kind: 'function' });

    await runDocsPipeline(db, config, tmpDir, undefined, [sid]);
    const rows = JSON.parse(fs.readFileSync(exportPath(), 'utf-8')) as unknown[];
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });
});
