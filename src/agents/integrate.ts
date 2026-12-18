/**
 * Agent integration — config generation for each supported agent.
 *
 * Generates rules-file sections, MCP server configuration, and shell wrappers
 * so that DocRelay is automatically available in the user's coding agent.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AgentKind } from './detector.js';

export interface IntegrationResult {
  agent: AgentKind;
  filesCreated: string[];
  summary: string;
}

// ── MCP server entry for .mcp.json ───────────────────────────────────
// `docrelay` (no dash) is not a published npm package — the MCP server must
// be launched through the published `doc-relay` package's `mcp` subcommand.
const DOCRELAY_MCP_ENTRY = {
  docrelay: {
    command: 'npx',
    args: ['-y', 'doc-relay', 'mcp'],
  },
};

// ── CLAUDE.md section ────────────────────────────────────────────────
const CLAUDE_DOCRELAY_SECTION = `

## DocRelay — Code-Documentation Sync

DocRelay tracks code symbols and their linked documentation, keeping everything
in sync as the codebase evolves.

### SessionStart
Run \`doc-relay status\` at the beginning of each session to see current
documentation health (symbols tracked, docs linked, stale docs).

### PostToolUse
After using Edit or Write tools, consider whether the change affects
documentation. Run \`doc-relay impact <changed-file>\` to see which doc sections
reference the modified code.

### Available MCP Tools
| Tool | Purpose |
|------|---------|
| \`docrelay_status\` | Coverage, local sync, and durable verification |
| \`docrelay_check\` | Verify current docs against the accepted baseline |
| \`docrelay_impact\` | Show docs affected by changed files |
| \`docrelay_sync\` | Sync docs for a specific symbol |
| \`docrelay_link\` | Create or delete symbol-to-doc mappings |
| \`docrelay_diff\` | Show change history for a symbol |
| \`docrelay_scan\` | Rescan codebase and re-link docs |

### CLI Quick Reference
\`\`\`
doc-relay status              # Coverage and verification
doc-relay check --fresh       # Verify current worktree
doc-relay check --strict --fresh # Gate unreviewed drift
doc-relay impact src/foo.ts   # What docs are affected?
doc-relay sync --symbol <id>  # Sync docs for a symbol
doc-relay scan                # Rescan codebase
\`\`\`
`;

// ── AGENTS.md section (Codex) ────────────────────────────────────────
// Codex reads AGENTS.md (project-root chain + ~/.codex/AGENTS.md) — NOT
// .claude/CODEX.md. The section is workflow prose (no Claude hook names).
const CODEX_DOCRELAY_SECTION = `

## DocRelay — Code-Documentation Sync

DocRelay tracks code symbols and their linked documentation, keeping everything
in sync as the codebase evolves.

- At session start, run \`doc-relay status\` to see documentation health.
- After code changes, run \`doc-relay impact <file>\` to check affected docs.
- Run \`doc-relay check --strict --fresh\` before committing to verify the accepted baseline.
- Prefer the \`docrelay_*\` MCP tools when connected (status, check, impact,
  sync, scan, review) over shelling out.

### CLI Quick Reference
\`\`\`
doc-relay status              # Coverage and verification
doc-relay check --fresh       # Verify current worktree
doc-relay check --strict --fresh # Gate unreviewed drift
doc-relay impact src/foo.ts   # What docs are affected?
doc-relay sync --symbol <id>  # Sync docs for a symbol
doc-relay scan                # Rescan codebase
\`\`\`
`;

// ── OPENCODE.md section ──────────────────────────────────────────────
const OPENCODE_DOCRELAY_SECTION = `

## DocRelay — Code-Documentation Sync

DocRelay tracks code symbols and their linked documentation. Add it as an MCP
server to get documentation health tools in your OpenCode session.

### MCP Configuration
Already added to your \`opencode.json\`:
\`\`\`json
{
  "mcp": {
    "docrelay": {
      "type": "local",
      "command": ["npx", "-y", "doc-relay", "mcp"],
      "enabled": true
    }
  }
}
\`\`\`

### CLI Quick Reference
\`\`\`
doc-relay status              # Coverage and verification
doc-relay check --fresh       # Verify current worktree
doc-relay check --strict --fresh # Gate unreviewed drift
doc-relay impact src/foo.ts   # What docs are affected?
doc-relay sync --symbol <id>  # Sync docs for a symbol
doc-relay scan                # Rescan codebase
\`\`\`
`;

// ── Oh My Pi section ─────────────────────────────────────────────────
const PI_DOCRELAY_SECTION = `# DocRelay — Code-Documentation Sync

DocRelay keeps your code symbols and documentation in sync.

## Shell Alias (recommended)
Add this to your shell profile (~/.zshrc or ~/.bashrc):

\`\`\`sh
alias docrelay='npx -y doc-relay'
\`\`\`

## Commands
| Command | Purpose |
|---------|---------|
| \`doc-relay status\` | Coverage and verification |
| \`doc-relay check --fresh\` | Verify current worktree |
| \`doc-relay check --strict --fresh\` | Gate unreviewed drift |
| \`doc-relay impact <file>\` | Docs affected by change |
| \`doc-relay sync --symbol <id>\` | Sync docs for symbol |
| \`doc-relay scan\` | Rescan codebase |
`;

// ── Generic instructions (unknown agent) ─────────────────────────────
const GENERIC_INSTRUCTIONS = `# DocRelay Agent Integration

DocRelay is a code-documentation relational sync system. It tracks symbols
(function, classes, etc.) and their linked documentation, keeping them in
sync as the codebase changes.

## Setup

### 1. MCP Server (if your agent supports MCP)
Add this to your MCP configuration:
\`\`\`json
{
  "mcpServers": {
    "docrelay": {
      "command": "npx",
      "args": ["-y", "doc-relay", "mcp"]
    }
  }
}
\`\`\`

### 2. Shell Alias
\`\`\`sh
alias docrelay='npx -y doc-relay'
\`\`\`

### 3. Recommended Workflow
- At session start, run \`doc-relay status\` to see documentation health
- After code changes, run \`doc-relay impact <file>\` to check affected docs
- Run \`doc-relay check --strict --fresh\` before committing to verify the accepted baseline

## Available Tools
| Tool | Purpose |
|------|---------|
| \`docrelay_status\` | Coverage and verification |
| \`docrelay_check\` | Verify against accepted baseline |
| \`docrelay_impact\` | Docs affected by changed files |
| \`docrelay_sync\` | Sync docs for a symbol |
| \`docrelay_link\` | Map symbols to docs |
| \`docrelay_diff\` | Change history for a symbol |
| \`docrelay_scan\` | Rescan codebase |

## CLI Commands
\`\`\`
doc-relay status              # Coverage and verification
doc-relay check --fresh       # Verify current worktree
doc-relay check --strict --fresh # Gate unreviewed drift
doc-relay impact src/foo.ts   # Impact analysis
doc-relay sync --symbol <id>  # Sync docs
doc-relay scan                # Rescan
\`\`\`
`;

// ── Append helpers ───────────────────────────────────────────────────

const MAX_RULES_FILE_SIZE = 1_048_576; // 1 MB — rules files are typically < 10 KB

function readFileWithSizeLimit(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > MAX_RULES_FILE_SIZE) {
      console.warn(`DocRelay: ${filePath} exceeds ${MAX_RULES_FILE_SIZE} bytes — skipping integration`);
      return null;
    }
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

function appendToRulesFile(
  rulesPath: string,
  section: string,
  sectionMarker: string,
): boolean {
  // F22: Guard against empty sectionMarker — anyString.includes('') is
  // always true, causing silent idempotency bypass. Current callers pass
  // non-empty constants, but this provides defense-in-depth.
  if (!sectionMarker || sectionMarker.trim() === '') {
    throw new Error('sectionMarker must not be empty');
  }

  let existing = '';
  if (fs.existsSync(rulesPath)) {
    const content = readFileWithSizeLimit(rulesPath);
    if (content === null) return false;
    existing = content;
  }

  // Idempotent: skip if section marker is already present
  if (existing.includes(sectionMarker)) return false;

  const dir = path.dirname(rulesPath);
  fs.mkdirSync(dir, { recursive: true });

  // Ensure a trailing newline before appending
  const content = existing.endsWith('\n') ? existing + section : existing + '\n' + section;
  fs.writeFileSync(rulesPath, content, 'utf-8');
  return true;
}

function upsertMcpJson(projectRoot: string): boolean {
  return upsertMcpJsonFile(path.join(projectRoot, '.mcp.json'), 'mcpServers', DOCRELAY_MCP_ENTRY.docrelay);
}

/**
 * Merge the docrelay server entry into an MCP JSON config at an arbitrary
 * path (each agent has its own location: .mcp.json, .cursor/mcp.json,
 * .gemini/settings.json, .agents/mcp_config.json, .kiro/settings/mcp.json,
 * opencode.json). `topKey` is the server-map key ('mcpServers' everywhere
 * except OpenCode's 'mcp'). Never overwrites an unparseable file.
 */
