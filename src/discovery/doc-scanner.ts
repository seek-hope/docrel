// src/discovery/doc-scanner.ts — Walk doc directories and parse with plugable parsers
import fs from 'node:fs';
import path from 'node:path';
import { getParser, type ParsedDocSection } from './doc-parser.js';
import { isIgnored } from '../utils/ignore.js';

import { createProgressReporter } from '../utils/progress.js';

export interface DocScanReport {
  totalSections: number;
  totalFiles: number;
  failedFiles: string[];
  /** Configured doc paths that do not exist — informational, NOT failures.
   *  The default `init` config lists `docs`, which many projects don't have;
   *  reporting it as a failure trains users to ignore real failures. */
  skippedMissing: string[];
  /** Project-relative paths of doc files that parsed SUCCESSFULLY (possibly
   *  yielding zero sections). Drives ghost-section pruning: rows for files
   *  NOT in this list (failed reads, ignored files) must be kept, otherwise
   *  a transient parser failure would mass-delete sections. */
  parsedFiles: string[];
  /** False when traversal was truncated or any configured document failed. */
  complete: boolean;
}

const MAX_FILES = 5000;

/**
 * Walk doc directories, pick the right parser by file extension,
 * parse all doc files, and return a flat list of sections.
 */
export async function scanDocs(
  docDirs: string[],
  projectRoot: string,
  classification: { generated?: string[]; architecture?: string[] } = {},
): Promise<{ sections: ParsedDocSection[]; report: DocScanReport }> {
  const sections: ParsedDocSection[] = [];
  const failedFiles: string[] = [];
  const skippedMissing: string[] = [];
  const parsedFiles: string[] = [];
  let complete = true;
  let totalFiles = 0;
  const matches = (file: string, prefix: string): boolean => {
    const normalizedFile = path.normalize(file);
    const normalizedPrefix = path.normalize(prefix).replace(/[\\/]+$/, '');
    return normalizedFile === normalizedPrefix || normalizedFile.startsWith(normalizedPrefix + path.sep);
  };
  const classify = (file: string, parsed: ParsedDocSection[]): ParsedDocSection[] => {
    const docType = classification.generated?.some((prefix) => matches(file, prefix)) ? 'generated'
      : classification.architecture?.some((prefix) => matches(file, prefix)) ? 'architecture'
        : 'standalone';
    return parsed.map((section) => ({ ...section, doc_type: docType }));
  };

  for (const docDir of docDirs) {
    const absDir = path.resolve(projectRoot, docDir);

    // Containment check: ensure resolved path stays within projectRoot.
    // Without this, config.yaml can specify doc_dirs: ['../../../etc'] to
    // walk arbitrary filesystem directories.
    const root = path.resolve(projectRoot);
    if (!absDir.startsWith(root + path.sep) && absDir !== root) {
      failedFiles.push(docDir);
      continue;
    }
    // Resolve symlinks and re-verify containment to prevent symlink bypass
    // (e.g. docs -> /etc would pass the lexical check above)
    let realDir: string;
    try {
      realDir = fs.realpathSync(absDir);
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        skippedMissing.push(docDir);
      } else {
        failedFiles.push(docDir);
      }
      continue;
    }
    if (!realDir.startsWith(root + path.sep) && realDir !== root) {
      failedFiles.push(docDir);
      continue;
    }

    // It might be a single file (e.g. README.md)
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absDir);
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        skippedMissing.push(docDir);
      } else {
        failedFiles.push(docDir);
      }
      continue;
    }

    if (stat.isFile()) {
      const relPath = path.relative(projectRoot, absDir);
      if (!isIgnored(relPath, projectRoot)) {
        totalFiles++;
        // Unsupported extensions are skipped silently — matching files in a
        // directory walk, where a stray non-doc file is not a failure either.
        if (getParser(path.extname(absDir).toLowerCase())) {
          const parsed = parseFile(absDir, projectRoot);
          if (parsed) {
            sections.push(...classify(relPath, parsed));
            parsedFiles.push(relPath);
          } else {
            // A configured doc file that fails to parse IS a failure, same as
            // one encountered in a directory walk — it was previously
            // reported nowhere, leaving its stale rows invisible.
            failedFiles.push(relPath);
          }
        }
      }
      continue;
    }

    if (!stat.isDirectory()) continue;

    // Recursively walk directory
    const collection = collectDocFiles(absDir, projectRoot);
    complete = complete && collection.complete;
    const files = collection.files;
    const reportProgress = createProgressReporter(files.length, `Scanning docs in ${docDir}`);
    for (const file of files) {
      if (totalFiles >= MAX_FILES) { complete = false; break; }
      totalFiles++;
      reportProgress(totalFiles);
      const parsed = parseFile(file, projectRoot);
      if (parsed) {
        sections.push(...classify(path.relative(projectRoot, file), parsed));
        parsedFiles.push(path.relative(projectRoot, file));
      } else {
        failedFiles.push(path.relative(projectRoot, file));
      }
    }
  }

  return {
    sections,
    report: { totalSections: sections.length, totalFiles, failedFiles, skippedMissing, parsedFiles, complete: complete && failedFiles.length === 0 },
  };
}

