// Tests for the codegraph index-backed extractor. Fixtures build a real
// .codegraph/codegraph.db (minimal nodes-table schema — the extractor only
// reads stable core columns) plus the referenced source files on disk.
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';
import { CodegraphExtractor, normalizeCodegraphKind } from '../../src/extractors/codegraph.js';
import { BuiltinExtractor } from '../../src/extractors/builtin.js';
import type { CodegraphClient } from '../../src/codegraph/client.js';

interface NodeSpec {
  kind: string;
  name: string;
  file: string;
  line: number;
  language?: string;
  signature?: string;
}

const tmpDirs: string[] = [];

function fakeClient(available = true) {
  const isAvailable = vi.fn().mockResolvedValue(available);
  return { client: { isAvailable } as unknown as CodegraphClient, isAvailable };
}

/** Create a project dir with source files and a codegraph index DB. */
function makeProject(files: Record<string, string>, nodes: NodeSpec[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-cgext-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  fs.mkdirSync(path.join(dir, '.codegraph'), { recursive: true });
  const cg = new Database(path.join(dir, '.codegraph', 'codegraph.db'));
  cg.exec(`CREATE TABLE nodes (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
    file_path TEXT NOT NULL, language TEXT NOT NULL,
    start_line INTEGER NOT NULL, signature TEXT)`);
  const ins = cg.prepare(
    'INSERT INTO nodes (id, kind, name, file_path, language, start_line, signature) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  nodes.forEach((n, i) => {
    ins.run(`n${i}`, n.kind, n.name, n.file, n.language ?? '', n.line, n.signature ?? null);
  });
  cg.close();
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('CodegraphExtractor (index enumeration)', () => {
  it('normalizes future index kinds defensively', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(normalizeCodegraphKind('quantum')).toBe('function');
    expect(normalizeCodegraphKind('function', 'export const helper = factory();')).toBe('variable');
    expect(normalizeCodegraphKind('function', 'export const helper = (value: number) => value;')).toBe('function');
    expect(normalizeCodegraphKind('method')).toBe('function');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unknown symbol kind'));
  });

  it('enumerates index nodes with signatures byte-identical to the builtin extractor', async () => {
    const source = [
      '/** Logs a user in. */',                                    // 1
      'export function login(',                                    // 2
      '  username: string,',                                       // 3
      '  password: string,',                                       // 4
      '): boolean {',                                              // 5
      '  return username.length > 0 && password.length > 0;',      // 6
      '}',                                                         // 7
      '',                                                          // 8
      'export const MAX_ATTEMPTS = 3;',                            // 9
      '',                                                          // 10
    ].join('\n');
    const root = makeProject({ 'src/auth.ts': source }, [
      { kind: 'function', name: 'login', file: 'src/auth.ts', line: 2, language: 'typescript' },
      { kind: 'constant', name: 'MAX_ATTEMPTS', file: 'src/auth.ts', line: 9, language: 'typescript' },
      // Non-symbol kinds exist in real indexes and must be excluded:
      { kind: 'field', name: 'bodytext', file: 'src/auth.ts', line: 6, language: 'typescript' },
      { kind: 'import', name: 'fs', file: 'src/auth.ts', line: 1, language: 'typescript' },
      { kind: 'file', name: 'auth.ts', file: 'src/auth.ts', line: 1, language: 'typescript' },
      { kind: 'property', name: 'inner', file: 'src/auth.ts', line: 3, language: 'typescript' },
    ]);
    const { client } = fakeClient();

    const out = await new CodegraphExtractor(client).extract('src', root);
    const builtin = await new BuiltinExtractor().extract('src', root);

    // Same symbols, same order, byte-identical signature capture — switching
    // extractors must not register as a repository-wide signature change.
    expect(out).toEqual(builtin);
    expect(out.map((s) => [s.name, s.kind])).toEqual([
      ['login', 'function'],
      ['MAX_ATTEMPTS', 'variable'],
    ]);
    expect(out[0].docstring).toContain('Logs a user in.');
    expect(out[0].signature).toContain('password: string');
  });

  it('uses the builtin identity for declarations represented by the index', async () => {
    const source = 'export const settings = {\n  retries: 2,\n};\n\nexport const add = (x: number) => x + 1;\n\nexport type Id = string;\n';
    const root = makeProject({ 'src/a.ts': source }, [
      { kind: 'constant', name: 'settings', file: 'src/a.ts', line: 1 },
      { kind: 'function', name: 'add', file: 'src/a.ts', line: 5 },
      { kind: 'type_alias', name: 'Id', file: 'src/a.ts', line: 7 },
    ]);
    const out = await new CodegraphExtractor(fakeClient().client).extract('src', root);
    const builtin = await new BuiltinExtractor().extract('src', root);
    expect(out).toEqual(builtin);
  });

  it('filters unsupported index kinds and warns about their shape', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cls = [
      'export class Widget {',   // 1
      '  render(): void {}',     // 2
      '}',                       // 3
      'export type Id = string;',// 4
      'export const q = 1;',     // 5
      '',
    ].join('\n');
    const root = makeProject({ 'src/w.ts': cls }, [
      { kind: 'class', name: 'Widget', file: 'src/w.ts', line: 1, language: 'typescript' },
      { kind: 'method', name: 'render', file: 'src/w.ts', line: 2, language: 'typescript' },
      { kind: 'type_alias', name: 'Id', file: 'src/w.ts', line: 4, language: 'typescript' },
      { kind: 'quantum', name: 'q', file: 'src/w.ts', line: 5, language: 'typescript' },
    ]);
    const out = await new CodegraphExtractor(fakeClient().client).extract('src', root);
    expect(out.map((s) => s.kind)).toEqual(['class', 'type']);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('restricts enumeration to the requested directory; "." covers the whole repo', async () => {
    const src = 'export function a(): void {}\n';
    const root = makeProject({ 'src/a.ts': src, 'lib/b.ts': 'export function b(): void {}\n' }, [
      { kind: 'function', name: 'a', file: 'src/a.ts', line: 1, language: 'typescript' },
      { kind: 'function', name: 'b', file: 'lib/b.ts', line: 1, language: 'typescript' },
    ]);
    const ex = new CodegraphExtractor(fakeClient().client);
    expect((await ex.extract('src', root)).map((s) => s.name)).toEqual(['a']);
    expect((await ex.extract('.', root)).map((s) => s.name)).toEqual(['b', 'a']); // file_path order
  });

  it('normalizes ./ code-directory prefixes', async () => {
    const root = makeProject({ 'lib/a.ts': 'export function a(): void {}\n' }, [
      { kind: 'function', name: 'a', file: 'lib/a.ts', line: 1, language: 'typescript' },
    ]);
    const ex = new CodegraphExtractor(fakeClient().client);
    expect((await ex.extract('./lib', root)).map((s) => s.name)).toEqual(['a']);
    expect(ex.lastExtractionComplete).toBe(true);
  });

  it('falls back to extension-based language detection when the row has no language', async () => {
    const root = makeProject({ 'src/x.cs': 'class C {}\n' }, [
      { kind: 'class', name: 'C', file: 'src/x.cs', line: 1 },
    ]);
    const out = await new CodegraphExtractor(fakeClient().client).extract('src', root);
    expect(out[0].language).toBe('csharp');
  });

  it('falls back to extension-based language detection for unknown extensions', async () => {
    const root = makeProject({ 'src/x.unknown': 'class C {}\n' }, [
      { kind: 'class', name: 'C', file: 'src/x.unknown', line: 1 },
    ]);
    const out = await new CodegraphExtractor(fakeClient().client).extract('src', root);
    expect(out[0].language).toBe('unknown');
  });

  it('handles mixed const and function nodes at the same source line', async () => {
    const source = 'export const f = (x: number) => x + 1;\n';
    const root = makeProject({ 'src/a.ts': source }, [
      { kind: 'constant', name: 'f', file: 'src/a.ts', line: 1 },
      { kind: 'function', name: 'f', file: 'src/a.ts', line: 1 },
    ]);
    const out = await new CodegraphExtractor(fakeClient().client).extract('src', root);
    expect(out).toHaveLength(2);
    expect(out.every((symbol) => symbol.kind === 'function')).toBe(true);
  });

  it('reports an unreadable or invalid index as an actionable error', async () => {
    const root = makeProject({ 'src/a.ts': 'export function a(): void {}\n' }, [
      { kind: 'function', name: 'a', file: 'src/a.ts', line: 1 },
    ]);
    fs.writeFileSync(path.join(root, '.codegraph', 'codegraph.db'), 'not a sqlite database');
    await expect(new CodegraphExtractor(fakeClient().client).extract('src', root)).rejects.toThrow('unrecognized schema');
  });

  it('reports a missing source index table as an actionable schema error', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-cgext-'));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, '.codegraph'), { recursive: true });
    const index = new Database(path.join(root, '.codegraph', 'codegraph.db'));
    index.exec('CREATE TABLE unrelated (id TEXT)');
    index.close();
    await expect(new CodegraphExtractor(fakeClient().client).extract('src', root)).rejects.toThrow('unrecognized schema');
  });

  it('reports an unreadable index file at open time', async () => {
    const root = makeProject({ 'src/a.ts': 'export function a(): void {}\n' }, []);
    fs.chmodSync(path.join(root, '.codegraph', 'codegraph.db'), 0o000);
    try {
      await expect(new CodegraphExtractor(fakeClient().client).extract('src', root)).rejects.toThrow('codegraph index');
    } finally {
      fs.chmodSync(path.join(root, '.codegraph', 'codegraph.db'), 0o600);
    }
  });

  it('reports incomplete extraction when indexed source is a directory or read fails', async () => {
    const root = makeProject({ 'src/placeholder.ts': 'export function a(): void {}\n' }, [
      { kind: 'function', name: 'a', file: 'src/a.ts', line: 1 },
    ]);
    fs.mkdirSync(path.join(root, 'src', 'a.ts'));
    const extractor = new CodegraphExtractor(fakeClient().client);
    await extractor.extract('src', root);
    expect(extractor.lastExtractionComplete).toBe(false);
    const real = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((filePath, flags, mode) => {
      if (String(filePath).endsWith('a.ts')) throw new Error('EIO');
      return real(filePath, flags, mode);
    });
    await extractor.extract('src', root);
    expect(extractor.lastExtractionComplete).toBe(false);
  });

  it('returns an empty complete scan for a directory with no indexed symbols', async () => {
    const root = makeProject({ 'src/a.ts': 'export function a(): void {}\n' }, [
      { kind: 'function', name: 'a', file: 'src/a.ts', line: 1 },
    ]);
    const extractor = new CodegraphExtractor(fakeClient().client);
    expect(await extractor.extract('lib', root)).toEqual([]);
    expect(extractor.lastExtractionComplete).toBe(true);
  });

  it('throws an actionable error when the index is missing', async () => {
    const root = makeProject({ 'src/a.ts': 'export function a(): void {}\n' }, []);
    fs.rmSync(path.join(root, '.codegraph', 'codegraph.db'));
    await expect(new CodegraphExtractor(fakeClient().client).extract('src', root))
      .rejects.toThrow('codegraph init');
  });

  it('reports incomplete extraction for oversized or overlong indexed source files', async () => {
    const large = makeProject({ 'src/large.ts': 'export function large(): void {}\n' }, [
      { kind: 'function', name: 'large', file: 'src/large.ts', line: 1 },
    ]);
    fs.truncateSync(path.join(large, 'src/large.ts'), 11 * 1024 * 1024);
    const extractor = new CodegraphExtractor(fakeClient().client);
    expect(await extractor.extract('src', large)).toEqual([]);
    expect(extractor.lastExtractionComplete).toBe(false);
    const long = makeProject({ 'src/long.ts': 'export function long(): void {}\n' + '\n'.repeat(100_001) }, [
      { kind: 'function', name: 'long', file: 'src/long.ts', line: 1 },
    ]);
    expect(await extractor.extract('src', long)).toEqual([]);
    expect(extractor.lastExtractionComplete).toBe(false);
  });

  it('throws an actionable error when the index has no nodes table', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-cgext-'));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, '.codegraph'), { recursive: true });
    new Database(path.join(root, '.codegraph', 'codegraph.db')).close(); // valid DB, no schema
    await expect(new CodegraphExtractor(fakeClient().client).extract('src', root))
      .rejects.toThrow('unrecognized schema');
  });

  it('skips nodes whose source file vanished (stale index) and keeps the rest', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const root = makeProject({ 'src/a.ts': 'export function a(): void {}\n' }, [
      { kind: 'function', name: 'a', file: 'src/a.ts', line: 1, language: 'typescript' },
      { kind: 'function', name: 'ghost', file: 'src/gone.ts', line: 1, language: 'typescript' },
    ]);
    const out = await new CodegraphExtractor(fakeClient().client).extract('src', root);
    expect(out.map((s) => s.name)).toEqual(['a']);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('src/gone.ts'));
  });

  it('uses the index signature fragment for out-of-range start lines instead of throwing', async () => {
    const root = makeProject({ 'src/a.ts': 'export function a(): void {}\n' }, [
      { kind: 'function', name: 'a', file: 'src/a.ts', line: 999, language: 'typescript', signature: '(): void' },
    ]);
    const out = await new CodegraphExtractor(fakeClient().client).extract('src', root);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ name: 'a', line: 999, signature: '(): void' });
    expect(out[0]).not.toHaveProperty('raw_signature');
  });

  it('propagates incomplete bodies to extraction completeness and accepts long signatures', async () => {
    const long = ['/** Long signature. */', 'export function long(', ...Array.from({ length: 12 }, (_, i) => `  p${i}: number,`), ') {', '  return p1;', '}'].join('\n');
    const truncated = makeProject({ 'src/long.ts': long }, [
      { kind: 'function', name: 'long', file: 'src/long.ts', line: 2, language: 'typescript' },
    ]);
    const extractor = new CodegraphExtractor(fakeClient().client);
    await extractor.extract('src', truncated);
    expect(extractor.lastExtractionComplete).toBe(true);

    const unterminated = makeProject({ 'src/body.ts': 'export function broken(): void {\n  return 1;\n' }, [
      { kind: 'function', name: 'broken', file: 'src/body.ts', line: 1, language: 'typescript' },
    ]);
    const bodyExtractor = new CodegraphExtractor(fakeClient().client);
    await bodyExtractor.extract('src', unterminated);
    expect(bodyExtractor.lastExtractionComplete).toBe(false);
  });

  it('captures expression bodies and long interface declarations identically to builtin', async () => {
    const source = 'export const run = (\n  value: number\n) => [\n  1,\n  2\n];\n\nexport interface Long {\n  a: string;\n  b: number;\n  c: boolean;\n  d: string;\n  e: number;\n  f: boolean;\n  g: string;\n  h: number;\n  i: boolean;\n  j: string;\n}\n';
    const root = makeProject({ 'src/a.ts': source }, [
      { kind: 'function', name: 'run', file: 'src/a.ts', line: 1, language: 'typescript' },
      { kind: 'interface', name: 'Long', file: 'src/a.ts', line: 8, language: 'typescript' },
    ]);
    const ex = new CodegraphExtractor(fakeClient().client);
    const out = await ex.extract('src', root);
    expect(out[0].body).toBe('[1,2]');
    expect(out[1].signature).toContain('j: string;');
    expect(ex.lastExtractionComplete).toBe(true);
  });

  it('delegates availability to the client', async () => {
    const { client, isAvailable } = fakeClient(false);
    expect(await new CodegraphExtractor(client).isAvailable()).toBe(false);
    expect(isAvailable).toHaveBeenCalledTimes(1);
  });
});
