import type { ExtractedSymbol } from '../extractors/interface.js';
import { symbolId, contentHash } from '../utils/hash.js';

export interface IdentifiedSymbol {
  symbol: ExtractedSymbol;
  id: string;
}

function escapeFqn(value: string): string {
  return value.replace(/::/g, '%3A%3A');
}

/** Assign overload/duplicate IDs deterministically from signatures, not from
 *  extractor traversal order. Codegraph and builtin extractors enumerate the
 *  same definitions in different orders; occurrence order must not turn a
 *  backend switch into a delete+create identity change. */
export function identifySymbols(symbols: ExtractedSymbol[]): IdentifiedSymbol[] {
  const groups = new Map<string, ExtractedSymbol[]>();
  for (const symbol of symbols) {
    if (!symbol || typeof symbol.file !== 'string' || typeof symbol.name !== 'string' ||
        typeof symbol.kind !== 'string' || typeof symbol.language !== 'string') continue;
    const key = `${symbol.file}\0${symbol.name}\0${symbol.kind}`;
    const group = groups.get(key) ?? [];
    group.push(symbol);
    groups.set(key, group);
  }
  const output: IdentifiedSymbol[] = [];
  for (const group of groups.values()) {
    const seenSignatures = new Set<string>();
    const ordered = [...group].sort((a, b) =>
      (a.signature ?? '').localeCompare(b.signature ?? '') || a.line - b.line);
    if (group.some((candidate) => candidate.signature)) {
      for (let i = group.length - 1; i >= 0; i--) {
        if (!ordered[i]?.signature) ordered.splice(i, 1);
      }
    }
    let occurrence = 0;
    for (const symbol of ordered) {
      const signatureHash = contentHash(symbol.signature ?? '');
      if (seenSignatures.has(signatureHash)) continue;
      if (seenSignatures.size > 0 && !symbol.signature) continue;
      seenSignatures.add(signatureHash);
      occurrence++;
      const fqn = `${escapeFqn(symbol.file)}::${escapeFqn(symbol.name)}${occurrence > 1 ? `::#${occurrence}` : ''}`;
      output.push({ symbol, id: symbolId(symbol.language, fqn, symbol.kind) });
    }
  }
  return output;
}