const MAX_DOC_FILE_SIZE = 10 * 1024 * 1024; // 10 MB, matches inline/standalone limits

function parseFile(absPath: string, projectRoot: string): ParsedDocSection[] | null {
  const ext = path.extname(absPath).toLowerCase();
  const parser = getParser(ext);
  if (!parser) return null;

  // F14: Verify symlink containment for individual doc files.
  // collectDocFiles() checks entry.isFile() which follows symlinks,
  // so a symlink like docs/secrets.md -> /etc/shadow would pass.
  // Resolve the real path and verify it stays within projectRoot.
  let realFile: string;
  try {
    realFile = fs.realpathSync(absPath);
    const root = path.resolve(projectRoot);
    if (!realFile.startsWith(root + path.sep) && realFile !== root) return null;
  } catch { return null; }

  let content: string;
  let fd: number | undefined;
  try {
    // F14 (round 3): Open canonical realFile instead of lexical absPath to
    // close the TOCTOU gap between realpathSync (line above) and openSync.
    // A concurrent symlink swap at absPath between the two calls could bypass
    // the containment check. Opening the canonical path ensures we operate on
    // the same inode that was validated.
    fd = fs.openSync(realFile, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size > MAX_DOC_FILE_SIZE) return null;
    content = fs.readFileSync(fd, 'utf-8');
  } catch (err) {
    // Log non-ENOENT errors so operators are aware of permission issues
    // (EACCES) or I/O errors (EIO) rather than silently skipping files.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn(`DocRelay: parseFile failed for ${absPath}:`, (err as NodeJS.ErrnoException)?.message ?? err);
    }
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
  }

  const relativePath = path.relative(projectRoot, absPath);
  return parser.parse(relativePath, content);
}

/** Collect all doc files recursively. Skips hidden dirs, common non-doc dirs, and .docrelayignore patterns. */
function collectDocFiles(dir: string, projectRoot: string): { files: string[]; complete: boolean } {
  const result: string[] = [];
  let complete = true;
  const supportedExts = new Set([
    '.md', '.mdx', '.rst', '.adoc', '.asciidoc', '.html', '.htm',
  ]);

  const stack: string[] = [dir];
  const seenDirs = new Set<string>();
  while (stack.length > 0 && result.length <= MAX_FILES) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err: any) {
      console.warn(`DocRelay: cannot read directory ${path.relative(projectRoot, current)}:`, err instanceof Error ? err.message : err);
      complete = false;
      continue;
    }
    for (const entry of entries) {
      if (result.length > MAX_FILES) break;
      const fullPath = path.join(current, entry.name);
      const relPath = path.relative(projectRoot, fullPath);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules' ||
            entry.name === 'dist' || entry.name === 'build' || entry.name === '.git') {
          continue;
        }
        // Skip directories matching .docrelayignore patterns
        if (isIgnored(relPath, projectRoot)) continue;
        // Resolve symlinks to detect directory cycles (entry.isDirectory()
        // follows symlinks). Track real paths to prevent infinite loops.
        let realPath: string;
        try { realPath = fs.realpathSync(fullPath); } catch { complete = false; continue; }
        if (seenDirs.has(realPath)) continue;
        seenDirs.add(realPath);
        // Push the canonical (real) path, not the lexical path. Between
        // realpathSync above and readdirSync below (when this path is later
        // popped from the stack), a concurrent symlink swap at the lexical
        // path could redirect to a different directory. Using the real path
        // closes this TOCTOU window.
        stack.push(realPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (supportedExts.has(ext) && !isIgnored(relPath, projectRoot)) {
          result.push(fullPath);
        }
      }
    }
  }

  if (result.length > MAX_FILES) {
    complete = false;
    result.length = MAX_FILES;
  }
  return { files: result, complete };
}
