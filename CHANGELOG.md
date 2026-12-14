# Changelog

## 0.2.0 - 2026-12-14

- **Stale & Orphan Worktree Health (`src/core/worktree-health.mjs`)**:
  - Detects prunable/missing Git worktree metadata, broken `.git` pointers, locked worktrees, and unregistered orphan agent worktree directories under `.claude/worktrees`, `.codex/worktrees`, `.cursor/worktrees`, and `.worktrees`.
  - Runs even on single-worktree repos while preserving the zero-write `.git/` invariant and never executing `git worktree prune` or deleting files (read-only suggested commands only).
- **AI Config Parity (`src/core/config-parity.mjs`)**:
  - Compares `.claude/{skills,agents,rules,docs}`, `.cursor/rules`, `.codex`, `CLAUDE.md`, `AGENTS.md`, `.claude/settings.json`, and `.cursorrules` across worktrees by relative path and SHA-256 digest (`missing_dir`, `missing_file`, `extra_file`, `content_drift`).
  - Explicitly blocks path traversal, `.claude/worktrees/**`, and secret files, and never stores or renders file contents.
- **Dev-Server Port Radar (`src/core/port-radar.mjs`)**:
  - Statically extracts declared ports from `wrangler.toml`/`.jsonc`/`.json`, `package.json` scripts, `vite`/`next`/`astro.config.*`, `docker-compose.yml`/`compose.yml`, and strictly whitelisted integer-only `.env*`/`.dev.vars` keys (zero secret value exposure).
  - Adds cross-platform read-only OS TCP listener probing (`lsof` on macOS/Linux, `ss` fallback on Linux, `netstat` on Windows) with `shell: false`, ≤1,500ms timeout, `--no-port-probe` opt-out, and graceful degradation.
- **CLI, HTML Report, Demo & VS Code / Cursor Extension**:
  - Added `health`, `config`, and `ports` CLI subcommands (with `--json` and `--no-port-probe`), additive v0.2.0 snapshot schema fields (100% backward-compatible `hasBlockingRisk` / `--strict` exit code 2), and three new XSS-safe zero-script sections in the HTML report.
  - Upgraded the VS Code / Cursor extension with a 4th sidebar view (`Worktree Health & Ports`), merged AI config drift into `Env & AI Config Parity`, added `worktreeradar.configTargets` and `worktreeradar.probeListeners` settings, and refreshed the 2x light/dark preview assets.

## 0.1.0 - 2026-12-10

- Initial release of `worktreeradar` CLI (`npx worktreeradar`) and VS Code / Cursor extension (`xudukongju.worktreeradar`).
- Pure Node.js ESM zero-runtime-dependency core engine (`src/core/`):
  - `git worktree list --porcelain` discovery (spaces, bare, detached, locked, prunable).
  - Live committed + staged + unstaged + untracked `-U0` diff hunk scanner with 2,000-file circuit breaker and secret-file exclusion.
  - Cross-worktree collision classification (`LINE_OVERLAP` within ±3 lines, `FILE_COLLISION`, `CLEAN`).
  - Zero-byte-write pairwise 3-way `git merge-tree --write-tree` conflict matrix via isolated temp ODB + temp index, plus Recommended Merge Order.
  - `.env` / `.dev.vars` key-name-only parity checks (zero secret values stored or displayed).
  - Standalone zero-script, XSS-safe light/dark HTML report generator.
- VS Code / Cursor extension with silent single-worktree mode, Gutter/OverviewRuler/Hover collision highlights, inline CodeLens Peek Diff, 3 sidebar TreeViews, and debounced latest-wins `.git/worktrees/**` watcher.
