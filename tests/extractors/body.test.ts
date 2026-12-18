import { describe, it, expect } from 'vitest';
import { captureSymbolBody, addBodyFingerprint, inspectSymbolBody } from '../../src/extractors/body.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function body(source: string): string {
  return captureSymbolBody(source.split('\n'), 0);
}

describe('implementation fingerprints', () => {
  it('includes string literal values', () => {
    expect(body('function message() { return "a"; }')).not.toBe(body('function message() { return "b"; }'));
    expect(body('function message() { return "a"; }')).toContain('"a"');
    expect(body('function message() { return "hello world"; }')).not.toBe(body('function message() { return "helloworld"; }'));
    expect(body('function message() { return `hello world`; }')).not.toBe(body('function message() { return `helloworld`; }'));
    expect(body('def message():\n    return "hello world"')).not.toBe(body('def message():\n    return "helloworld"'));
  });

  it('does not mistake a parameter object type for the body', () => {
    const result = body('function login(user: { name: string }): boolean { return user.name.length > 0; }');
    expect(result).toContain('returnuser.name.length>0;');
    expect(result).not.toContain('name:string');
  });

  it('supports an Allman-style opening brace', () => {
    expect(body('function login(user: string): boolean\n{\n return user.length > 0;\n}')).toContain('returnuser.length>0;');
  });

  it('retains template literal text and interpolation', () => {
    const first = body('function message() { return `prefix ${call(1)}`; }');
    const second = body('function message() { return `other ${call(1)}`; }');
    expect(first).not.toBe(second);
    expect(first).toContain('prefix');
    expect(first).toContain('call(1)');
  });

  it('ignores multiline comments without treating their braces as code', () => {
    const source = 'function f() {\n /* start\n } ignored\n end */\n return "real";\n}';
    expect(body(source)).toBe('return"real";');
  });

  it('returns unknown for an unterminated implementation', () => {
    expect(body('function f() { return true;')).toBe('');
    expect(body('const value = 1;')).toBe('');
  });

  it('captures arrow functions, nested templates, and escaped strings', () => {
    expect(body('const f = (x: number) => { return `outer ${`inner ${x}`}`; };')).toContain('inner');
    expect(body(String.raw`function f() { return "a\"b"; }`)).toContain(String.raw`a\"b`);
  });

  it('captures Python bodies and ignores out-of-range definitions', () => {
    expect(body('def greet(name):\n    """docs"""\n    return f"Hi {name}"\n\ndef other():\n    pass')).toContain('returnf"Hi {name}"');
    expect(body('def other():\n    pass')).toBe('pass');
    expect(body('def greet():\n    """first docs"""\n    return 1')).toBe(body('def greet():\n    """edited docs"""\n    return 1'));
    expect(body('def greet():\n    """multi\n    line"""\n    return 1')).toBe('return1');
    expect(captureSymbolBody(['function f() {}'], -1)).toBe('');
    expect(captureSymbolBody([], 0)).toBe('');
  });

  it('covers regex escapes, character classes, templates, comments, and expression terminators', () => {
    expect(body('function f() { return /a\\/[b]/g.test("a/b") ? `v${{ x: 1 }.x}` : "no"; }')).toContain('x:1');
    expect(body('const f = (x: number) => /* leading */ x + 1;')).toBe('x+1');
    expect(body('const f = (x: number) => x + 1 // trailing\n;')).toBe('x+1');
    expect(body('const f = (x: number) => x + 1, other = 2;')).toBe('x+1');
    expect(body('const f = () => { value: 1 };')).toBe('{value:1}');
    expect(body('const f = () => ({});')).toBe('({})');
    expect(body('const f = (x: number) => x + 1 /* closed */;')).toBe('x+1');
    expect(body('function f() { return 8 / 2; }')).toBe('return8/2;');
  });

  it('captures bodies when default parameter regexes contain delimiters', () => {
    const before = String.raw`export function matches(value: RegExp = /\(/): boolean { return value.test('('); }`;
    const after = String.raw`export function matches(value: RegExp = /\(/): boolean { return value.test('[('); }`;
    expect(inspectSymbolBody(before.split('\n'), 0)).toMatchObject({ complete: true });
    expect(body(before)).toContain("value.test('(')");
    expect(body(before)).not.toBe(body(after));
  });

  it('returns incomplete for unterminated expression and regex bodies', () => {
    expect(body('const f = () => [\n  1,\n')).toBe('');
    expect(body('function f() { return /unterminated; }')).toBe('');
    expect(body('function f() { return `unterminated; }')).toBe('');
  });

  it('captures expression arrows with templates, regexes, comments, and chained calls', () => {
    expect(body('const f = (x: number) => `value ${JSON.stringify({ x })}`;')).toContain('JSON.stringify');
    expect(body('const f = (x: string) => /a\\/[b]/g.test(x);')).toContain('/a\\/[b]/g');
    expect(body('const f = (x: string) => {\n  /* comment\n   * continuation */\n  return /x/.test(x);\n};')).toContain('/x/');
    expect(body('const f = (x: { name: string }) => x\n  .name\n  .trim();')).toBe('x.name.trim()');
    expect(body('const f = (x: number) => (\n  x + 1\n);')).toBe('(x+1)');
    expect(body('const f = (x: number) => x + 1 // comment\n  ;')).toBe('x+1');
    expect(body('const f = (x: number) => x + 1, next = 2;')).toBe('x+1');
  });

  it('distinguishes absent bodies from incomplete syntax', () => {
    expect(inspectSymbolBody([], 0)).toEqual({ complete: false });
    expect(inspectSymbolBody(['const value = 1;'], 0)).toEqual({ body: '', complete: true });
    expect(inspectSymbolBody(['export interface Value {', '  text: string;', '}'], 0)).toEqual({ body: '', complete: true });
    expect(inspectSymbolBody(['function broken() {', '  return 1;'], 0).complete).toBe(false);
  });

  it('captures comparison operators in default parameters without hiding the body', () => {
    const before = 'export function choose(flag: boolean = 1 <= 2): string { return flag ? "before" : "same"; }';
    const after = 'export function choose(flag: boolean = 1 <= 2): string { return flag ? "after" : "same"; }';
    expect(body(before)).toContain('before');
    expect(body(before)).not.toBe(body(after));
    expect(body('function f(value: number = 1 >= 0): number { return value; }')).toBe('returnvalue;');
  });

  it('normalizes expression-arrow comments independently of their position', () => {
    const source = (comment: string) => `export const add = (\n  value: number\n) => ${comment};`;
    expect(body(source('/* comment */ value + 1'))).toBe(body(source('value /* comment */ + 1')));
    expect(body(source('value + /* comment */ 1'))).toBe('value+1');
  });

  it('treats regex literals as implementation content, including comment markers', () => {
    expect(body('function f(cmd: string) { return /[;&|`$()<>!]/.test(cmd) || /[\\x00-\\x1f]/.test(cmd); }')).toContain('x1f');
    expect(body('function f(value: number, total: number) { return value / total; }')).toBe('returnvalue/total;');
    expect(body('function f() { return /a/.test("a"); }')).not.toBe(body('function f() { return /b/.test("a"); }'));
  });

  it('captures expression-bodied arrows across lines, including nested literals', () => {
    const source = (value: number) => `export const run = (\n  value: number\n) => [\n  1,\n  ${value}\n];`;
    expect(body(source(2))).toBe('[1,2]');
    expect(body(source(2))).not.toBe(body(source(3)));
    expect(body('export const f = (x: number) =>\n  ({ value: x, text: `a ${x}` });')).toContain('value:x');
    expect(body('const f = (x: number) => x + 1, y = 2;')).toBe('x+1');
  });

  it('captures multiline Python headers, single-line bodies, and trailing implementations', () => {
    const before = 'def login(\n    user: str,\n) -> bool:\n    return len(user) > 0\n';
    const after = before.replace('> 0', '> 100');
    expect(body(before)).toContain('returnlen(user)>0');
    expect(body(before)).not.toBe(body(after));
    expect(body('def f(): return 1')).toBe('return1');
  });

  it('captures arrow expressions after comments, nested function types, and ternaries', () => {
    expect(body('export const f = (x: number) =>\n  x + 1;')).toBe('x+1');
    expect(body('export const f = (cb: () => (y: number) => string) => {\n return cb(1);\n};')).toContain('cb(1)');
    expect(body('export const f = (x: number) => x ? { a: 1 } : { b: 2 };')).toBe('x?{a:1}:{b:2}');
    expect(body('export function f(x: boolean, s: string) {\n if (x) /\\/\\*/.test(s);\n return 1;\n}')).toContain('/\\/\\*/');
  });

  it('preserves whitespace and blank lines inside Python multiline strings', () => {
    const first = body('def render():\n    """Render output."""\n    return """a\n      b"""');
    const indented = body('def render():\n    """Render output."""\n    return """a\n    b"""');
    const blank = body('def render():\n    """Render output."""\n    return """a\n\n      b"""');
    expect(first).not.toBe(indented);
    expect(first).not.toBe(blank);
    expect(first).toBe('return"""a\n      b"""');
    expect(body("def render():\n    value = '''a\n  b'''\n    return value")).toBe("value='''a\n  b'''returnvalue");
    const adjacent = body('def f():\n    return ("""a\nb""" + """c\nd""")');
    expect(adjacent).toContain('"""c');
    expect(adjacent).toContain('d"""');
    expect(adjacent).not.toBe(body('def f():\n    return ("""a\nb""" + """c\ne""")'));
    expect(body(String.raw`def f():
    return """a\"""b"""`)).toContain(String.raw`\"""b`);
  });

  it('handles nested template interpolation and multiline expression comments', () => {
    expect(body('export const f = (x: number) => `outer ${`inner ${x}`}`;')).toContain('inner');
    expect(body('export const f = (x: number) => /* start\n   * continuation\n   */ x + 1;')).toBe('x+1');
    expect(body('export const f = (x: number) => /a[\\/]b/.test("x");')).toContain('/a[\\/]b/');
  });

  it('handles Python quoted defaults, comments, and docstring termination', () => {
    expect(body(String.raw`def f(value = "a\"b"):
    return value`)).toBe('returnvalue');
    expect(body(String.raw`def f(value = "a\\b"):
    return value`)).toBe('returnvalue');
    expect(body(String.raw`def f(value = "a\"b", flag = true): # comment
    return value`)).toBe('returnvalue');
    expect(body('def f(value: str): # trailing comment\n    return value')).toBe('returnvalue');
    expect(body('def f():\n    """unterminated\n    return 1')).toBe('');
    expect(body('def f():\n    "not a docstring"\n    return 1')).toBe('return1');
    expect(body('def f():\n    """docs"""\n    value = 1')).toBe('value=1');
  });

  it('captures Python classes and reports incomplete headers', () => {
    expect(body('class User:\n    """A user."""\n    value = 1')).toBe('value=1');
    expect(inspectSymbolBody(['def broken(', '  value: str'], 0).complete).toBe(false);
  });

  it('normalizes whitespace and comments without changing behavior tokens', () => {
    expect(body('function f(){ /* comment */ return 1 + 2; }')).toBe(body('function f() {\n // comment\n return 1+2;\n}'));
  });

  it('handles comments, generics, arrays, and return object types in declarations', () => {
    expect(body('function f<T extends Array<(x: string) => void>>(values: T /* params */): { ok: boolean } // return\n{ return { ok: values.length > 0 }; }'))
      .toContain('return{ok:values.length>0};');
    expect(body('function f(value: string = ") /* not comment */"): boolean { return value.length > 0; }'))
      .toContain('returnvalue.length>0;');
    expect(body('function f(/* open\n close */ value: string): boolean { return value.length > 0; }'))
      .toContain('returnvalue.length>0;');
  });

  it('reads source fingerprints with path and line safety checks', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docrelay-body-'));
    try {
      fs.writeFileSync(path.join(root, 'a.ts'), 'function f() { return "value"; }\n');
      expect(addBodyFingerprint({ file: 'a.ts', line: 1 }, root)).toEqual({ body: 'return"value";' });
      expect(addBodyFingerprint({ file: 'a.ts', line: 0 }, root)).toEqual({});
      expect(addBodyFingerprint({ file: 'missing.ts', line: 1 }, root)).toEqual({});
      expect(addBodyFingerprint({ file: '../outside.ts', line: 1 }, root)).toEqual({});
      expect(addBodyFingerprint({ file: '.', line: 1 }, root)).toEqual({});
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('handles nested braces and malformed declaration syntax conservatively', () => {
    expect(body('function f() { if (true) { return { value: 1 }; } return { value: 0 }; }')).toContain('value:1');
    expect(body('function f(: boolean { return true; }')).toBe('');
    expect(body('function f(value: string): boolean // missing body')).toBe('');
  });
});
