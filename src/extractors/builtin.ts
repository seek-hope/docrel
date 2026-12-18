import fs from 'node:fs';
import path from 'node:path';
import type { SymbolExtractor, ExtractedSymbol } from './interface.js';
import { inspectSymbolBody, findPythonBodyStart } from './body.js';

/** File extension => language mapping. */
const EXT_LANG: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
  py: 'python', rs: 'rust', go: 'go', java: 'java', rb: 'ruby',
  cs: 'csharp', cpp: 'cpp', c: 'c', swift: 'swift', kt: 'kotlin',
};

/** Extensions we know how to parse with regex. */
const SUPPORTED_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.pyi',
  '.go',
  '.rs',
]);

function detectLanguage(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return EXT_LANG[ext.slice(1)] ?? ext;
}

/**
 * Per-language regex patterns for symbol extraction.
 * Each pattern produces: name, kind, and optionally a signature line.
 *
 * For TypeScript/JavaScript:
 *   function name, class name, const name =, interface name, type name,
 *   export function/class/const
 * For Python: def name, class name
 * For Go: func name, type name struct, type name interface
 * For Rust: fn name, struct name, impl name, trait name, enum name
 */
interface RegexRule {
  regex: RegExp;
  kind: ExtractedSymbol['kind'];
}

const RULES_BY_EXT: Record<string, RegexRule[]> = {
  '.ts': makeTsRules(),
  '.tsx': makeTsRules(),
  '.js': makeTsRules(),
  '.jsx': makeTsRules(),
  '.mjs': makeTsRules(),
  '.cjs': makeTsRules(),
  '.py': [
    // def name
    { regex: /^\s*(?:async\s+)?def\s+(\w[\w\d_]*)\s*\(/m, kind: 'function' },
    // class name
    { regex: /^\s*class\s+(\w[\w\d_]*)/m, kind: 'class' },
  ],
  '.go': [
    // func name (including method receivers: func (r *T) Name)
    { regex: /^\s*func\s+(?:\(\s*\w+\s+\*?\w+\s*\)\s+)?(\w[\w\d_]*)\s*\(/m, kind: 'function' },
    // type name struct
    { regex: /^\s*type\s+(\w[\w\d_]*)\s+struct\s*\{/m, kind: 'class' },
    // type name interface
    { regex: /^\s*type\s+(\w[\w\d_]*)\s+interface\s*\{/m, kind: 'interface' },
  ],
  '.rs': [
    // fn name
    { regex: /^\s*(?:pub(?:\s*\(\s*crate\s*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(\w[\w\d_]*)\s*[<(]/m, kind: 'function' },
    // struct name
    { regex: /^\s*(?:pub\s+)?struct\s+(\w[\w\d_]*)/m, kind: 'class' },
    // trait name
    { regex: /^\s*(?:pub\s+)?trait\s+(\w[\w\d_]*)/m, kind: 'interface' },
    // enum name
    { regex: /^\s*(?:pub\s+)?enum\s+(\w[\w\d_]*)/m, kind: 'type' },
    // impl name (including impl Trait for Type)
    { regex: /^\s*impl\s+(?:\w+\s+for\s+)?(\w[\w\d_]*)/m, kind: 'class' },
  ],
};

function makeTsRules(): RegexRule[] {
  return [
    // export (default)? (async)? function name
    { regex: /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+(\w[\w\d_$]*)/m, kind: 'function' },
    // export (default)? class name
    { regex: /^(?:export\s+(?:default\s+)?)?class\s+(\w[\w\d_$]*)/m, kind: 'class' },
    // export const name =
    { regex: /^export\s+const\s+(\w[\w\d_$]*)\s*[:=]/m, kind: 'variable' },
    { regex: /^const\s+(\w[\w\d_$]*)\s*[:=]/m, kind: 'variable' },
    { regex: /^let\s+(\w[\w\d_$]*)\s*(?:[:=;]|$)/m, kind: 'variable' },
    // Exported arrow with an explicit variable type annotation.
    { regex: /^export\s+const\s+(\w[\w\d_$]*)\s*:\s*[^=]+?=\s*(?:async\s*)?(?:\(|function)/m, kind: 'function' },
    // const name = (arrow function / function expression)
    // exported arrow/function expression, including multi-line parameters
    { regex: /^export\s+const\s+(\w[\w\d_$]*)\s*=\s*(?:async\s*)?(?:\(|function)/m, kind: 'function' },
    // Local function expressions: the initializer must begin with a function
    // expression or parameter list. A callback elsewhere in an initializer is
    // not a declaration (for example `items.filter((row) => predicate(row))`).
    { regex: /^const\s+(\w[\w\d_$]*)\s*=\s*(?:async\s*)?(?:\(|function)/m, kind: 'function' },
    // (export)? interface name
    { regex: /^(?:export\s+)?interface\s+(\w[\w\d_$]*)/m, kind: 'interface' },
    // (export)? type name =
    { regex: /^(?:export\s+)?type\s+(\w[\w\d_$]*)\s*[=<]/m, kind: 'type' },
    // (export)? (async)? function name (non-export top-level)
    { regex: /^(?:async\s+)?function\s+(\w[\w\d_$]*)/m, kind: 'function' },
  ];
}

/** Strip comments from a captured declaration without touching literals.
 *
 * @internal exported so the CodeGraph index extractor can reproduce
 * byte-identical signatures (extractor switches must not register as
 * repository-wide signature changes).
 */
function stripDeclarationComments(text: string): string {
  let output = '';
  let quote = '';
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      output += ch;
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; output += ch; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i + 2);
      if (end < 0) break;
      output += '\n'; i = end; continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) break;
      output += ' '; i = end + 1; continue;
    }
    output += ch;
  }
  return output;
}

function signatureRegexAllowed(prefix: string): boolean {
  const trimmed = prefix.trimEnd();
  if (!trimmed) return true;
  if (/\)\s*$/.test(trimmed) && /\b(?:if|while|for|switch|catch|with)\s*\([^)]*\)\s*$/.test(trimmed)) return true;
  return /(?:^|[^\w$])(?:return|throw|case|delete|void|typeof|instanceof|in|of|yield|await|else|do)$/.test(trimmed) ||
    /[=(:,;!&|?+\-*%^{[<>]$/.test(trimmed) || /=>\s*$/.test(trimmed);
}

export function captureSignature(
  lines: string[],
  startIdx: number,
  maxLines = 10,
): { signature: string; rawSignature: string; complete: boolean } {
  const firstLine = lines[startIdx] ?? '';
  const declaration = /^\s*(?:export\s+)?(?:interface|type)\s+/.test(firstLine);
  const isInterface = /^\s*(?:export\s+)?interface\s+/.test(firstLine);
  const isArrowDeclaration = /^\s*(?:export\s+)?const\s+/.test(firstLine);
  const python = /^\s*(?:async\s+)?def\s+/.test(firstLine);
  const rawParts: string[] = [];
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let quote = '';
  let escaped = false;
  let blockComment = false;
  let regex = false;
  let regexClass = false;
  let complete = false;
  let declarationArrow = '';
  for (let lineIndex = startIdx; lineIndex < Math.min(lines.length, startIdx + maxLines); lineIndex++) {
    const line = lines[lineIndex];
    rawParts.push(line);
    for (let column = 0; column < line.length; column++) {
      const ch = line[column];
      const next = line[column + 1];
      if (blockComment) {
        if (ch === '*' && next === '/') { blockComment = false; column++; }
        continue;
      }
      if (regex) {
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '[') regexClass = true;
        else if (ch === ']') regexClass = false;
        else if (ch === '/' && !regexClass) regex = false;
        continue;
      }
      if (quote) {
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '/' && next === '*') { blockComment = true; column++; continue; }
      if (ch === '/' && next === '/' || python && ch === '#') break;
      if (!python && ch === '/' && signatureRegexAllowed(line.slice(0, column))) { regex = true; regexClass = false; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '(') paren++;
      else if (ch === ')') paren--;
      else if (ch === '{' && (paren > 0 || declaration)) brace++;
      else if (ch === '}' && (paren > 0 || declaration)) brace--;
      else if (ch === '[') bracket++;
      else if (ch === ']') bracket--;
      if (isArrowDeclaration && !python && paren === 0 && brace === 0 && bracket === 0 && ch === '=' && next === '>') {
        declarationArrow = [...rawParts.slice(0, -1), line.slice(0, column + 2)].join('\n');
        rawParts[rawParts.length - 1] = line.slice(0, column + 2);
        complete = true;
        break;
      }
    }
    if (complete) break;
    const balanced = paren <= 0 && brace <= 0 && bracket <= 0 && !quote && !blockComment && !regex;
    const trimmed = stripDeclarationComments(line).trim();
    if (declaration) {
      if (isInterface && balanced && brace === 0 && rawParts.join('\n').includes('{')) { complete = true; break; }
      if (!isInterface && balanced && (trimmed.endsWith(';') || trimmed.endsWith('}') && !isArrowDeclaration)) {
        let next = lineIndex + 1;
        while (next < lines.length && !stripDeclarationComments(lines[next]).trim()) next++;
        if (!/^[|&]/.test(stripDeclarationComments(lines[next] ?? '').trim())) { complete = true; break; }
      }
      continue;
    }
    if (python && balanced && trimmed.endsWith(':')) { complete = true; break; }
    if (balanced && (trimmed.includes('{') || trimmed.includes('=>') || trimmed.endsWith(';') || trimmed.endsWith(':'))) { complete = true; break; }
    if (python && paren <= 0 && !trimmed.endsWith(':')) { complete = true; break; }
  }
  const rawSignature = declarationArrow || rawParts.join('\n');
  const signature = stripDeclarationComments(rawSignature).split('\n').map((line) => line.trim()).join(' ').replace(/\s+/g, ' ').trim();
  return { signature, rawSignature, complete };
}

/** Collect all file paths recursively under a directory. */
function collectFiles(dir: string, projectRoot: string, maxFiles = 5000, onIncomplete: () => void = () => {}): string[] {
  const result: string[] = [];
  const absDir = path.resolve(projectRoot, dir);
  // Containment check: ensure resolved path stays within projectRoot.
  // Without this, config.yaml can specify code_dirs: ['../../../etc'] to
  // recursively read arbitrary filesystem paths.
  const root = path.resolve(projectRoot);
  if (!absDir.startsWith(root + path.sep) && absDir !== root) { onIncomplete(); return result; }
  // Resolve symlinks and re-verify containment to prevent symlink bypass
  let realDir: string;
  try {
    realDir = fs.realpathSync(absDir);
  } catch (err: any) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn(`DocRelay: cannot resolve code directory ${absDir}:`, err instanceof Error ? err.message : err);
    }
    onIncomplete();
    return result;
  }
  if (!realDir.startsWith(root + path.sep) && realDir !== root) { onIncomplete(); return result; }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realDir);
  } catch (err: any) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      console.warn(`DocRelay: code directory not found: ${absDir}`);
    } else {
      console.warn(`DocRelay: cannot access code directory ${absDir}: ${err instanceof Error ? err.message : err} (${code ?? 'unknown'})`);
    }
    onIncomplete();
    return result;
  }
  if (!stat.isDirectory()) {
    onIncomplete();
    return result;
  }

  const stack: string[] = [realDir];
  const seenDirs = new Set<string>();
  while (stack.length > 0 && result.length <= maxFiles) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err: any) {
      console.warn(`DocRelay: cannot read directory ${current}:`, err instanceof Error ? err.message : err);
      onIncomplete();
      continue;
    }
    for (const entry of entries) {
      if (result.length > maxFiles) break;
      const fullPath = path.join(current, entry.name);
      // Skip hidden directories and common non-code dirs
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules' ||
            entry.name === 'dist' || entry.name === 'build' || entry.name === 'target' ||
            entry.name === '__pycache__' || entry.name === 'vendor') {
          continue;
        }
        // Resolve symlinks to detect directory cycles. entry.isDirectory()
        // follows symlinks, so a symlink loop (A->B->A) would cause repeated
        // entries — track real paths and skip already-visited directories.
        let realPath: string;
        try { realPath = fs.realpathSync(fullPath); } catch { continue; }
        if (seenDirs.has(realPath)) continue;
        seenDirs.add(realPath);
        stack.push(realPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SUPPORTED_EXTS.has(ext)) {
          result.push(fullPath);
        }
      }
    }
  }
  if (result.length > maxFiles) {
    onIncomplete();
    result.length = maxFiles;
  }
  return result;
}

