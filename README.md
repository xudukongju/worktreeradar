# WorktreeRadar

**Real-time cross-worktree edit collision radar, zero-write `git merge-tree` conflict matrix, and `.env` key parity for parallel AI coding agents.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](package.json)
[![Zero Runtime Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](package.json)

[中文文档](README.zh-CN.md)

Running Claude Code, Codex, Cursor, or Aider across multiple Git worktrees speeds up development—until two worktrees silently edit the same function or miss an ignored `.env.local` key. **WorktreeRadar** catches live uncommitted and committed collisions before merge, predicts 3-way conflicts without writing a single byte to your `.git/` directory, and runs as both a VS Code / Cursor extension and a zero-dependency CLI.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/preview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/preview-light.png">
    <img alt="WorktreeRadar cross-worktree collision and merge-tree preview" src="docs/preview-light.png" width="100%">
  </picture>
</p>

## What It Catches

| Signal | How It Works | Why It Matters |
|---|---|---|
| **Live Line Overlaps (`LINE_OVERLAP`)** | Scans committed (`merge-base..HEAD`), staged, unstaged, and untracked `-U0` diff hunks across all active worktrees (default proximity `±3` lines). | Spots two agents modifying the same block *before* either commits. |
| **Same-File Touches (`FILE_COLLISION`)** | Groups normalized POSIX paths touched by multiple worktrees on disjoint line ranges. | Distinguishes benign same-file edits from true line clashes. |
| **Zero-Write Merge-Tree Matrix** | Synthesizes uncommitted virtual trees inside an ephemeral `os.tmpdir()` ODB (`GIT_OBJECT_DIRECTORY` + `GIT_INDEX_FILE`) and runs `git merge-tree --write-tree --name-only`. | Predicts exact pairwise 3-way conflict files and computes a **Recommended Merge Order** with zero bytes written to `.git/`. |
| **`.env` Key Parity (Keys Only)** | Compares variable names in `.env`, `.env.local`, `.env.development`, `.env.test`, `.dev.vars` relative to the main worktree. | Surfaces missing files and missing/extra keys while **never** storing, logging, or rendering any secret value. |

## Quick Start (CLI)

Try it immediately on an isolated temporary 3-worktree collision repository (auto-cleaned on exit):

```bash
npx worktreeradar demo
```

Run against your own repository:

```bash
# Full scan: collisions, merge-tree matrix, recommended merge order, .env parity
npx worktreeradar

# Pairwise 3-way merge matrix & merge order only
npx worktreeradar matrix

# .env key-name drift only (values are never printed)
npx worktreeradar env

# CI / pre-merge gate: exits with code 2 on LINE_OVERLAP or predicted merge conflict
npx worktreeradar --strict

# Machine-readable JSON snapshot
npx worktreeradar --json

# Standalone zero-script HTML report (light or dark)
npx worktreeradar report --out radar-report.html --theme light
```

## AI Assistant Integration

WorktreeRadar is a standalone, zero-dependency CLI plus a local VS Code/Cursor extension — not an MCP server, plugin manifest bundle, or installable Agent Skill. Its tested integration surface is direct CLI invocation from Claude Code, Codex CLI, Cursor, Aider, or another agent shell, together with the editor extension for Cursor/VS Code users running parallel worktrees.

- **Tested install/run:** `npx worktreeradar@0.1.0 demo` for the isolated 3-worktree demo, or `npx worktreeradar@0.1.0 --json` in a real repository (requires Node.js 20+ and Git).
- **Claude Code / Codex CLI / Cursor workflow:** ask the agent to run `npx worktreeradar@0.1.0 --strict` before merging parallel worktrees, or use the local VSIX extension below for live cross-worktree collision annotations.
- **Agent Skills note:** this repository does not ship `SKILL.md`; if you maintain your own agent skills, they can invoke the CLI commands above as ordinary shell commands.

## VS Code / Cursor Extension

Open VSX ID: `xudukongju.worktreeradar`

Build the `.vsix` locally from this repository:

```bash
npm run build:vsix
# Produces dist/worktreeradar-0.1.0.vsix
```

Install via **Extensions -> `...` -> Install from VSIX...** or `code --install-extension dist/worktreeradar-0.1.0.vsix`.

### Extension Behavior

- **Silent on single-worktree repos**: Automatically hides the status bar item and clears decorations when fewer than 2 active worktrees exist.
- **Editor Gutter, Overview Ruler & Hover**: Marks `LINE_OVERLAP` (crimson) and `FILE_COLLISION` (amber) ranges with strictly escaped Markdown hover cards (`isTrusted = false`, no raw HTML).
- **Inline CodeLens**: Shows `Overlap with <wt> (<branch> · <source> · L<start>–L<end>) · Peek Diff` and opens native `vscode.diff` side-by-side against the peer worktree.
- **Sidebar Views**: Three dedicated Activity Bar views (`Active Collisions`, `Merge-Tree Matrix`, `.env Key Parity`).
- **Debounced Live Watchers**: Watches active worktree working trees (capped at `maxWatchedWorktrees`, ignoring heavy build/dependency directories such as `node_modules`, `dist`, `target`, `.git`, while keeping `.env*` files watched), `.git/worktrees/**`, `.git/index`, `.git/HEAD`, `.git/refs/heads/**`, and document saves with 800ms debounce and latest-wins single-flight cancellation.

### Extension Settings

| Setting | Default | Description |
|---|---|---|
| `worktreeradar.proximityLines` | `3` | Maximum line gap between hunks to flag as `LINE_OVERLAP`. |
| `worktreeradar.debounceMs` | `800` | Debounce interval (ms) before rescanning after file saves, peer worktree edits, or `.git` metadata changes. |
| `worktreeradar.watchWorktrees` | `true` | Watch active worktree working trees (excluding heavy build/dependency directories) to detect live uncommitted peer edits in real time. |
| `worktreeradar.maxWatchedWorktrees` | `8` | Maximum number of active worktree directories to attach live file-system watchers to (`1`–`32`). |
| `worktreeradar.envFiles` | `[".env", ".env.local", ".env.development", ".env.development.local", ".env.test", ".dev.vars"]` | Ignored env files audited by key name only. |

## Security & Performance Guarantees

- **Zero runtime dependencies, zero network calls, zero API keys, zero telemetry.**
- **No shell interpolation**: All Git commands execute via `execFile` / `spawn` with `shell: false`, `--no-optional-locks`, and `GIT_OPTIONAL_LOCKS=0`.
- **Zero-byte mutation of `.git/`**: Verified by integration tests asserting unchanged file lists, sizes, and `mtimeMs` across `.git/objects` and `.git/index` before and after scanning.
- **Zero secret value exposure**: `.env*` parser retains only keys matching `^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=`; secret files and binaries are excluded from diff previews and virtual merge trees.
- **Large-repo guardrails**: Per-worktree circuit breaker defaults to 2,000 dirty files (`--max-dirty`), and streaming `git diff -U0` caps at 16 MiB per diff source—gracefully degrading to file-level `--name-only -z` collision tracking (`diffTruncated: true`) instead of crashing or stalling.
- **Git `< 2.38` graceful fallback**: Automatically disables `merge-tree --write-tree` while preserving live hunk collision detection and `.env` key parity.

## Development & Tests

```bash
# Run all real-Git integration, CLI, security, and VSIX tests (zero install needed)
npm test

# Build deterministic CommonJS extension bundle and OPC .vsix package
npm run build:vsix

# Inspect npm package contents
npm pack --dry-run
```

## License

[MIT](LICENSE) © 2026 xudukongju