function upsertMcpJsonFile(mcpPath: string, topKey: 'mcpServers' | 'mcp', entry: Record<string, unknown>): boolean {
  let mcpConfig: Record<string, unknown> & { mcpServers?: Record<string, unknown>; mcp?: Record<string, unknown> };
  if (fs.existsSync(mcpPath)) {
    try {
      const stat = fs.statSync(mcpPath);
      if (stat.size > MAX_RULES_FILE_SIZE) {
        console.warn(`DocRelay: ${mcpPath} exceeds ${MAX_RULES_FILE_SIZE} bytes — skipping MCP integration`);
        return false;
      }
      const raw = fs.readFileSync(mcpPath, 'utf-8');
      const parsed = JSON.parse(raw);
      // JSON.parse can return null for valid JSON input "null" — reject it.
      if (typeof parsed !== 'object' || parsed === null) {
        console.warn(`DocRelay: ${mcpPath} does not contain a JSON object — skipping MCP integration`);
        return false;
      }
      mcpConfig = parsed as { mcpServers?: Record<string, unknown> };
    } catch (err: any) {
      // File exists but is not valid JSON — do NOT overwrite it with a
      // fresh config (that would destroy all other MCP server entries).
      console.warn(`DocRelay: cannot parse ${mcpPath}:`, err instanceof Error ? err.message : err);
      console.warn(`DocRelay: skipping MCP integration — fix or remove ${mcpPath} and re-run.`);
      return false;
    }
  } else {
    mcpConfig = {};
  }

  if (!mcpConfig[topKey]) {
    mcpConfig[topKey] = {};
  }

  const serverMap = mcpConfig[topKey];
  if (serverMap.docrelay) return false; // already present

  serverMap.docrelay = entry;
  fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
  fs.writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2) + '\n', 'utf-8');
  return true;
}