/**
 * Extract a leading documentation block for a symbol. Returns undefined when
 * there is no qualifying docstring.
 *
 * The function is exported for unit testing.
 */
export function extractLeadingDocstring(lines: string[], defIdx: number, language: string): string | undefined {
  if (language === 'typescript' || language === 'javascript') {
    return extractTsJsDoc(lines, defIdx);
  }
  if (language === 'python') {
    return extractPythonDocstring(lines, defIdx);
  }
  if (language === 'go') {
    return extractLineDocComment(lines, defIdx, symbolNameFromDefinition(lines[defIdx], 'go'), '//');
  }
  if (language === 'rust') {
    return extractLineDocComment(lines, defIdx, undefined, '///');
  }
  return undefined;
}

function symbolNameFromDefinition(line: string, language: 'go'): string | undefined {
  if (language !== 'go') return undefined;
  return line.match(/^(?:func\s+(?:\([^)]*\)\s*)?|type\s+)(\w[\w\d_]*)/)?.[1];
}

function extractLineDocComment(lines: string[], defIdx: number, name: string | undefined, marker: '//' | '///'): string | undefined {
  let start = defIdx - 1;
  while (start >= 0 && lines[start].trimStart().startsWith(marker)) start--;
  start++;
  if (start === defIdx) return undefined;
  const block = lines.slice(start, defIdx).join('\n');
  if (name && !new RegExp(`^//\\s*${escapeRegExp(name)}(?:\\s|$)`, 'm').test(block)) return undefined;
  return block;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract the contiguous JSDoc block (`/** ... *​/`) immediately preceding the
 * symbol definition at `defIdx`. Ordinary single-line comments, blank lines
 * (at most one) and plain `/* ... *​/` (license headers) are skipped, so they
 * are never mistaken for a docstring. Returns undefined when no JSDoc block
 * qualifies.
 */
function extractTsJsDoc(lines: string[], defIdx: number): string | undefined {
  // Walk back over blank lines (max 1) and single-line comments above the def.
  let i = defIdx - 1;
  let blanks = 0;
  while (i >= 0) {
    const t = lines[i].trim();
    if (t === '') { blanks++; if (blanks > 1) return undefined; i--; continue; }
    if (t.startsWith('//')) { i--; continue; }
    break;
  }
  if (i < 0) return undefined;

  const end = i;
  const collected: string[] = [];
  let isDoc = false;
  let j = end;

  while (j >= 0) {
    const raw = lines[j];
    const t = raw.trimStart();
    if (j === end) {
      // Closing line must contain the block terminator.
      if (!t.includes('*/')) return undefined;
      // A single-line `/** ... *​/ ` block both opens and closes here.
      if (t.startsWith('/**')) {
        collected.unshift(raw);
        isDoc = true;
        break;
      }
      // Multi-line block: this is only the closing line.
      collected.unshift(raw);
    } else if (t.startsWith('/**')) {
      // Opening line of the JSDoc block — this is the start.
      collected.unshift(raw);
      isDoc = true;
      break;
    } else {
      // Interior line of the block: allow ` * ...` continuation lines and
      // inner whitespace. Anything else ends the candidate block.
      if (t.includes('*/')) break; // stop before an earlier block close
      const trimmed = raw.trim();
      if (trimmed === '') { collected.unshift(raw); j--; continue; }
      if (!t.startsWith('*') && !t.includes('/*')) return undefined;
      if (t.includes('/*') && !t.startsWith('/**')) break; // non-doc block above
      collected.unshift(raw);
    }
    j--;
  }

  return isDoc ? collected.join('\n') : undefined;
}

/**
 * Extract a Python function/class docstring — the string literal that is the
 * first statement in the body. Returns undefined when the body starts with
 * anything other than a `"""..."""` / `'''...'''` literal.
 */
function extractPythonDocstring(lines: string[], defIdx: number): string | undefined {
  const captured = captureSignature(lines, defIdx, 10_000);
  if (!captured.complete) return undefined;
  const headerEnd = findPythonBodyStart(lines, defIdx);
  if (!headerEnd || headerEnd.trailing) return undefined;
  const definitionIndent = lines[defIdx].length - lines[defIdx].trimStart().length;
  for (let i = headerEnd.line + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed && lines[i].length - lines[i].trimStart().length <= definitionIndent) return undefined;
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^("""|''')/);
    if (!m) return undefined; // first statement is not a string literal docstring
    const quote = m[1]; // the triple quote (""" or ''')
    const rest = trimmed.slice(3);
    // Single-line docstring: closing triple-quote on the same line.
    if (rest.includes(quote)) return trimmed;
    // Multi-line docstring: collect until the closing triple-quote.
    const collected = [trimmed];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      collected.push(l);
      if (l.includes(quote)) break;
    }
    return collected.join('\n');
  }
  return undefined;
}

/** Extract symbols from a single file using regex patterns. */
function extractFromFile(filePath: string, projectRoot: string, onError: () => void = () => {}): ExtractedSymbol[] {
  // Defend against symlinks inside legitimate code directories
  let realPath: string;
  try {
    realPath = fs.realpathSync(filePath);
    const root = path.resolve(projectRoot);
    if (!realPath.startsWith(root + path.sep) && realPath !== root) { onError(); return []; }
  } catch (err: any) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn(`DocRelay: cannot resolve source file ${filePath}:`, err instanceof Error ? err.message : err);
    }
    onError();
    return [];
  }
  // Guard against large files (generated bundles, minified vendor libs) that
  // would OOM when loaded into a string. All other file readers in the codebase
  // (inline.ts, standalone.ts, doc-scanner.ts, generated.ts, review.ts) cap at 10MB.
  let content: string;
  let fd: number | undefined;
  try {
    // Use fd-based read to avoid TOCTOU between stat and readFileSync
    fd = fs.openSync(realPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 10 * 1024 * 1024) { onError(); return []; }
    content = fs.readFileSync(fd, 'utf-8');
  } catch (err: any) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn(`DocRelay: cannot read source file ${realPath}:`, err instanceof Error ? err.message : err);
    }
    onError();
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const rules = RULES_BY_EXT[ext];
  if (!rules || rules.length === 0) return [];

  const language = detectLanguage(filePath);
  const relativePath = path.relative(projectRoot, filePath);
  // Guard against pathological files with millions of short lines that
  // would allocate a massive array from split. Pre-scan newline count
  // before splitting to avoid OOM from the array allocation itself.
  // (Round 14: the original round 5 fix used a post-split guard which
  // does not prevent the split from allocating the array.)
  const MAX_LINES = 100_000;
  let newlineCount = 1;
  for (let i = 0; i < content.length && newlineCount <= MAX_LINES + 1; i++) {
    if (content[i] === '\n') newlineCount++;
  }
  if (newlineCount > MAX_LINES) { onError(); return []; }
  const lines = content.split('\n');
  const symbols: ExtractedSymbol[] = [];
  const seen = new Set<string>();

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    for (const candidateRule of rules) {
      candidateRule.regex.lastIndex = 0;
      const match = candidateRule.regex.exec(line);
      if (match?.[1]) {
        const name = match[1];
        const { signature, rawSignature, complete: signatureComplete } = captureSignature(lines, lineIdx, 10_000);
        const typedArrow = /^export\s+const\s+\w[\w\d_$]*\s*:/.test(line) && /\)\s*(?::[^=]+)?\s*=>/.test(rawSignature);
    // Export order puts function expressions before generic constants. Preserve
    // whichever matching candidate is selected first; later duplicates are
    // removed using the canonical declaration kind below.
        const isFunction = /^export\s+const\s+\w[\w\d_$]*\s*=\s*(?:async\s*)?(?:\(|function)/.test(rawSignature) || typedArrow ||
          /^(?:const|let)\s+\w[\w\d_$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function)/.test(rawSignature);
        const kind = isFunction ? 'function' : candidateRule.kind;
        if (candidateRule.kind === 'variable' && isFunction) continue;
        if (candidateRule.kind === 'function' && kind === 'variable') continue;
        const key = `${lineIdx}:${name}:${kind}`;
        if (seen.has(key)) continue;
        seen.add(key);

        if (!signatureComplete) {
          console.warn(`DocRelay: signature for ${name} in ${relativePath} exceeds the structural capture limit`);
          onError();
        }

        // Capture a leading documentation block (JSDoc / Python docstring) if
        // present, so the scanner can build an `inline` doc_section for it.
        const docstring = extractLeadingDocstring(lines, lineIdx, language);

        symbols.push({
          name,
          kind,
          file: relativePath,
          line: lineIdx + 1,
          signature,
          raw_signature: rawSignature,
          language,
          ...(docstring ? { docstring } : {}),
          ...(() => {
            const capture = inspectSymbolBody(lines, lineIdx);
            if (!capture.complete) {
              console.warn(`DocRelay: implementation body for ${name} in ${relativePath} could not be captured completely`);
              onError();
            }
            return capture.body ? { body: capture.body } : {};
          })(),
        });
      }
    }
  }

  return symbols;
}

export class BuiltinExtractor implements SymbolExtractor {
  readonly name = 'builtin';
  lastExtractionComplete = true;

  async extract(dir: string, projectRoot: string, since?: number): Promise<ExtractedSymbol[]> {
    this.lastExtractionComplete = false;
    let complete = true;
    const files = collectFiles(dir, projectRoot, 5000, () => { complete = false; });
    const allSymbols: ExtractedSymbol[] = [];

    for (const file of files) {
      // Incremental scan: skip files not modified since the last scan.
      // A 1s tolerance is added because `since` is derived from a UTC-second
      // timestamp while mtimeMs has sub-second / local precision — a file
      // written in the same second as the previous scan could otherwise be
      // incorrectly skipped (missed scan).
      if (since !== undefined) {
        try {
          const st = fs.statSync(file);
          if (st.mtimeMs <= since + 1000) continue;
        } catch { continue; }
      }
      const syms = extractFromFile(file, projectRoot, () => { complete = false; });
      allSymbols.push(...syms);
    }

    // Deduplicate by (file, line, name, kind)
    this.lastExtractionComplete = complete;
    const seen = new Set<string>();
    return allSymbols.filter((s) => {
      const key = `${s.file}:${s.line}:${s.name}:${s.kind}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  async isAvailable(): Promise<boolean> {
    // Builtin extractor is always available — no external dependencies.
    return true;
  }
}
