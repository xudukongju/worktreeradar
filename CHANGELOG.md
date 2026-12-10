# Changelog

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