/** OpenCode's local-server shape (opencode.json, top-level "mcp" key). */
const OPENCODE_MCP_ENTRY = {
  type: 'local',
  command: ['npx', '-y', 'doc-relay', 'mcp'],
  enabled: true,
};

/** Dry-run probe shared by the per-agent integrators: would the docrelay
 *  entry be added to the MCP JSON at this path? */
function mcpEntryMissing(mcpPath: string, topKey: 'mcpServers' | 'mcp'): boolean {
  const mcpContent = readFileWithSizeLimit(mcpPath);
  if (mcpContent !== null) {
    try {
      const m = JSON.parse(mcpContent);
      // Guard against JSON.parse returning null (valid JSON input "null").
      if (typeof m === 'object' && m !== null) {
        return !(m[topKey]?.docrelay);
      }
    } catch { /* missing or invalid */ }
  }
  return true;
}

// ── Per-agent integration ────────────────────────────────────────────

/** Idempotency probe for an existing [mcp_servers.docrelay] TOML table. */
const CODEX_MCP_TABLE_RE = /^\s*\[mcp_servers\.docrelay\]\s*$/m;

const CODEX_MCP_TOML_BLOCK = `[mcp_servers.docrelay]
command = "npx"
args = ["-y", "doc-relay", "mcp"]
`;

/**
 * Codex integration. Codex reads AGENTS.md for instructions and
 * .codex/config.toml ([mcp_servers.<name>] TOML tables) for MCP servers —
 * NOT .claude/CODEX.md and NOT .mcp.json (those are Claude Code/Cursor
 * conventions an earlier DocRelay version mistakenly used for Codex).
 */
