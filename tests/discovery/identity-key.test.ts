import { describe, it, expect } from 'vitest';
import { identifySymbols } from '../../src/discovery/identity-key.js';
import type { ExtractedSymbol } from '../../src/extractors/interface.js';

const first: ExtractedSymbol = { file: 'src/a.ts', name: 'run', kind: 'function', line: 10, signature: 'function run(a: string): void', language: 'typescript' };
const second: ExtractedSymbol = { file: 'src/a.ts', name: 'run', kind: 'function', line: 20, signature: 'function run(a: number): void', language: 'typescript' };

describe('deterministic symbol identity keys', () => {
  it('assigns duplicate suffixes by signature independent of extractor order', () => {
    const forward = identifySymbols([first, second]);
    const reverse = identifySymbols([second, first]);
    expect(forward.map(({ id }) => id).sort()).toEqual(reverse.map(({ id }) => id).sort());
    expect(new Set(forward.map(({ id }) => id)).size).toBe(2);
    expect(forward.find(({ symbol }) => symbol === first)?.id).toBe(reverse.find(({ symbol }) => symbol === first)?.id);
  });

  it('deduplicates identical signatures and unsigned duplicate observations', () => {
    expect(identifySymbols([first, { ...first, line: 99 }])).toHaveLength(1);
    expect(identifySymbols([first, { ...first, signature: undefined }])).toHaveLength(1);
  });

  it('keeps signed overloads stable when unsigned observations are also present', () => {
    const observed = identifySymbols([second, { ...first, signature: undefined }, first]);
    expect(observed.map(({ symbol }) => symbol)).toEqual([second, first]);
    expect(observed.map(({ id }) => id)).toEqual(identifySymbols([first, second]).map(({ id }) => id));
    expect(new Set(observed.map(({ id }) => id)).size).toBe(2);
  });

  it('keeps different files and symbol kinds independent', () => {
    const other = { ...first, file: 'src/b.ts' };
    const differentKind = { ...first, kind: 'method' as const };
    expect(new Set(identifySymbols([first, other, differentKind]).map(({ id }) => id)).size).toBe(3);
  });
});
