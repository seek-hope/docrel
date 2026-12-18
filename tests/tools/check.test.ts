import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getDb, closeAllDbs } from '../../src/db/connection.js';
import { runMigrations } from '../../src/db/schema.js';
import { upsertDocSection, markDocStale } from '../../src/db/docs.js';
import { docrelayCheck, filterCheckReport, formatCheckMarkdown, formatCheckCI, formatCheckShields } from '../../src/tools/check.js';
import { docSectionId, symbolId } from '../../src/utils/hash.js';
import { upsertSymbol } from '../../src/db/symbols.js';
import { createMapping } from '../../src/db/mappings.js';
import { writeBaseline, BASELINE_RELATIVE_PATH } from '../../src/sync/baseline.js';
import { docrelayConfirm } from '../../src/tools/link.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

describe('docrelayCheck', () => {
  let tmpDir: string;
  let db: ReturnType<typeof getDb>;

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

  it('passes when no stale docs', () => {
    const report = docrelayCheck(db);
    expect(report.passed).toBe(true);
  });

  it('fails when there are stale docs in strict mode', () => {
    const docId = docSectionId('docs/api.md', 'auth');
    upsertDocSection(db, { id: docId, file: 'docs/api.md', anchor: 'auth', doc_type: 'standalone' });
    markDocStale(db, docId);

    const report = docrelayCheck(db);
    expect(report.passed).toBe(false);
    expect(report.staleDocs).toHaveLength(1);
  });

  it('fails closed for a missing baseline and reports an unverified badge', () => {
    const report = docrelayCheck(db, { projectRoot: tmpDir, verify: true });
    expect(report.passed).toBe(false);
    expect(report.verification).toBe('baseline_missing');
    expect(formatCheckMarkdown(report)).toContain('No accepted documentation baseline');
    expect(JSON.parse(formatCheckShields(report)).message).toBe('unverified');
    expect(filterCheckReport(report, 'docs/other.md').passed).toBe(false);
  });

  it('does not turn an invalid baseline into a clean file-filtered result', () => {
    fs.mkdirSync(path.join(tmpDir, '.docrelay'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.docrelay', 'baseline.json'), '{broken');
    const report = docrelayCheck(db, { projectRoot: tmpDir, verify: true });
    expect(report.verification).toBe('baseline_invalid');
    expect(filterCheckReport(report, 'docs/other.md').passed).toBe(false);
    expect(JSON.parse(formatCheckShields(report)).message).toBe('unverified');
  });

  it('accepts a clean reviewed baseline and refuses stale initial state', () => {
    const docId = docSectionId('docs/api.md', 'auth');
    const sid = symbolId('typescript', 'src/a.ts::login', 'function');
    upsertDocSection(db, { id: docId, file: 'docs/api.md', anchor: 'auth', doc_type: 'standalone' });
    upsertSymbol(db, { id: sid, name: 'login', kind: 'function' });
    createMapping(db, { symbol_id: sid, doc_id: docId, rel_type: 'describes', confidence: 1 });
    const accepted = docrelayCheck(db, { projectRoot: tmpDir, verify: true, accept: true, observedIds: new Set([sid]), observedDocIds: new Set([docId]) });
    expect(accepted.passed).toBe(true);
    expect(accepted.verification).toBe('verified');
    expect(fs.existsSync(path.join(tmpDir, BASELINE_RELATIVE_PATH))).toBe(true);
    markDocStale(db, docId);
    const refused = docrelayCheck(db, { projectRoot: tmpDir, verify: true, accept: true });
    expect(refused.passed).toBe(false);
    expect(refused.summary).toContain('Review code-to-doc mappings');
  });

  it('restores accepted mappings needed to synchronize fresh code drift', () => {
    const docId = docSectionId('docs/api.md', 'auth');
    const sid = symbolId('typescript', 'src/a.ts::login', 'function');
    upsertDocSection(db, { id: docId, file: 'docs/api.md', anchor: 'auth', doc_type: 'standalone', content_hash: 'old' });
    upsertSymbol(db, { id: sid, name: 'login', kind: 'function', signature: 'old', body_hash: 'body' });
    createMapping(db, { symbol_id: sid, doc_id: docId, rel_type: 'describes', confidence: 1 });
    writeBaseline(db, tmpDir);
    db.prepare('DELETE FROM mappings').run();
    db.prepare('UPDATE symbols SET signature = ? WHERE id = ?').run('new', sid);
    const report = docrelayCheck(db, { projectRoot: tmpDir, verify: true, observedIds: new Set([sid]), observedDocIds: new Set([docId]) });
    expect(report.passed).toBe(false);
    expect(report.drift?.some((row) => row.kind === 'code_changed')).toBe(true);
    expect(db.prepare('SELECT confidence FROM mappings WHERE symbol_id = ? AND doc_id = ?').get(sid, docId)).toEqual({ confidence: 1 });
    expect(filterCheckReport(report, 'docs/api.md').passed).toBe(false);
    expect(filterCheckReport(report, 'docs/other.md').passed).toBe(true);
    expect(filterCheckReport(report, 'docs/other.md').globalPassed).toBe(false);
  });

  it('rejects accepting an existing baseline while observed drift remains', () => {
    const docId = docSectionId('docs/api.md', 'auth');
    const sid = symbolId('typescript', 'src/a.ts::login', 'function');
    upsertDocSection(db, { id: docId, file: 'docs/api.md', anchor: 'auth', doc_type: 'standalone' });
    upsertSymbol(db, { id: sid, name: 'login', kind: 'function', signature: 'old' });
    createMapping(db, { symbol_id: sid, doc_id: docId, rel_type: 'describes', confidence: 1 });
    writeBaseline(db, tmpDir);
    db.prepare('UPDATE symbols SET signature = ? WHERE id = ?').run('new', sid);
    const result = docrelayCheck(db, { projectRoot: tmpDir, verify: true, accept: true, observedIds: new Set([sid]), observedDocIds: new Set([docId]) });
    expect(result.passed).toBe(false);
    expect(result.summary).toContain('require review before');
    expect(readBaselineSignature()).toBe('old');
  });

  function readBaselineSignature(): string {
    const baseline = JSON.parse(fs.readFileSync(path.join(tmpDir, BASELINE_RELATIVE_PATH), 'utf-8')) as { symbols: Array<{ signature: string }> };
    return baseline.symbols[0].signature;
  }

  it('scopes a rejected mapping exemption to that relationship only', () => {
    const docId = docSectionId('docs/api.md', 'auth');
    upsertDocSection(db, { id: docId, file: 'docs/api.md', anchor: 'auth', doc_type: 'standalone' });
    db.prepare("INSERT INTO symbols (id, name, kind, signature) VALUES ('s1', 'one', 'function', 'sig'), ('s2', 'two', 'function', 'sig')").run();
    db.prepare("INSERT INTO mappings (symbol_id, doc_id, rel_type, review_status, confidence) VALUES ('s1', ?, 'describes', 'rejected', 1), ('s2', ?, 'describes', 'auto', 1)").run(docId, docId);
    const baseline = { version: 1, symbols: [{ id: 's1', signature: 'sig' }, { id: 's2', signature: 'sig' }], docs: [{ id: docId, file: 'docs/api.md', anchor: 'auth', content_hash: 'hash', doc_type: 'standalone' }], mappings: [{ symbol_id: 's1', doc_id: docId, rel_type: 'describes' }, { symbol_id: 's2', doc_id: docId, rel_type: 'describes' }] };
    fs.mkdirSync(path.join(tmpDir, '.docrelay'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.docrelay', 'baseline.json'), JSON.stringify(baseline));
    const report = docrelayCheck(db, { projectRoot: tmpDir, verify: true });
    expect(report.passed).toBe(false);
    expect(report.drift?.some((row) => row.docId === docId)).toBe(true);
  });

  it('reports empty-anchor stale documentation and verifies newly confirmed mappings', () => {
    const docId = docSectionId('docs/api.md', '');
    const sid = symbolId('typescript', 'src/a.ts::login', 'function');
    upsertSymbol(db, { id: sid, name: 'login', kind: 'function' });
    upsertDocSection(db, { id: docId, file: 'docs/api.md', anchor: '', doc_type: 'standalone' });
    createMapping(db, { symbol_id: sid, doc_id: docId, rel_type: 'describes', confidence: 1 });
    markDocStale(db, docId);
    const report = docrelayCheck(db);
    expect(formatCheckMarkdown(report)).toContain('### docs/api.md');
    expect(formatCheckCI(report)).toContain('Documentation is stale');
    db.prepare("UPDATE doc_sections SET status = 'in_sync' WHERE id = ?").run(docId);
    writeBaseline(db, tmpDir);
    docrelayConfirm(db, sid, docId, 'describes', 'cli', tmpDir);
    const accepted = docrelayCheck(db, { projectRoot: tmpDir, verify: true, accept: true });
    expect(accepted.passed).toBe(true);
    expect(filterCheckReport(accepted, 'docs/other.md').passed).toBe(true);
  });

  it('reports duplicate drift rows once and ignores configured document types', () => {
    const docId = docSectionId('docs/api.md', 'auth');
    const sid = symbolId('typescript', 'src/a.ts::login', 'function');
    upsertSymbol(db, { id: sid, name: 'login', kind: 'function' });
    upsertDocSection(db, { id: docId, file: 'docs/api.md', anchor: 'auth', doc_type: 'architecture', status: 'stale' });
    createMapping(db, { symbol_id: sid, doc_id: docId, rel_type: 'describes', confidence: 1 });
    db.prepare("INSERT INTO metadata (key, value) VALUES ('ignored_doc_types', 'architecture')").run();
    expect(docrelayCheck(db).passed).toBe(true);
    expect(writeBaseline(db, tmpDir).docs).toEqual([]);
  });

  describe('formatCheckMarkdown', () => {
    it('outputs all-clear message when no stale docs', () => {
      const report = { passed: true, staleDocs: [], summary: 'All documentation is in sync.' };
      const md = formatCheckMarkdown(report);
      expect(md).toContain('## DocRelay Check');
      expect(md).toContain('All documentation is in sync.');
    });

    it('outputs error message when report has error', () => {
      const report = { passed: false, staleDocs: [], summary: '', error: 'Database error' };
      const md = formatCheckMarkdown(report);
      expect(md).toContain('**Error:** Database error');
    });

    it('lists stale docs with details', () => {
      const report = {
        passed: false,
        staleDocs: [{
          id: 'd1',
          file: 'docs/api.md',
          anchor: 'auth',
          doc_type: 'standalone',
          status: 'stale',
          linkedSymbols: ['sym1', 'sym2'],
        }],
        summary: '1 stale',
      };
      const md = formatCheckMarkdown(report);
      expect(md).toContain('### docs/api.md#auth');
      expect(md).toContain('**Status:** stale');
      expect(md).toContain('**Linked symbols:** sym1, sym2');
    });

    it('handles empty anchor gracefully', () => {
      const report = {
        passed: false,
        staleDocs: [{
          id: 'd1',
          file: 'README.md',
          anchor: '',
          doc_type: 'standalone',
          status: 'stale',
          linkedSymbols: [],
        }],
        summary: '1 stale',
      };
      const md = formatCheckMarkdown(report);
      expect(md).toContain('### README.md');
      expect(md).not.toContain('README.md#');
    });
  });

  describe('formatCheckCI', () => {
    it('outputs no annotations when no stale docs', () => {
      const report = { passed: true, staleDocs: [], summary: 'All documentation is in sync.' };
      const ci = formatCheckCI(report);
      expect(ci).not.toContain('::warning');
      expect(ci).not.toContain('::error');
    });

    it('outputs warning annotation for each stale doc', () => {
      const report = {
        passed: true,
        staleDocs: [{
          id: 'd1',
          file: 'docs/api.md',
          anchor: 'auth',
          doc_type: 'standalone',
          status: 'stale',
          linkedSymbols: [],
        }],
        summary: '1 stale',
      };
      const ci = formatCheckCI(report);
      expect(ci).toContain('::warning file=docs/api.md');
      expect(ci).toContain('has stale documentation');
    });

    it('outputs error annotation when passed is false', () => {
      const report = {
        passed: false,
        staleDocs: [{
          id: 'd1',
          file: 'docs/api.md',
          anchor: 'auth',
          doc_type: 'standalone',
          status: 'stale',
          linkedSymbols: [],
        }],
        summary: '1 stale',
      };
      const ci = formatCheckCI(report);
      expect(ci).toContain('::error');
      expect(ci).toContain('Documentation is out of sync with code');
    });

    it('escapes commas in file paths', () => {
      const report = {
        passed: true,
        staleDocs: [{
          id: 'd1',
          file: 'docs/a,b.md',
          anchor: 'intro',
          doc_type: 'standalone',
          status: 'stale',
          linkedSymbols: [],
        }],
        summary: '1 stale',
      };
      const ci = formatCheckCI(report);
      expect(ci).toContain('file=docs/a%2Cb.md');
    });
  });

  describe('formatCheckShields', () => {
    it('reports brightgreen "in sync" when no docs are stale', () => {
      const report = { passed: true, staleDocs: [], summary: 'All documentation is in sync.' };
      const payload = JSON.parse(formatCheckShields(report)) as Record<string, unknown>;
      expect(payload).toEqual({ schemaVersion: 1, label: 'docs', message: 'in sync', color: 'brightgreen' });
    });

    it('reports the stale count in red when docs are stale', () => {
      const mkStale = (id: string) => ({
        id, file: 'docs/api.md', anchor: 'auth', doc_type: 'standalone', status: 'stale', linkedSymbols: [],
      });
      const report = { passed: false, staleDocs: [mkStale('d1'), mkStale('d2'), mkStale('d3')], summary: '3 stale' };
      const payload = JSON.parse(formatCheckShields(report)) as Record<string, unknown>;
      expect(payload.message).toBe('3 stale');
      expect(payload.color).toBe('red');
    });

    it('emits compact single-line JSON parseable by shields.io', () => {
      const report = { passed: true, staleDocs: [], summary: 'ok' };
      const out = formatCheckShields(report);
      expect(out).not.toContain('\n');
      expect(() => JSON.parse(out)).not.toThrow();
    });
  });
});