function integrateCodex(projectRoot: string, dryRun: boolean): IntegrationResult {
  const files: string[] = [];
  const notes: string[] = [];
  const SECTION_MARKER = '## DocRelay — Code-Documentation Sync';
  const rulesPath = path.join(projectRoot, 'AGENTS.md');
  const codexDir = path.join(projectRoot, '.codex');
  const tomlPath = path.join(codexDir, 'config.toml');

  if (!dryRun) {
    const added = appendToRulesFile(rulesPath, CODEX_DOCRELAY_SECTION, SECTION_MARKER);
    if (added) files.push(rulesPath);

    const existingToml = readFileWithSizeLimit(tomlPath) ?? '';
    if (!CODEX_MCP_TABLE_RE.test(existingToml)) {
      fs.mkdirSync(codexDir, { recursive: true });
      // Appending a complete [table] block at EOF is always valid TOML:
      // a table header starts a fresh table regardless of what precedes it.
      const sep = existingToml.length === 0 ? '' : existingToml.endsWith('\n') ? '\n' : '\n\n';
      fs.writeFileSync(tomlPath, existingToml + sep + CODEX_MCP_TOML_BLOCK, 'utf-8');
      files.push(tomlPath);
    }
  } else {
    const existing = readFileWithSizeLimit(rulesPath);
    if (existing === null || !existing.includes(SECTION_MARKER)) files.push(rulesPath);
    const existingToml = readFileWithSizeLimit(tomlPath) ?? '';
    if (!CODEX_MCP_TABLE_RE.test(existingToml)) files.push(tomlPath);
  }

  // Migration aid: an earlier DocRelay wrote .claude/CODEX.md for Codex —
  // a file Codex never reads. Point it out instead of silently leaving it.
  const legacyPath = path.join(projectRoot, '.claude', 'CODEX.md');
  if (fs.existsSync(legacyPath)) {
    const legacy = readFileWithSizeLimit(legacyPath);
    if (legacy && legacy.includes(SECTION_MARKER)) {
      notes.push('legacy .claude/CODEX.md (from an older DocRelay) is not read by Codex — safe to delete');
    }
  }

  const rel = (f: string) => path.relative(projectRoot, f);
  const wrote = files.length > 0 ? files.map(rel).join(', ') : 'already integrated';
  return {
    agent: 'codex',
    filesCreated: files,
    summary: [wrote, ...notes].join(' — '),
  };
}

function integrateClaudeCode(
  projectRoot: string,
  dryRun: boolean,
  agentKind: AgentKind = 'claude-code',
  rulesFileName: string = 'CLAUDE.md',
): IntegrationResult {
  const files: string[] = [];
  const CLAUDE_SECTION_MARKER = '## DocRelay — Code-Documentation Sync';

  // Prefer project-root rules file; fall back to .claude/<rulesFile>
  const rootRules = path.join(projectRoot, rulesFileName);
  const dotRules = path.join(projectRoot, '.claude', rulesFileName);
  const rulesPath = fs.existsSync(rootRules) ? rootRules : dotRules;

  if (!dryRun) {
    const added = appendToRulesFile(rulesPath, CLAUDE_DOCRELAY_SECTION, CLAUDE_SECTION_MARKER);
    if (added) files.push(rulesPath);

    const mcpAdded = upsertMcpJson(projectRoot);
    if (mcpAdded) files.push(path.join(projectRoot, '.mcp.json'));
  } else {
    // Dry-run: predict what would happen
    const existing = readFileWithSizeLimit(rulesPath);
    if (existing === null || !existing.includes(CLAUDE_SECTION_MARKER)) files.push(rulesPath);

    const mcpPath = path.join(projectRoot, '.mcp.json');
    let hasDocrel = false;
    const mcpContent = readFileWithSizeLimit(mcpPath);
    if (mcpContent !== null) {
      try {
        const m = JSON.parse(mcpContent);
        // Guard against JSON.parse returning null (valid JSON input "null").
        // Without this, accessing m.mcpServers on null throws TypeError,
        // which the catch treats as "missing" — but upsertMcpJson correctly
        // detects null and skips modification, causing a dry-run vs actual
        // behavior discrepancy.
        if (typeof m === 'object' && m !== null) {
          hasDocrel = !!(m.mcpServers?.docrelay);
        }
      } catch { /* missing or invalid */ }
    }
    if (!hasDocrel) files.push(mcpPath);
  }

  const agentName = agentKind === 'codex' ? 'Codex' : 'Claude Code';
  return {
    agent: agentKind,
    filesCreated: files,
    summary: files.length > 0
      ? `${agentName} integration added: ${files.map((f) => path.relative(projectRoot, f)).join(', ')}`
      : `${agentName} integration already configured.`,
  };
}

