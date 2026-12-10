# Security Policy

## Local-Only, Zero-Write, Zero-Secret-Value Design

`worktreeradar` is designed to operate strictly locally with zero network egress, zero telemetry, zero API keys, and zero mutations to your Git repository:

1. **No shell interpolation**: Every Git invocation uses `child_process.execFile` or `child_process.spawn` with `shell: false` and explicit argument arrays (`--` separating flags from paths).
2. **Zero-byte mutation of `.git/`**:
   - All read-only Git queries run with `--no-optional-locks` and `GIT_OPTIONAL_LOCKS=0` so `.git/index` stat caches and lock files are never touched.
   - Pairwise `git merge-tree --write-tree` previews synthesize virtual trees strictly inside an ephemeral `os.tmpdir()` object directory (`GIT_OBJECT_DIRECTORY`) and temporary index (`GIT_INDEX_FILE`), reading existing repository objects through `GIT_ALTERNATE_OBJECT_DIRECTORIES`. The temporary directory is removed in a `finally` block.
3. **Zero secret value exposure**:
   - `.env*` / `.dev.vars` parity checks extract only variable key names matching `^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=`. Values are never stored, logged, returned in JSON, rendered in HTML reports, or displayed in editor hover/sidebar views.
   - Secret and binary files are excluded from untracked diff previews and virtual merge trees.
4. **Safe HTML & Markdown rendering**:
   - Generated HTML reports contain zero `<script>` tags, zero external resources, and HTML-escape every dynamic field.
   - VS Code hover cards disable `isTrusted` and raw HTML rendering.

## Reporting a Vulnerability

If you discover a security issue (such as command injection, accidental repository mutation, XSS in generated reports, or secret value leakage), please open a private security advisory on GitHub at `https://github.com/xudukongju/worktreeradar/security/advisories/new`. We aim to acknowledge reports within 48 hours.
