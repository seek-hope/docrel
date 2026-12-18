import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';

const cli = path.resolve('dist/cli.js');
const cliSource = path.resolve('dist/cli.js');

describe('real CLI durable baseline workflow', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-real-'));
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(root, '.docrelay'), { recursive: true });
    fs.writeFileSync(path.join(root, '.docrelay', 'config.yaml'), [
      'version: 1', 'project: real', 'doc_dirs: [docs]', 'code_dirs: [src]',
      'strategies: { inline: auto_update, standalone: auto_update, generated: auto_update, architecture: mark_stale }',
      'codegraph: { command: missing-codegraph }', '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Authenticates a user. */\nexport function login(user: string): boolean {\n  return user.length > 0;\n}\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# login\n\n`login(user: string): boolean` authenticates a user.\n');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function run(args: string[]): { status: number; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: root, encoding: 'utf-8',
      env: { ...process.env, DOCRELAY_PROJECT_ROOT: root, DOCRELAY_NO_UPDATE_CHECK: '1' },
    });
    return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
  }

  it('rejects mapping review and synchronization after a rejected relationship is rebuilt', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'login.ts'), 'export function login(user: string): boolean {\n  return user.length > 0;\n}\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    expect(run(['reject', '--symbol', 'login', '--doc', 'docs/api.md#login']).status).toBe(0);
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    fs.rmSync(path.join(root, '.git', 'docrelay.db-wal'), { force: true });
    fs.rmSync(path.join(root, '.git', 'docrelay.db-shm'), { force: true });
    expect(run(['check', '--strict', '--fresh']).status).toBe(0);
    let db = new Database(path.join(root, '.git', 'docrelay.db'), { readonly: true });
    expect(db.prepare("SELECT review_status FROM mappings WHERE doc_id != ? AND review_status = 'rejected'").get('missing')).toBeTruthy();
    db.close();
    const review = run(['review', '--format', 'json']);
    expect(review.stdout).not.toContain('"docFile": "docs/api.md"');
    fs.writeFileSync(path.join(root, 'src', 'login.ts'), 'export function login(user: string): boolean {\n  return user.length > 5;\n}\n');
    expect(run(['scan']).status).toBe(0);
    db = new Database(path.join(root, '.git', 'docrelay.db'), { readonly: true });
    expect(db.prepare("SELECT status FROM doc_sections WHERE file = 'docs/api.md' AND anchor = 'login'").get()).toEqual({ status: 'in_sync' });
    db.close();
    const sync = run(['sync', '--symbol', 'login']);
    expect(sync.stdout).not.toContain('"docs/api.md"');
    expect(run(['check', '--strict', '--fresh']).status).toBe(0);
  });

  it('restores a confirmed weak mapping after database deletion', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'login.ts'), 'export function login(user: string): boolean {\n  return user.length > 0;\n}\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# loginhandler\n\nA reviewed weakly matched login section.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    {
      const writable = new Database(path.join(root, '.git', 'docrelay.db'));
      const row = writable.prepare("SELECT review_status, confidence FROM mappings WHERE review_status = 'auto'").get() as { review_status: string; confidence: number };
      expect(row.confidence).toBeLessThan(0.7);
      writable.close();
    }
    const confirmation = run(['confirm', '--symbol', 'login', '--doc', 'docs/api.md#loginhandler']);
    expect(confirmation.status, confirmation.stdout + confirmation.stderr).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    fs.rmSync(path.join(root, '.git', 'docrelay.db-wal'), { force: true });
    fs.rmSync(path.join(root, '.git', 'docrelay.db-shm'), { force: true });
    expect(run(['check', '--strict', '--fresh']).status).toBe(0);
    const db = new Database(path.join(root, '.git', 'docrelay.db'), { readonly: true });
    expect(db.prepare("SELECT review_status, confidence FROM mappings WHERE rel_type = 'describes'").get()).toMatchObject({ review_status: 'confirmed' });
    db.close();
    expect(JSON.parse(run(['status']).stdout)).toMatchObject({ stronglyLinkedSymbols: 1, monitoredDocs: 1 });
    fs.writeFileSync(path.join(root, 'src', 'login.ts'), 'export function login(user: string): boolean {\n  return user.length > 5;\n}\n');
    expect(run(['scan']).status).toBe(0);
    expect(JSON.parse(run(['status']).stdout).staleDocs).toBe(1);
    expect(JSON.parse(run(['sync', '--all-stale']).stdout).totalStale).toBe(1);
  });

  it('preserves rejected and confirmed decisions after a plain scan rebuild', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'login.ts'), 'export function login(user: string): boolean {\n  return user.length > 0;\n}\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    expect(run(['reject', '--symbol', 'login', '--doc', 'docs/api.md#login']).status).toBe(0);
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    fs.rmSync(path.join(root, '.git', 'docrelay.db-wal'), { force: true });
    fs.rmSync(path.join(root, '.git', 'docrelay.db-shm'), { force: true });
    expect(run(['scan']).status).toBe(0);
    const db = new Database(path.join(root, '.git', 'docrelay.db'), { readonly: true });
    expect(db.prepare("SELECT review_status FROM mappings WHERE doc_id IN (SELECT id FROM doc_sections WHERE file = 'docs/api.md')").get()).toEqual({ review_status: 'rejected' });
    db.close();
    expect(run(['review', '--format', 'json']).stdout).not.toContain('"docFile": "docs/api.md"');
    expect(run(['sync', '--symbol', 'login']).stdout).not.toContain('"docs/api.md"');
  });

  it('recreates a manually confirmed mapping after deleting the local database', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'login.ts'), 'export function login(user: string): boolean { return user.length > 0; }\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# Unrelated heading\n\nManual documentation does not mention the symbol.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    expect(run(['link', 'create', '--symbol', 'login', '--doc', 'docs/api.md#Unrelated heading']).status).toBe(0);
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path.join(root, '.git', `docrelay.db${suffix}`), { force: true });
    expect(run(['scan']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'login.ts'), 'export function login(user: string): boolean { return user.length > 5; }\n');
    expect(run(['scan']).status).toBe(0);
    const db = new Database(path.join(root, '.git', 'docrelay.db'), { readonly: true });
    expect(db.prepare('SELECT review_status FROM mappings WHERE doc_id = (SELECT id FROM doc_sections WHERE file = \'docs/api.md\')').get()).toEqual({ review_status: 'confirmed' });
    expect(db.prepare('SELECT status FROM doc_sections WHERE file = \'docs/api.md\'').get()).toEqual({ status: 'stale' });
    db.close();
  });

  it('keeps real drift stale during plain scans and reconciles stale history after review', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Authenticates a user. */\nexport function login(user: string): boolean {\n  return user.length > 10;\n}\n');
    expect(run(['scan']).status).toBe(0);
    expect(JSON.parse(run(['status']).stdout).staleDocs).toBeGreaterThan(0);
    expect(run(['ack', '--all']).status).toBe(0);
    expect(run(['scan']).status).toBe(0);
    expect(JSON.parse(run(['status']).stdout).staleDocs).toBe(0);
    expect(run(['check', '--strict', '--fresh']).status).toBe(0);
  });

  it('reproduces drift after deleting local DB and resolves it through ack', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    const baseline = fs.readFileSync(path.join(root, '.docrelay', 'baseline.json'), 'utf-8');
    const before = JSON.parse(baseline) as { symbols: Array<{ id: string }> };
    expect(before.symbols.length).toBeGreaterThan(0);

    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Authenticates a user. */\nexport function login(user: string): boolean {\n  return user.length > 5;\n}\n');
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    const failed = run(['check', '--strict', '--fresh']);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain('code_changed');

    expect(run(['sync', '--all-stale']).status).toBe(0);
    expect(run(['ack', '--doc', 'docs/api.md#login']).status).toBe(0);
    expect(run(['ack', '--doc', 'src/auth.ts#inline:login']).status).toBe(0);
    const clean = run(['check', '--strict', '--fresh']);
    expect(clean.status, clean.stdout + clean.stderr).toBe(0);

    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Authenticates a user. */\nexport function authenticate(user: string): boolean {\n  return user.length > 5;\n}\n');
    expect(run(['scan']).status).toBe(0);
    const db = new Database(path.join(root, '.git', 'docrelay.db'), { readonly: true });
    const alias = db.prepare('SELECT old_id, symbol_id FROM symbol_aliases').get() as { old_id: string; symbol_id: string };
    db.close();
    expect(alias).toBeTruthy();
    expect(run(['diff', alias.old_id]).status).toBe(0);
    expect(run(['sync', '--all-stale']).status).toBe(0);
    expect(run(['ack', '--doc', 'docs/api.md#login']).status).toBe(0);
    expect(run(['ack', '--doc', 'src/auth.ts#inline:authenticate']).status).toBe(0);
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    const replay = run(['check', '--strict', '--fresh']);
    expect(replay.status, replay.stdout + replay.stderr).toBe(0);
  });

  it('detects source deletion before GC and can explicitly accept the removal', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    const failed = run(['check', '--strict', '--fresh']);
    expect(failed.status, failed.stdout + failed.stderr).toBe(1);
    expect(failed.stdout).toContain('code_removed');
    expect(run(['ack', '--doc', 'docs/api.md#login']).status).toBe(0);
    const removed = run(['ack', '--removed', 'src/auth.ts#inline:login']);
    expect(removed.status, removed.stdout + removed.stderr).toBe(0);
    const afterRemoval = JSON.parse(fs.readFileSync(path.join(root, '.docrelay', 'baseline.json'), 'utf-8'));
    expect(afterRemoval.docs.map((row: { anchor: string }) => row.anchor)).not.toContain('inline:login');
    expect(afterRemoval.mappings).toHaveLength(0);
    const accepted = run(['check', '--strict', '--fresh']);
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
  });

  it('detects and accepts standalone documentation removal explicitly', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.rmSync(path.join(root, 'docs', 'api.md'));
    const failed = run(['check', '--strict', '--fresh']);
    expect(failed.status, failed.stdout + failed.stderr).toBe(1);
    expect(failed.stdout).toContain('doc_removed');
    expect(run(['ack', '--removed', 'docs/api.md#login']).status).toBe(0);
    const accepted = run(['check', '--strict', '--fresh']);
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
  });

  it('does not resurrect rejected mappings in a fresh checkout', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    expect(run(['reject', '--symbol', 'login', '--doc', 'docs/api.md#login']).status).toBe(0);
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    const replay = run(['check', '--strict', '--fresh']);
    expect(replay.status, replay.stdout + replay.stderr).toBe(0);
    const baseline = JSON.parse(fs.readFileSync(path.join(root, '.docrelay', 'baseline.json'), 'utf-8')) as { rejected?: unknown[] };
    expect(baseline.rejected).toHaveLength(1);
  });

  it('does not let fresh acceptance resurrect rejected mappings or their drift', { timeout: 120_000 }, () => {
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Returns a message. */\nexport function login(): string { return "old"; }\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# login\n\n`login()` returns old text.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    expect(run(['reject', '--symbol', 'login', '--doc', 'docs/api.md#login']).status).toBe(0);
    expect(run(['reject', '--symbol', 'login', '--doc', 'src/auth.ts#inline:login']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Returns a message. */\nexport function login(): string { return "new"; }\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# login\n\n`login()` returns entirely new text.\n');
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    const accepted = run(['check', '--accept', '--strict']);
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
    const after = JSON.parse(fs.readFileSync(path.join(root, '.docrelay', 'baseline.json'), 'utf-8'));
    expect(after.mappings).toHaveLength(0);
    expect(after.rejected).toHaveLength(2);
    expect(run(['check', '--strict', '--fresh']).status).toBe(0);
  });

  it('preserves a new symbol rejection through an unrelated acknowledgement and database rebuild', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'rejected.ts'), 'export function rejected(value: string): boolean {\n  return value.length === 0;\n}\n');
    fs.writeFileSync(path.join(root, 'docs', 'rejected.md'), '# rejected\n\n`rejected(value: string): boolean` describes a rejected value.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['reject', '--symbol', 'rejected', '--doc', 'docs/rejected.md#rejected']).status).toBe(0);

    fs.appendFileSync(path.join(root, 'docs', 'api.md'), '\nReviewed operational note.\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    expect(run(['ack', '--doc', 'docs/api.md#login']).status).toBe(0);
    const accepted = JSON.parse(fs.readFileSync(path.join(root, '.docrelay', 'baseline.json'), 'utf-8')) as { rejected?: unknown[] };
    expect(accepted.rejected).toHaveLength(1);

    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    const replay = run(['check', '--strict', '--fresh']);
    expect(replay.status, replay.stdout + replay.stderr).toBe(0);
  });

  it('does not accept implementation drift by confirming an existing mapping', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    const before = fs.readFileSync(path.join(root, '.docrelay', 'baseline.json'), 'utf-8');
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Authenticates a user. */\nexport function login(user: string): boolean {\n  return user.length > 10;\n}\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    expect(run(['confirm', '--symbol', 'login', '--doc', 'docs/api.md#login']).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(root, '.docrelay', 'baseline.json'), 'utf-8')).symbols).toEqual(JSON.parse(before).symbols);
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    const replay = run(['check', '--strict', '--fresh']);
    expect(replay.status, replay.stdout + replay.stderr).toBe(1);
    expect(replay.stdout).toContain('code_changed');
  });

  it('detects whitespace-only changes inside string literals', { timeout: 120_000 }, () => {
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Returns a message. */\nexport function login(user: string): string {\n  return "hello world";\n}\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Returns a message. */\nexport function login(user: string): string {\n  return "helloworld";\n}\n');
    const result = run(['check', '--strict', '--fresh']);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain('code_changed');
  });

  it('detects indentation and blank-line changes inside Python multiline strings', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'example.py'), 'def render():\n    """Render output."""\n    return """a\n      b"""\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# render\n\n`render()` returns output.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'example.py'), 'def render():\n    """Render output."""\n    return """a\n    b"""\n');
    const indentation = run(['check', '--strict', '--fresh']);
    expect(indentation.status, indentation.stdout + indentation.stderr).toBe(1);
    expect(indentation.stdout).toContain('code_changed');

    expect(run(['ack', '--all']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'example.py'), 'def render():\n    """Render output."""\n    return """a\n\n    b"""\n');
    const blankLine = run(['check', '--strict', '--fresh']);
    expect(blankLine.status, blankLine.stdout + blankLine.stderr).toBe(1);
    expect(blankLine.stdout).toContain('code_changed');
  });

  it('classifies configured generated and architecture documents through real scans', { timeout: 120_000 }, () => {
    fs.mkdirSync(path.join(root, 'docs', 'api'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs', 'adr'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'api', 'index.md'), '# Generated API\n\n`login(user: string): boolean` generated reference.\n');
    fs.writeFileSync(path.join(root, 'docs', 'adr', '001.md'), '# ADR 001\n\n`login(user: string): boolean` architectural decision.\n');
    fs.appendFileSync(path.join(root, '.docrelay', 'config.yaml'), 'generated_docs: [docs/api]\narchitecture_docs: [docs/adr]\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    const db = new Database(path.join(root, '.git', 'docrelay.db'), { readonly: true });
    expect(db.prepare("SELECT file, doc_type FROM doc_sections WHERE doc_type != 'inline' AND file != 'docs/api.md' ORDER BY file").all()).toEqual([
      { file: 'docs/adr/001.md', doc_type: 'architecture' },
      { file: 'docs/api/index.md', doc_type: 'generated' },
    ]);
    db.close();

    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Authenticates a user. */\nexport function login(user: string, extra: number): boolean {\n  return user.length > 0;\n}\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    expect(run(['sync', '--symbol', 'login']).status).toBe(0);
    expect(fs.readFileSync(path.join(root, 'docs', 'adr', '001.md'), 'utf8')).toContain('`login(user: string): boolean`');
  });

  it('detects implementation changes with comparison operators in default parameters', { timeout: 120_000 }, () => {
    const source = (text: string) => `/** Chooses output. */\nexport function choose(flag: boolean = 1 <= 2): string {\n  return flag ? "${text}" : "same";\n}\n`;
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), source('before'));
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# choose\n\n`choose` selects output.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), source('after'));
    const result = run(['check', '--strict', '--fresh']);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain('code_changed');
  });

  it('captures later branches of object union types', { timeout: 120_000 }, () => {
    const source = (kind: string) => `/** Result contract. */\nexport type Result =\n  | { kind: "first"; value: string }\n  | { kind: "second"; count: ${kind} };\n`;
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), source('number'));
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# Result\n\n`Result` is the result contract.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), source('boolean'));
    const result = run(['check', '--strict', '--fresh']);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain('code_changed');
  });

  it('updates inline params after a fresh signature change', { timeout: 120_000 }, () => {
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/**\n * Authenticates a user.\n * @param user - user name\n */\nexport function login(user: string): boolean {\n  return user.length > 0;\n}\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/**\n * Authenticates a user.\n * @param user - user name\n */\nexport function login(user: string, pass: string): boolean {\n  return user.length > 0 && pass.length > 0;\n}\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    expect(run(['sync', '--symbol', 'login']).status).toBe(0);
    expect(fs.readFileSync(path.join(root, 'src', 'auth.ts'), 'utf8')).toContain('@param pass');
  });

  it('does not report drift when expression-arrow comments move', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    const source = (expression: string) => `/** Adds. */\nexport const add = (\n  value: number\n) => ${expression};\n`;
    fs.writeFileSync(path.join(root, 'src', 'math.ts'), source('/* comment */ value + 1'));
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# add\n\n`add(value: number)` adds one.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'math.ts'), source('value /* comment */ + 1'));
    const result = run(['check', '--strict', '--fresh']);
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it('detects changes in expression-bodied arrows across lines', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    const source = (value: number) => `/** Returns a numeric sequence. */\nexport const run = (\n  value: number\n) => [\n  1,\n  ${value}\n];\n`;
    fs.writeFileSync(path.join(root, 'src', 'sequence.ts'), source(2));
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# run\n\n`run(value: number)` returns a numeric sequence.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'sequence.ts'), source(3));
    const result = run(['check', '--strict', '--fresh']);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain('code_changed');
  });

  it('captures complete signatures beyond the legacy ten-line window', { timeout: 120_000 }, () => {
    const lines = ['export function longSignature(', ...Array.from({ length: 12 }, (_, i) => `  p${i + 1}: number,`), ') {', '  return p1;', '}', ''];
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), `/** Returns the first parameter. */\n${lines.join('\n')}`);
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# longSignature\n\n`longSignature(p1: number)` returns the first parameter.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    const result = run(['check', '--strict', '--fresh']);
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it('detects changes in a second multiline string beyond the signature window', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    const source = (value: string) => `def render():\n    """Render output."""\n    return """a\n${Array.from({ length: 12 }, (_, i) => i + 1).join('\n')}\nb""" + """c\n${value}"""\n`;
    fs.writeFileSync(path.join(root, 'src', 'example.py'), source('d'));
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# render\n\n`render()` returns output.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'example.py'), source('e'));
    const result = run(['check', '--strict', '--fresh']);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain('code_changed');
  });

  it('does not clear sibling docs after a partial acknowledgement', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Authenticates a user. */\nexport function login(user: string): boolean {\n  return user.length > 10;\n}\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    expect(run(['ack', '--doc', 'docs/api.md#login']).status).toBe(0);
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    const replay = run(['check', '--strict', '--fresh']);
    expect(replay.status, replay.stdout + replay.stderr).toBe(1);
    expect(replay.stdout).toContain('code_changed');
    expect(replay.stdout).not.toContain('duplicate IDs');
  });

  it('keeps baseline identities unique through fresh rename review', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Authenticates a user. */\nexport function authenticate(user: string, extra: number = user.length): boolean {\n  return user.length > 0;\n}\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    expect(run(['confirm', '--symbol', 'authenticate', '--doc', 'docs/api.md#login']).status).toBe(0);
    expect(run(['sync', '--all-stale']).status).toBe(0);
    expect(run(['ack', '--doc', 'src/auth.ts#inline:authenticate']).status).toBe(0);
    const baseline = JSON.parse(fs.readFileSync(path.join(root, '.docrelay', 'baseline.json'), 'utf-8')) as { symbols: Array<{ id: string }> };
    expect(new Set(baseline.symbols.map((row) => row.id)).size).toBe(baseline.symbols.length);
    const replay = run(['check', '--strict', '--fresh']);
    expect(replay.status, replay.stdout + replay.stderr).toBe(0);
  });

  it('fails closed instead of verifying beyond the document file cap', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    for (let i = 0; i < 5000; i++) fs.writeFileSync(path.join(root, 'docs', `extra-${i}.md`), '');
    const result = run(['check', '--strict', '--fresh']);
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(result.stderr + result.stdout).toContain('Fresh scan incomplete');
  });

  it('accepts single-line Python and regular-expression bodies', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.rmSync(path.join(root, 'docs', 'api.md'));
    fs.writeFileSync(path.join(root, 'src', 'case.py'), 'def f(): return 1\ndef g(): return 2\n');
    fs.rmSync(path.join(root, 'src', 'case.ts'), { force: true });
    fs.rmSync(path.join(root, 'docs', 'api.md'), { force: true });
    expect(run(['scan']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'case.py'), String.raw`export function f(x: boolean, s: string) {
  if (x) /\/\*/.test(s);
  return 1;
}
`);
    fs.renameSync(path.join(root, 'src', 'case.py'), path.join(root, 'src', 'case.ts'));
    expect(run(['scan']).status).toBe(0);
  });

  it('attributes adjacent const changes without changing a type signature', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'types.ts'), '/** Result contract. */\nexport type X = {\n  a: string;\n}\n\n/** A value. */\nexport const y = 1;\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# X\n\n`X` is a result contract.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'types.ts'), '/** Result contract. */\nexport type X = {\n  a: string;\n}\n\n/** A value. */\nexport const y = 2;\n');
    const adjacent = run(['check', '--strict', '--fresh']);
    expect(adjacent.status).toBe(1);
    const report = JSON.parse(adjacent.stdout) as { drift: Array<{ file: string }> };
    expect(report.drift.every((row) => row.file !== 'docs/api.md')).toBe(true);
  });

  it('ignores declaration comments', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'comments.ts'), '/** Runs. */\nexport function f(\n  a: number, // old\n): void {}\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# f\n\n`f(a: number)` runs.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'comments.ts'), '/** Runs. */\nexport function f(\n  a: number, // new\n): void {}\n');
    const commentChange = run(['check', '--strict', '--fresh']);
    expect(commentChange.status, commentChange.stdout + commentChange.stderr).toBe(0);
  });

  it('reproduces rename and signature drift in a fresh checkout without a prior full scan', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Authenticates a user. */\nexport function authenticate(user: string, extra: number = user.length): boolean {\n  return user.length > 0;\n}\n');
    const result = run(['check', '--strict', '--fresh']);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain('code_changed');
    const sync = run(['sync', '--all-stale']);
    expect(sync.status, sync.stdout + sync.stderr).toBe(0);
    const doc = fs.readFileSync(path.join(root, 'docs', 'api.md'), 'utf-8');
    expect(doc, sync.stdout + sync.stderr).toContain('authenticate(user: string, extra: number = user.length)');
    expect(doc).not.toContain('`login(user: string): boolean`');
  });

  it('detects implementation-only changes when a default regex contains parentheses', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'matches.ts'), 'export function matches(value: RegExp = /\\(/): boolean { return value.test(\'(\'); }\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# matches\n\n`matches` is monitored.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'matches.ts'), 'export function matches(value: RegExp = /\\(/): boolean { return value.test(\'[\'); }\n');
    const result = run(['check', '--strict', '--fresh']);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain('code_changed');
  });

  it('keeps prose-only standalone review independent of timestamp precision', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'login.py'), 'def login(\n    user: str,\n) -> bool:\n    """Authenticates a user."""\n    return len(user) > 0\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# login\n\n`login` checks a user.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'login.py'), 'def login(\n    user: str,\n    extra: int = 1,\n) -> bool:\n    """Authenticates a user."""\n    return len(user) > 0\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    expect(run(['sync', '--symbol', 'login']).status).toBe(0);
    const pending = run(['check', '--strict', '--fresh']);
    expect(pending.status, pending.stdout + pending.stderr).toBe(1);
    expect(pending.stdout).toContain('docs/api.md');
    expect(run(['ack', '--doc', 'docs/api.md#login']).status).toBe(0);
    expect(run(['ack', '--doc', 'src/login.py#inline:login']).status).toBe(0);
    const accepted = run(['check', '--strict', '--fresh']);
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
  });

  it('detects Python multiline implementation changes through the real CLI', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'login.py'), 'def login(\n    user: str,\n) -> bool:\n    return len(user) > 0\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# login\n\n`login` checks a user.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'login.py'), 'def login(\n    user: str,\n) -> bool:\n    return len(user) > 100\n');
    const changed = run(['check', '--strict', '--fresh']);
    expect(changed.status).toBe(1);
    expect(changed.stdout).toContain('code_changed');
  });

  it('detects arrow expression, nested function type, and ternary implementation changes', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    const variants = [
      'export const f = (x: number) =>\n  x + 1;\n',
      'export const f = (cb: () => (y: number) => string) => {\n  return cb(1);\n};\n',
      'export const f = (x: number) => x ? { a: 1 } : { b: 2 };\n',
    ];
    for (const before of variants) {
      fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
      fs.rmSync(path.join(root, '.git', 'docrelay.db-wal'), { force: true });
      fs.rmSync(path.join(root, '.git', 'docrelay.db-shm'), { force: true });
      fs.rmSync(path.join(root, '.docrelay', 'baseline.json'), { force: true });
      fs.writeFileSync(path.join(root, 'src', 'case.ts'), before);
      fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# f\n\n`f` is a monitored arrow function.\n');
      expect(run(['scan']).status).toBe(0);
      expect(run(['check', '--accept']).status).toBe(0);
      fs.writeFileSync(path.join(root, 'src', 'case.ts'), before.replace('1', '99'));
      const changed = run(['check', '--strict', '--fresh']);
      expect(changed.status, changed.stdout + changed.stderr).toBe(1);
      expect(changed.stdout).toContain('code_changed');
    }
  });

  it('preserves independent line comments during real JSDoc synchronization', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.rmSync(path.join(root, 'docs', 'api.md'));
    fs.writeFileSync(path.join(root, 'src', 'login.ts'), '// helper note before\n/**\n * Authenticates.\n * @param user - the user id\n */\n// helper note after\nexport function login(user: string): boolean { return true; }\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'login.ts'), '// helper note before\n/**\n * Authenticates.\n * @param user - the user id\n */\n// helper note after\nexport function login(user: string, extra: number): boolean { return true; }\n');
    expect(run(['scan']).status).toBe(0);
    const synced = run(['sync', '--symbol', 'login']);
    expect(synced.status).toBe(0);
    const source = fs.readFileSync(path.join(root, 'src', 'login.ts'), 'utf8');
    expect(source).toContain('// helper note before\n/**');
    expect(source).toContain('// helper note after\nexport function login');
    expect(source).not.toContain('* // helper');
    const replay = run(['check', '--strict', '--fresh']);
    expect(replay.status, replay.stdout + replay.stderr).toBe(0);
  });

  it('detects string delimiters in default parameters and constant values', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'case.ts'), '/** Runs. */\nexport function f(\n  a = ");",\n  b: number,\n): void { return; }\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# f\n\n`f` is monitored.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'case.ts'), '/** Runs. */\nexport function f(\n  a = ");",\n  b: string,\n): void { return; }\n');
    expect(run(['check', '--strict', '--fresh']).stdout).toContain('code_changed');
    fs.rmSync(path.join(root, 'src', 'case.ts'));
    fs.writeFileSync(path.join(root, 'src', 'constant.ts'), 'export const A = "=>foo";\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# A\n\n`A` is a monitored constant.\n');
    fs.rmSync(path.join(root, '.docrelay', 'baseline.json'));
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'constant.ts'), 'export const A = "=>bar";\n');
    expect(run(['check', '--strict', '--fresh']).stdout).toContain('code_changed');
  });

  it('writes language-native Python and Go inline documentation', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.rmSync(path.join(root, 'docs', 'api.md'));
    fs.writeFileSync(path.join(root, 'src', 'login.py'), 'def login(user: str) -> bool:\n    """Authenticates a user."""\n    return len(user) > 0\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# login\n\n`login(user: str) -> bool` authenticates a user.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'login.py'), 'def login(user: str, extra: int = 1) -> bool:\n    """Authenticates a user."""\n    return len(user) > 0\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    expect(run(['sync', '--symbol', 'login']).status).toBe(0);
    const python = fs.readFileSync(path.join(root, 'src', 'login.py'), 'utf8');
    expect(python).not.toContain('/**');
    expect(python).toBe('def login(user: str, extra: int = 1) -> bool:\n    """\n    Authenticates a user.\n    :param user: str\n    :param extra: int = 1\n    """\n    return len(user) > 0\n');
    const compiled = spawnSync('python3', ['-m', 'py_compile', path.join(root, 'src', 'login.py')], { encoding: 'utf-8' });
    expect(compiled.status, compiled.stderr).toBe(0);
    const replay = run(['check', '--strict', '--fresh']);
    expect(replay.status, replay.stdout + replay.stderr).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'login.py'), 'def login(\n    user: str,\n) -> bool:\n    """Authenticates a user."""\n    return len(user) > 0\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# login\n\n`login(user: str) -> bool` authenticates a user.\n');
    fs.rmSync(path.join(root, '.docrelay', 'baseline.json'));
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    fs.rmSync(path.join(root, '.git', 'docrelay.db-wal'), { force: true });
    fs.rmSync(path.join(root, '.git', 'docrelay.db-shm'), { force: true });
    expect(run(['scan']).status).toBe(0);
    const multilineAccepted = run(['check', '--accept']);
    expect(multilineAccepted.status, multilineAccepted.stdout + multilineAccepted.stderr).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'login.py'), 'def login(\n    user: str,\n    extra: int = 1,\n) -> bool:\n    """Authenticates a user."""\n    return len(user) > 0\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    const multilineSync = run(['sync', '--symbol', 'login']);
    expect(multilineSync.status, multilineSync.stdout + multilineSync.stderr).toBe(0);
    expect(multilineSync.stdout).toContain('"docsUpdated"');
    const compiledMultiline = spawnSync('python3', ['-m', 'py_compile', path.join(root, 'src', 'login.py')], { encoding: 'utf-8' });
    expect(compiledMultiline.status, compiledMultiline.stderr + multilineSync.stdout + multilineSync.stderr).toBe(0);
    const multilineReplay = run(['check', '--strict', '--fresh']);
    expect(multilineReplay.status, multilineSync.stdout + multilineSync.stderr + multilineReplay.stdout + multilineReplay.stderr).toBe(0);
    fs.rmSync(path.join(root, 'src', 'login.py'));
    fs.rmSync(path.join(root, 'docs', 'api.md'));
    fs.rmSync(path.join(root, '.docrelay', 'baseline.json'), { force: true });
    fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
    fs.rmSync(path.join(root, '.git', 'docrelay.db-wal'), { force: true });
    fs.rmSync(path.join(root, '.git', 'docrelay.db-shm'), { force: true });
    fs.writeFileSync(path.join(root, 'src', 'main.go'), '// Login verifies a user.\nfunc Login(user string) bool { return len(user) > 0 }\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'main.go'), '// Login verifies a user.\nfunc Login(user string, extra int) bool { return len(user) > 0 }\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    expect(run(['sync', '--symbol', 'Login']).status).toBe(0);
    const go = fs.readFileSync(path.join(root, 'src', 'main.go'), 'utf8');
    expect(go).not.toContain('/**');
    expect(go).toContain('// Login verifies a user.');
    expect(go).toContain('// @param extra int — any');
    const goReplay = run(['check', '--strict', '--fresh']);
    expect(goReplay.status, goReplay.stdout + goReplay.stderr).toBe(0);
  });

  it('refreshes every parsed section after generated document regeneration', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.rmSync(path.join(root, 'docs', 'api.md'));
    fs.mkdirSync(path.join(root, 'docs', 'generated'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'login.ts'), 'export function login(user: string): boolean {\n  return user.length > 0;\n}\n');
    fs.writeFileSync(path.join(root, 'docs', 'generated', 'api.md'), '# login\n\n`login(user: string): boolean`\n\n# other\n\nOriginal other.\n');
    fs.writeFileSync(path.join(root, 'generate-docs.cjs'), "require('node:fs').writeFileSync('docs/generated/api.md', '# login\\n\\n`login(user: string, extra: number): boolean`\\n\\n# other\\n\\nRegenerated other.\\n');\n");
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { 'docs:generate': 'node generate-docs.cjs' } }));
    fs.appendFileSync(path.join(root, '.docrelay', 'config.yaml'), 'generated_docs: [docs/generated]\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'login.ts'), 'export function login(user: string, extra: number): boolean {\n  return user.length > 0;\n}\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    const synced = run(['sync', '--symbol', 'login']);
    expect(synced.status, synced.stdout + synced.stderr).toBe(0);
    const generated = fs.readFileSync(path.join(root, 'docs', 'generated', 'api.md'), 'utf8');
    expect(generated, synced.stdout + synced.stderr).toBe('# login\n\n`login(user: string, extra: number): boolean`\n\n# other\n\nRegenerated other.\n');
    const replay = run(['check', '--strict', '--fresh']);
    expect(replay.status, replay.stdout + replay.stderr + synced.stdout + synced.stderr).toBe(0);
  });

  it('updates arrow-function standalone signatures', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    fs.writeFileSync(path.join(root, 'src', 'math.ts'), 'export const add = (value: number) => value + 1;\n');
    fs.writeFileSync(path.join(root, 'docs', 'api.md'), '# add\n\n`add(value: number)` adds one.\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'math.ts'), 'export const add = (value: number, extra: number) => value + extra;\n');
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    const synced = run(['sync', '--symbol', 'add']);
    expect(synced.status, synced.stdout + synced.stderr).toBe(0);
    expect(fs.readFileSync(path.join(root, 'docs', 'api.md'), 'utf8')).toContain('add(value: number, extra: number)');
    expect(run(['check', '--strict', '--fresh']).status).toBe(0);
  });

  it('updates typed and async arrow-function standalone signatures', { timeout: 120_000 }, () => {
    fs.rmSync(path.join(root, 'src', 'auth.ts'));
    const variants = [
      'export const add = (value: number): number => value + 1;\n',
      'export const add = async (value: number) => value + 1;\n',
      'export const add = (\n  value: number\n): number => value + 1;\n',
      'export const add = async (\n  value: number\n) => value + 1;\n',
      'export const add = async (\n  value: number,\n): Promise<number> => value + 1;\n',
    ];
    for (const before of variants) {
      fs.rmSync(path.join(root, '.git', 'docrelay.db'), { force: true });
      fs.rmSync(path.join(root, '.git', 'docrelay.db-wal'), { force: true });
      fs.rmSync(path.join(root, '.git', 'docrelay.db-shm'), { force: true });
      fs.rmSync(path.join(root, '.docrelay', 'baseline.json'), { force: true });
      fs.writeFileSync(path.join(root, 'src', 'math.ts'), before);
      const signature = before.includes('): Promise<number>') ? 'add(value: number): Promise<number>' : before.includes('async') ? 'add(value: number)' : 'add(value: number): number';
      fs.writeFileSync(path.join(root, 'docs', 'api.md'), `# add\n\n\`${signature}\` adds one.\n`);
      expect(run(['scan']).status).toBe(0);
      expect(run(['check', '--accept']).status).toBe(0);
      fs.writeFileSync(path.join(root, 'src', 'math.ts'), before.replace('value: number', 'value: number, extra: number'));
      expect(run(['check', '--strict', '--fresh']).status).toBe(1);
      const synced = run(['sync', '--symbol', 'add']);
      expect(fs.readFileSync(path.join(root, 'docs', 'api.md'), 'utf8'), `${before}\n${synced.stdout}\n${synced.stderr}`).toContain('extra: number');
      expect(run(['check', '--strict', '--fresh']).status).toBe(0);
    }
  });

  it('prunes renamed architecture sections and excludes ignored architecture docs', { timeout: 120_000 }, () => {
    fs.mkdirSync(path.join(root, 'docs', 'adr'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'adr', '001.md'), '# login\n\nArchitectural login decision.\n');
    fs.appendFileSync(path.join(root, '.docrelay', 'config.yaml'), 'architecture_docs: [docs/adr]\n');
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'docs', 'adr', '001.md'), '# login-renamed\n\nArchitectural login decision.\n');
    expect(run(['scan']).status).toBe(0);
    const db = new Database(path.join(root, '.git', 'docrelay.db'), { readonly: true });
    expect(db.prepare("SELECT COUNT(*) AS c FROM doc_sections WHERE file = 'docs/adr/001.md' AND anchor = 'login'").get()).toEqual({ c: 0 });
    db.close();
    const config = path.join(root, '.docrelay', 'config.yaml');
    fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace('architecture: mark_stale', 'architecture: ignore'));
    expect(run(['check', '--accept']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Authenticates a user. */\nexport function login(user: string, extra: number): boolean {\n  return user.length > 0;\n}\n');
    const result = run(['check', '--strict', '--fresh']);
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout) as { drift: Array<{ file: string }> };
    expect(report.drift.every((row) => row.file !== 'docs/adr/001.md')).toBe(true);
    expect(JSON.parse(run(['status']).stdout).docCoverage.architecture.total).toBe(0);
  });

  it('executes pre-commit against current source drift', { timeout: 120_000 }, () => {
    expect(run(['scan']).status).toBe(0);
    expect(run(['check', '--accept']).status).toBe(0);
    const binDir = path.join(root, '.npm', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const proxy = path.join(binDir, 'docrelay');
    fs.writeFileSync(proxy, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo docrelay-test; exit 0; fi\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 });
    const installed = spawnSync(process.execPath, [cli, 'install-hooks'], {
      cwd: root, encoding: 'utf-8', env: { ...process.env, DOCRELAY_PROJECT_ROOT: root, PATH: `${binDir}:${process.env.PATH ?? ''}` },
    });
    expect(installed.status, installed.stdout + installed.stderr).toBe(0);
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), '/** Authenticates a user. */\nexport function login(user: string): boolean {\n  return user.length > 10;\n}\n');
    const hook = spawnSync(path.join(root, '.git', 'hooks', 'pre-commit'), {
      cwd: root, encoding: 'utf-8', env: { ...process.env, DOCRELAY_PROJECT_ROOT: root, DOCRELAY_NO_UPDATE_CHECK: '1' },
    });
    expect(hook.status, hook.stdout + hook.stderr).toBe(1);
    expect(hook.stderr + hook.stdout).toContain('code_changed');
  });

  it('rejects a missing baseline in a fresh checkout and installs fresh-check hooks', () => {
    expect(run(['check', '--strict', '--fresh']).status).toBe(1);
    expect(fs.existsSync(cliSource)).toBe(true);
    const binDir = path.join(root, '.npm', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fake = path.join(binDir, 'docrelay');
    fs.writeFileSync(fake, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo docrelay-test; exit 0; fi\nexit 0\n', { mode: 0o755 });
    const installed = spawnSync(process.execPath, [cli, 'install-hooks'], {
      cwd: root, encoding: 'utf-8', env: { ...process.env, DOCRELAY_PROJECT_ROOT: root, PATH: `${binDir}:${process.env.PATH ?? ''}` },
    });
    expect(installed.status).toBe(0);
    expect(fs.readFileSync(path.join(root, '.git', 'hooks', 'pre-commit'), 'utf-8')).toContain('check --strict --fresh');
    expect(fs.readFileSync(path.join(root, '.git', 'hooks', 'pre-push'), 'utf-8')).toContain('check --strict --fresh');
  });
});
