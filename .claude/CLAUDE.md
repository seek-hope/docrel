


## DocRelay — Code-Documentation Sync

DocRelay tracks code symbols and their linked documentation, keeping everything
in sync as the codebase evolves.

### SessionStart
Run `docrelay status` at the beginning of each session to see current
documentation health (symbols tracked, docs linked, stale docs).

### PostToolUse
After using Edit or Write tools, consider whether the change affects
documentation. Run `docrelay impact <changed-file>` to see which doc sections
reference the modified code.

### Available MCP Tools
| Tool | Purpose |
|------|---------|
| `docrelay_status` | Coverage and sync dashboard (strong links, monitored docs) |
| `docrelay_check` | Verify current docs against the accepted baseline |
| `docrelay_impact` | Show docs affected by changed files |
| `docrelay_sync` | Sync docs for a specific symbol |
| `docrelay_link` | Create or delete symbol-to-doc mappings |
| `docrelay_diff` | Show change history for a symbol |
| `docrelay_scan` | Rescan codebase and re-link docs |

### CLI Quick Reference
```
docrelay status              # Health dashboard
docrelay check               # Find stale docs
docrelay check --strict --fresh # Scan worktree; verify accepted baseline
docrelay impact src/foo.ts   # What docs are affected?
docrelay sync --all-stale    # Mechanical updates, then review prose
docrelay ack --all           # Accept reviewed accurate sections
docrelay scan                # Rescan without advancing the baseline
```
