import fs from 'node:fs';
import path from 'node:path';
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_SOURCE_LINES = 100_000;
const MAX_DEFINITION_LINES = 10_000;

interface ScanState {
  quote: string;
  escaped: boolean;
  lineComment: boolean;
  blockComment: boolean;
  templateExpressionDepths: number[];
}

/** Locate a function body's opening brace without confusing parameter/return
 *  object types with the implementation. Unknown syntax yields no body. */
function bodyOpen(lines: string[], definitionLine: number): { line: number; column: number; expression?: boolean } | undefined {
  let paren = 0;
  let bracket = 0;
  let sawParameters = false;
  let returnTypeBrace = 0;
  let regex = false;
  let regexClass = false;
  let regexEscaped = false;
  const state: ScanState = { quote: '', escaped: false, lineComment: false, blockComment: false, templateExpressionDepths: [] };
  for (let i = definitionLine; i < Math.min(lines.length, definitionLine + MAX_DEFINITION_LINES); i++) {
    state.lineComment = false;
    const line = lines[i];
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1];
      if (regex) {
        if (regexEscaped) { regexEscaped = false; continue; }
        if (ch === '\\') { regexEscaped = true; continue; }
        if (ch === '[') regexClass = true;
        else if (ch === ']') regexClass = false;
        else if (ch === '/' && !regexClass) regex = false;
        continue;
      }
      if (skipTrivia(line, j, state)) {
        if (state.lineComment) break;
        if ((state.quote && state.escaped) || (ch === '/' && (next === '/' || next === '*')) || (ch === '*' && next === '/')) j++;
        continue;
      }
      if (state.quote) continue;
      if (!state.blockComment && ch === '/' && next !== '/' && next !== '*' && regexAllowedAfter(line.slice(0, j))) {
        regex = true;
        regexClass = false;
        continue;
      }
      if (returnTypeBrace > 0) {
        if (ch === '{') returnTypeBrace++;
        else if (ch === '}') returnTypeBrace--;
        continue;
      }
      if (ch === '(') { paren++; sawParameters = true; }
      else if (ch === ')') paren--;
      else if (ch === '[') bracket++;
      else if (ch === ']') bracket--;
      else if (ch === '=' && next === '>' && paren === 0 && bracket === 0) {
        for (let k = i; k < Math.min(lines.length, i + 2); k++) {
          const candidate = k === i ? line.slice(j + 2) : lines[k];
          const start = candidate.search(/\S/);
          if (start >= 0) return { line: k, column: k === i ? j + 2 + start : start, expression: true };
        }
        return undefined;
      }
      if (ch === '{' && paren === 0 && bracket === 0 && sawParameters) {
        const prefix = line.slice(0, j).trimEnd();
        if (/[:|&]\s*$/.test(prefix)) returnTypeBrace = 1;
        else return { line: i, column: j };
      }
      if (paren < 0) return undefined;
    }
  }
  return undefined;
}

function skipTrivia(line: string, index: number, state: ScanState): boolean {
  const ch = line[index];
  const next = line[index + 1];
  if (state.lineComment) return true;
  if (state.blockComment) {
    if (ch === '*' && next === '/') state.blockComment = false;
    return true;
  }
  if (state.escaped) { state.escaped = false; return true; }
  if (state.quote) {
    if (ch === '\\') { state.escaped = true; return true; }
    if (ch === state.quote) state.quote = '';
    return true;
  }
  if (ch === '/' && next === '/') { state.lineComment = true; return true; }
  if (ch === '/' && next === '*') { state.blockComment = true; return true; }
  if (ch === '"' || ch === "'" || ch === '`') { state.quote = ch; return true; }
  return false;
}