function integrateOpenCode(projectRoot: string, dryRun: boolean): IntegrationResult {
  // OpenCode reads AGENTS.md for rules and opencode.json (top-level "mcp"
  // key, type:"local" entries) for MCP servers — OPENCODE.md and .mcp.json
  // were never OpenCode conventions.
  const files: string[] = [];
  const notes: string[] = [];
  const SECTION_MARKER = '## DocRelay — Code-Documentation Sync';
  const rulesPath = path.join(projectRoot, 'AGENTS.md');
  const mcpPath = path.join(projectRoot, 'opencode.json');

  if (!dryRun) {
    const added = appendToRulesFile(rulesPath, OPENCODE_DOCRELAY_SECTION, SECTION_MARKER);
    if (added) files.push(rulesPath);

    const mcpAdded = upsertMcpJsonFile(mcpPath, 'mcp', OPENCODE_MCP_ENTRY);
    if (mcpAdded) files.push(mcpPath);
  } else {
    const existing = readFileWithSizeLimit(rulesPath);
    if (existing === null || !existing.includes(SECTION_MARKER)) files.push(rulesPath);
    if (mcpEntryMissing(mcpPath, 'mcp')) files.push(mcpPath);
  }

  // Migration aid: an older DocRelay wrote OPENCODE.md — not read by OpenCode.
  const legacyPath = path.join(projectRoot, 'OPENCODE.md');
  if (fs.existsSync(legacyPath)) {
    const legacy = readFileWithSizeLimit(legacyPath);
    if (legacy && legacy.includes(SECTION_MARKER)) {
      notes.push('legacy OPENCODE.md (from an older DocRelay) is not read by OpenCode — safe to delete');
    }
  }

  return {
    agent: 'opencode',
    filesCreated: files,
    summary: [files.length > 0
      ? `OpenCode integration added: ${files.map((f) => path.relative(projectRoot, f)).join(', ')}`
      : 'OpenCode integration already configured.', ...notes].join(' — '),
  };
}

function integrateOhMyPi(projectRoot: string, dryRun: boolean, agentKind: AgentKind = 'oh-my-pi'): IntegrationResult {
  const files: string[] = [];
  const SECTION_MARKER = '# DocRelay — Code-Documentation Sync';
  const rulesPath = path.join(projectRoot, '.pi', 'docrelay.md');

  if (!dryRun) {
    const added = appendToRulesFile(rulesPath, PI_DOCRELAY_SECTION, SECTION_MARKER);
    if (added) files.push(rulesPath);
  } else {
    const existing = readFileWithSizeLimit(rulesPath);
    if (existing === null || !existing.includes(SECTION_MARKER)) files.push(rulesPath);
  }

  const agentName = agentKind === 'hermes' ? 'Hermes' : 'Oh My Pi';
  return {
    agent: agentKind,
    filesCreated: files,
    summary: files.length > 0
      ? `${agentName} integration added: ${files.map((f) => path.relative(projectRoot, f)).join(', ')}`
      : `${agentName} integration already configured.`,
  };
}

function integrateGeneric(projectRoot: string, dryRun: boolean): IntegrationResult {
  const files: string[] = [];
  const outPath = path.join(projectRoot, '.docrelay', 'agent-instructions.md');

  if (!dryRun) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    if (!fs.existsSync(outPath)) {
      fs.writeFileSync(outPath, GENERIC_INSTRUCTIONS, 'utf-8');
      files.push(outPath);
    }
  } else {
    if (!fs.existsSync(outPath)) files.push(outPath);
  }

  return {
    agent: 'unknown',
    filesCreated: files,
    summary: files.length > 0
      ? `Generic agent instructions created: ${path.relative(projectRoot, outPath)}`
      : 'Generic agent instructions already exist.',
  };
}