function regexAllowedAfter(prefix: string): boolean {
  const trimmed = prefix.trimEnd();
  if (!trimmed) return true;
  if (/\)\s*$/.test(trimmed) && /\b(?:if|while|for|switch|catch|with)\s*\([^)]*\)\s*$/.test(trimmed)) return true;
  return /(?:^|[^\w$])(?:return|throw|case|delete|void|typeof|instanceof|in|of|yield|await|else|do)$/.test(trimmed) ||
    /[=(:,;!&|?+\-*%^{[<>]$/.test(trimmed) || /=>\s*$/.test(trimmed);
}

function normalizeCode(text: string): string {
  let output = '';
  let quote = '';
  let escaped = false;
  let braceDepth = 0;
  let regex = false;
  let regexClass = false;
  const templateExpressionDepths: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (regex) {
      output += ch;
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '[') regexClass = true;
      if (ch === ']') regexClass = false;
      if (ch === '/' && !regexClass) regex = false;
      continue;
    }
    if (quote) {
      output += ch;
      if (quote.length === 3 && text.startsWith(quote, i)) {
        output += quote.slice(1);
        i += 2;
        quote = '';
        continue;
      }
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (quote.length === 1 && quote !== '`' && (text.startsWith('"""', i - 1) || text.startsWith("'''", i - 1))) continue;
      if (quote === '`' && ch === '$' && text[i + 1] === '{') {
        output += '{';
        templateExpressionDepths.push(braceDepth);
        braceDepth++;
        quote = '';
        i++;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (/\s/.test(ch)) continue;
    const triple = text.startsWith('"""', i) ? '"""' : text.startsWith("'''", i) ? "'''" : '';
    if (triple) {
      quote = triple;
      output += triple;
      i += 2;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i + 2);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (ch === '/' && regexAllowedAfter(text.slice(0, i))) { regex = true; output += ch; continue; }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    if (ch === '{') braceDepth++;
    if (ch === '}') {
      braceDepth--;
      if (templateExpressionDepths.length > 0 && braceDepth === templateExpressionDepths.at(-1)) {
        templateExpressionDepths.pop();
        quote = '`';
      }
    }
    output += ch;
  }
  return output;
}

function capturePythonBody(lines: string[], definitionLine: number): string {
  const baseIndent = lines[definitionLine].length - lines[definitionLine].trimStart().length;
  let output = '';
  let quote = '';
  let escaped = false;
  let leadingDoc = false;
  let sawStatement = false;
  let atLineStart = true;
  let brackets = 0;
  for (let lineIndex = definitionLine + 1; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    if (atLineStart && !quote) {
      if (!line.trim()) {
        output += '\n';
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent <= baseIndent && brackets === 0) break;
    }
    for (let column = 0; column < line.length; column++) {
      const ch = line[column];
      if (quote) {
        output += ch;
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (quote.length === 3 && line.startsWith(quote, column)) {
          output += quote.slice(1);
          column += 2;
          quote = '';
          if (leadingDoc) { leadingDoc = false; sawStatement = true; output = ''; }
          continue;
        }
        if (quote.length === 1 && ch === quote) quote = '';
        continue;
      }
      if (ch === '#') {
        if (!atLineStart && !sawStatement && brackets === 0) { output = ''; sawStatement = true; }
        break;
      }
      if (ch === ' ' || ch === '\t') {
        if (!atLineStart) output += ch;
        continue;
      }
      if (atLineStart && !sawStatement && brackets === 0 && (ch === '"' || ch === "'")) {
        const triple = line.startsWith(ch.repeat(3), column) ? ch.repeat(3) : ch;
        quote = triple;
        output += triple;
        column += triple.length - 1;
        leadingDoc = true;
        sawStatement = true;
        atLineStart = false;
        continue;
      }
      if (leadingDoc && output.endsWith(quote)) {
        output = '';
        leadingDoc = false;
      }
      atLineStart = false;
      sawStatement = true;
      const triple = line.startsWith('"""', column) ? '"""' : line.startsWith("'''", column) ? "'''" : '';
      if (triple || ch === '"' || ch === "'") {
        quote = triple || ch;
        output += quote;
        column += quote.length - 1;
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') brackets++;
      if (ch === ')' || ch === ']' || ch === '}') brackets = Math.max(0, brackets - 1);
      output += ch;
    }
    if (quote) output += '\n';
    else {
      if (leadingDoc) { output = ''; leadingDoc = false; sawStatement = false; }
      atLineStart = true;
      if (brackets > 0) output += '\n';
    }
  }
  if (quote) return '';
  return normalizeCode(output);
}

export function findPythonBodyStart(lines: string[], definitionLine: number): { line: number; column: number; trailing: string } | undefined {
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = definitionLine; i < lines.length; i++) {
    const line = lines[i];
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (quote) {
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '#') break;
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth--;
      else if (ch === ':' && depth === 0) {
        const rest = line.slice(j + 1);
        let trailing = '';
        let trailingQuote = '';
        let trailingEscaped = false;
        for (let k = 0; k < rest.length; k++) {
          const current = rest[k];
          if (trailingQuote) {
            trailing += current;
            if (trailingEscaped) { trailingEscaped = false; continue; }
            if (current === '\\') { trailingEscaped = true; continue; }
            if (current === trailingQuote) trailingQuote = '';
            continue;
          }
          if (current === '#') break;
          if (current === '"' || current === "'") trailingQuote = current;
          trailing += current;
        }
        return { line: i, column: j + 1, trailing: trailing.trim() };
      }
    }
  }
  return undefined;
}

/** Return the first closing delimiter in an expression body. Strings,
 *  templates and comments are opaque; nested delimiters stay in the body. */
function captureExpressionBody(lines: string[], startLine: number, startColumn: number): { body?: string; complete: boolean } {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack: string[] = [];
  let regex = false;
  let regexClass = false;
  let output = '';
  let quote = '';
  let escaped = false;
  let blockComment = false;
  const templateDepths: number[] = [];
  for (let i = startLine; i < Math.min(lines.length, startLine + MAX_DEFINITION_LINES); i++) {
    const line = lines[i];
    for (let j = i === startLine ? startColumn : 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1];
      if (blockComment) {
        output += ch;
        if (ch === '*' && next === '/') { output += next; blockComment = false; j++; }
        continue;
      }
      if (regex) {
        output += ch;
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '[') regexClass = true;
        if (ch === ']') regexClass = false;
        if (ch === '/' && !regexClass) regex = false;
        continue;
      }
      if (quote) {
        output += ch;
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (quote === '`' && ch === '$' && next === '{') {
          output += '{'; stack.push('}'); templateDepths.push(stack.length); quote = ''; j++; continue;
        }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { output += '/*'; blockComment = true; j++; continue; }
      if (ch === '/' && regexAllowedAfter(output)) { regex = true; output += ch; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; output += ch; continue; }
      if (pairs[ch]) { stack.push(pairs[ch]); output += ch; continue; }
      if (ch === ')' || ch === ']' || ch === '}') {
        if (stack.at(-1) === ch) {
          stack.pop(); output += ch;
          if (templateDepths.at(-1) === stack.length + 1 && ch === '}') {
            templateDepths.pop(); quote = '`';
          }
          continue;
        }
        return { body: normalizeCode(output), complete: true };
      }
      if (ch === ',' && stack.length === 0) return { body: normalizeCode(output), complete: true };
      if (ch === ';' && stack.length === 0) return { body: normalizeCode(output), complete: true };
      output += ch;
    }
    if (quote || blockComment || stack.length > 0) output += '\n';
    else if (i + 1 < lines.length && /^(?:\.|\(|\{|\[|`|\?|:|&&|\|\|)/.test(lines[i + 1].trim())) output += '\n';
    else return { body: normalizeCode(output), complete: true };
  }
  return { complete: false };
}

/** Body capture includes a completeness bit so unsupported or truncated
 *  syntax cannot look like an unchanged implementation. */
export interface SymbolBodyCapture {
  body?: string;
  complete: boolean;
}

export function inspectSymbolBody(lines: string[], definitionLine: number): SymbolBodyCapture {
  if (definitionLine < 0 || definitionLine >= lines.length) return { complete: false };
  const first = lines[definitionLine];
  if (/^\s*(?:export\s+)?(?:interface|type)\s+/.test(first)) return { body: '', complete: true };
  if (first.match(/^\s*(?:async\s+)?def\s+/) || first.match(/^\s*class\s+/)) {
    const headerEnd = findPythonBodyStart(lines, definitionLine);
    if (!headerEnd) return { complete: false };
    const trailing = headerEnd.trailing;
    if (trailing) return { body: normalizeCode(trailing), complete: true };
    return { body: capturePythonBody(lines, headerEnd.line), complete: true };
  }
  const open = bodyOpen(lines, definitionLine);
  if (!open) return { body: '', complete: true };
  if (open.expression) return captureExpressionBody(lines, open.line, open.column);
  const output: string[] = [];
  let depth = 0;
  const state: ScanState = { quote: '', escaped: false, lineComment: false, blockComment: false, templateExpressionDepths: [] };
  let regex = false;
  let regexClass = false;
  for (let i = open.line; i < Math.min(lines.length, open.line + MAX_DEFINITION_LINES); i++) {
    state.lineComment = false;
    const line = lines[i];
    for (let j = i === open.line ? open.column : 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1];
      if (state.lineComment) break;
      if (state.blockComment) {
        if (ch === '*' && next === '/') { state.blockComment = false; j++; }
        continue;
      }
      if (regex) {
        output.push(ch);
        if (state.escaped) { state.escaped = false; continue; }
        if (ch === '\\') { state.escaped = true; continue; }
        if (ch === '[') regexClass = true;
        if (ch === ']') regexClass = false;
        if (ch === '/' && !regexClass) regex = false;
        continue;
      }
      if (state.quote) {
        output.push(ch);
        if (state.escaped) { state.escaped = false; continue; }
        if (ch === '\\') { state.escaped = true; continue; }
        if (state.quote === '`' && ch === '$' && next === '{') {
          state.templateExpressionDepths.push(depth);
          output.push('{'); depth++; j++; state.quote = ''; continue;
        }
        if (ch === state.quote) state.quote = '';
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { state.blockComment = true; j++; continue; }
      if (ch === '/' && regexAllowedAfter(output.join(''))) { regex = true; output.push(ch); continue; }
      if (ch === '"' || ch === "'" || ch === '`') { state.quote = ch; output.push(ch); continue; }
      if (ch === '{') { depth++; if (depth === 1) continue; }
      if (ch === '}') {
        depth--;
        if (state.templateExpressionDepths.length > 0 && depth === state.templateExpressionDepths.at(-1)) {
          state.templateExpressionDepths.pop(); state.quote = '`'; output.push(ch); continue;
        }
        if (depth === 0) return { body: normalizeCode(output.join('')), complete: true };
        if (depth < 0) return { complete: false };
      }
      if (depth > 0) output.push(ch);
    }
    if (state.quote) output.push('\n');
  }
  return { complete: false };
}

/** Return a normalized implementation fingerprint, or an empty string when
 *  the syntax has no body. Use inspectSymbolBody when completeness matters. */
export function captureSymbolBody(lines: string[], definitionLine: number): string {
  return inspectSymbolBody(lines, definitionLine).body ?? '';
}

export function addBodyFingerprint(symbol: {
  file: string; line: number; signature?: string; raw_signature?: string;
}, projectRoot: string): { body?: string } {
  if (!Number.isInteger(symbol.line) || symbol.line < 1) return {};
  const root = path.resolve(projectRoot);
  const resolved = path.resolve(root, symbol.file);
  if (!resolved.startsWith(root + path.sep)) return {};
  try {
    const real = fs.realpathSync(resolved);
    if (!real.startsWith(root + path.sep)) return {};
    const fd = fs.openSync(real, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return {};
      const text = fs.readFileSync(fd, 'utf-8');
      let count = 1;
      for (let i = 0; i < text.length && count <= MAX_SOURCE_LINES; i++) if (text[i] === '\n') count++;
      if (count > MAX_SOURCE_LINES) return {};
      const body = captureSymbolBody(text.split('\n'), symbol.line - 1);
      return body ? { body } : {};
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return {};
  }
}