// ── Generic MCP agent (Cursor, Gemini, Antigravity, Kiro) ────────────
// These agents support MCP, each with its own config location (mcpRelPath)
// and rules-file convention (rulesFileName, null when the agent has none).
// `legacyRulesFile` names a file an older DocRelay wrote that the agent
// never read — surfaced as a migration note, never deleted.
function integrateMcpAgent(
  projectRoot: string,
  dryRun: boolean,
  agentKind: AgentKind,
  agentName: string,
  rulesFileName: string | null,
  mcpRelPath: string,
  legacyRulesFile?: string,
): IntegrationResult {
  const files: string[] = [];
  const notes: string[] = [];
  const SECTION_MARKER = '## DocRelay — Code-Documentation Sync';
  const mcpPath = path.join(projectRoot, mcpRelPath);

  // Write the agent's own MCP config file
  if (!dryRun) {
    const mcpAdded = upsertMcpJsonFile(mcpPath, 'mcpServers', DOCRELAY_MCP_ENTRY.docrelay);
    if (mcpAdded) files.push(mcpPath);
  } else {
    if (mcpEntryMissing(mcpPath, 'mcpServers')) files.push(mcpPath);
  }

  // Write rules file if one is known
  if (rulesFileName) {
    const rulesPath = path.join(projectRoot, rulesFileName);
    const section = `
${SECTION_MARKER}

DocRelay tracks code symbols and their linked documentation, keeping them
in sync as your codebase evolves. It is already configured as an MCP server
in \`${mcpRelPath}\`.

### Available MCP Tools
| Tool | Purpose |
|------|---------|
| \`docrelay_status\` | Coverage and durable verification |
| \`docrelay_check\` | Verify current docs against the accepted baseline |
| \`docrelay_impact\` | Show docs affected by changed files |
| \`docrelay_sync\` | Sync docs for a specific symbol |
| \`docrelay_link\` | Create or delete symbol-to-doc mappings |
| \`docrelay_diff\` | Show change history for a symbol |
| \`docrelay_scan\` | Rescan codebase and re-link docs |

### CLI Quick Reference
\`\`\`
doc-relay status              # Coverage and verification
doc-relay check --fresh       # Verify current worktree
doc-relay check --strict --fresh # Gate unreviewed drift
doc-relay impact src/foo.ts   # Impact analysis
doc-relay sync --symbol <id>  # Sync docs
doc-relay scan                # Rescan
\`\`\`
`;

    if (!dryRun) {
      const added = appendToRulesFile(rulesPath, section, SECTION_MARKER);
      if (added) files.push(rulesPath);
    } else {
      const existing = readFileWithSizeLimit(rulesPath);
      if (existing === null || !existing.includes(SECTION_MARKER)) files.push(rulesPath);
    }
  }

  const label = agentName || agentKind;
  if (legacyRulesFile) {
    const legacyPath = path.join(projectRoot, legacyRulesFile);
    if (fs.existsSync(legacyPath)) {
      const legacy = readFileWithSizeLimit(legacyPath);
      if (legacy && legacy.includes(SECTION_MARKER)) {
        notes.push(`legacy ${legacyRulesFile} (from an older DocRelay) is not read by ${label} — safe to delete`);
      }
    }
  }

  return {
    agent: agentKind,
    filesCreated: files,
    summary: [files.length > 0
      ? `${label} integration added: ${files.map((f) => path.relative(projectRoot, f)).join(', ')}`
      : `${label} integration already configured.`, ...notes].join(' — '),
  };
}

// ── Main entry point ─────────────────────────────────────────────────

/**
 * Generate agent-specific config files so DocRelay integrates with the user's
 * coding agent. Pass `agent` to force a specific kind, or omit it to
 * auto-detect. Pass `dryRun: true` to preview without writing files.
 */
export async function integrate(
  projectRoot: string,
  agent?: AgentKind,
  dryRun = false,
): Promise<IntegrationResult> {
  const kind = agent ?? 'unknown';
  const resolved = path.resolve(projectRoot);

  switch (kind) {
    case 'claude-code':
      return integrateClaudeCode(resolved, dryRun);
    case 'codex':
      return integrateCodex(resolved, dryRun);
    case 'opencode':
      return integrateOpenCode(resolved, dryRun);
    case 'oh-my-pi':
      return integrateOhMyPi(resolved, dryRun);
    case 'hermes':
      return integrateOhMyPi(resolved, dryRun, 'hermes');
    case 'cursor':
      return integrateMcpAgent(resolved, dryRun, 'cursor', 'Cursor', null, '.cursor/mcp.json');
    case 'gemini':
      return integrateMcpAgent(resolved, dryRun, 'gemini', 'Gemini CLI', 'GEMINI.md', '.gemini/settings.json');
    case 'antigravity':
      return integrateMcpAgent(resolved, dryRun, 'antigravity', 'Antigravity', 'AGENTS.md', '.agents/mcp_config.json', 'QAI.md');
    case 'kiro':
      return integrateMcpAgent(resolved, dryRun, 'kiro', 'Kiro', path.join('.kiro', 'steering', 'docrelay.md'), path.join('.kiro', 'settings', 'mcp.json'));
    default:
      return integrateGeneric(resolved, dryRun);
  }
}
