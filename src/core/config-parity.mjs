import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix } from 'node:path';
import { isSecretFilePath } from './diff-hunks.mjs';
import { isStrictlyInsideRoot, resolveContainedPathNoSymlinks } from './git.mjs';

export const DEFAULT_CONFIG_DIR_TARGETS = Object.freeze([
  '.claude/skills',
  '.claude/agents',
  '.claude/rules',
  '.claude/docs',
  '.cursor/rules',
  '.codex',
]);

export const DEFAULT_CONFIG_FILE_TARGETS = Object.freeze([
  'CLAUDE.md',
  'AGENTS.md',
  '.claude/settings.json',
  '.cursorrules',
]);

export const DEFAULT_CONFIG_TARGETS = Object.freeze([
  ...DEFAULT_CONFIG_DIR_TARGETS,
  ...DEFAULT_CONFIG_FILE_TARGETS,
]);

export const DEFAULT_MAX_CONFIG_FILES = 200;
export const DEFAULT_MAX_CONFIG_FILE_BYTES = 256 * 1024;

const DEFAULT_DIR_SET = new Set(DEFAULT_CONFIG_DIR_TARGETS);
const EXCLUDED_SUBTREE_PREFIXES = [
  '.claude/worktrees',
  '.codex/worktrees',
  '.cursor/worktrees',
  '.worktrees',
];
const IGNORED_CONFIG_BASENAMES = new Set(['.DS_Store', 'Thumbs.db']);
const IGNORED_WALK_DIRS = new Set(['.git', 'node_modules']);

function isExcludedConfigPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!norm) return true;
  for (const prefix of EXCLUDED_SUBTREE_PREFIXES) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  const parts = norm.split('/');
  if (parts.some((p) => IGNORED_WALK_DIRS.has(p))) return true;
  if (IGNORED_CONFIG_BASENAMES.has(posix.basename(norm))) return true;
  if (isSecretFilePath(norm)) return true;
  return false;
}

/**
 * Validate and normalize config target paths, rejecting path traversal (`..`),
 * absolute paths, `.git`, `.claude/worktrees`, and secret file paths.
 */
export function sanitizeConfigTargets(targets) {
  const rawList = Array.isArray(targets) && targets.length > 0 ? targets : DEFAULT_CONFIG_TARGETS;
  const seen = new Set();
  const clean = [];

  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const raw = item.trim();
    if (!raw || raw.includes('\0')) continue;
    if (isAbsolute(raw) || raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
      continue;
    }
    const normalized = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normalized) continue;
    const segments = normalized.split('/');
    if (segments.some((seg) => !seg || seg === '.' || seg === '..')) continue;
    if (isExcludedConfigPath(normalized)) continue;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      clean.push(normalized);
    }
  }

  return clean;
}

async function hashFileSha256(absPath, maxFileBytes) {
  let st;
  try {
    st = await lstat(absPath);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, reason: 'not_regular_file' };
  }
  if (st.size > maxFileBytes) {
    return { ok: false, reason: 'oversized', size: st.size };
  }
  try {
    const buf = await readFile(absPath);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    return { ok: true, sha256, size: st.size };
  } catch {
    return { ok: false, reason: 'read_error' };
  }
}

async function collectTargetState(worktreePath, targetPath, budget, canonicalRoot) {
  const resolved = await resolveContainedPathNoSymlinks(worktreePath, targetPath, canonicalRoot);
  if (!resolved) {
    return { exists: false, kind: DEFAULT_DIR_SET.has(targetPath) ? 'dir' : 'file', files: new Map() };
  }

  const { absPath: absTarget, stat: st } = resolved;

  if (st.isFile()) {
    const files = new Map();
    if (isExcludedConfigPath(targetPath)) {
      return { exists: false, kind: 'file', files };
    }
    if (budget.count >= budget.maxFiles) {
      budget.truncated = true;
      return { exists: true, kind: 'file', files };
    }
    const hashed = await hashFileSha256(absTarget, budget.maxFileBytes);
    if (hashed.ok) {
      budget.count += 1;
      files.set(targetPath, { sha256: hashed.sha256, size: hashed.size });
    } else if (hashed.reason === 'oversized') {
      budget.truncated = true;
    }
    return { exists: true, kind: 'file', files };
  }

  if (st.isDirectory()) {
    const files = new Map();

    async function walk(absDir, relDir) {
      if (budget.count >= budget.maxFiles) {
        budget.truncated = true;
        return;
      }
      let entries;
      try {
        entries = await readdir(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const ent of entries) {
        if (budget.count >= budget.maxFiles) {
          budget.truncated = true;
          return;
        }
        const relChild = `${relDir}/${ent.name}`;
        if (isExcludedConfigPath(relChild)) continue;

        const absChild = join(absDir, ent.name);
        let childStat;
        try {
          childStat = await lstat(absChild);
        } catch {
          continue;
        }
        if (childStat.isSymbolicLink()) continue;

        let childReal;
        try {
          childReal = await realpath(absChild);
        } catch {
          continue;
        }
        if (!isStrictlyInsideRoot(canonicalRoot, childReal)) continue;

        if (childStat.isDirectory()) {
          await walk(absChild, relChild);
        } else if (childStat.isFile()) {
          const hashed = await hashFileSha256(absChild, budget.maxFileBytes);
          if (hashed.ok) {
            budget.count += 1;
            files.set(relChild, { sha256: hashed.sha256, size: hashed.size });
          } else if (hashed.reason === 'oversized') {
            budget.truncated = true;
          }
        }
      }
    }

    await walk(absTarget, targetPath);
    return { exists: true, kind: 'dir', files };
  }

  return { exists: false, kind: 'file', files: new Map() };
}

export function createEmptyConfigParity(baseline = null, checkedTargets = DEFAULT_CONFIG_TARGETS) {
  return {
    baselineWorktreeId: baseline?.id || null,
    baselineLabel: baseline?.label || null,
    checkedTargets: [...checkedTargets],
    baselineTargets: [],
    issues: [],
    truncated: false,
    stats: {
      missingDirCount: 0,
      missingFileCount: 0,
      extraFileCount: 0,
      contentDriftCount: 0,
      totalIssues: 0,
    },
  };
}

/**
 * Compare AI rule/context directories and top-level instruction files across active worktrees
 * relative to the baseline (main) worktree using relative paths and SHA-256 digests only.
 *
 * SECURITY CONTRACT: Never stores or outputs file contents; excludes `.claude/worktrees/**`
 * and any path matching `isSecretFilePath`.
 */
export async function checkConfigParity(activeWorktrees = [], options = {}) {
  const checkedTargets = sanitizeConfigTargets(options.configTargets);
  const maxFiles = Number.isInteger(options.maxConfigFiles) && options.maxConfigFiles > 0
    ? options.maxConfigFiles
    : DEFAULT_MAX_CONFIG_FILES;
  const maxFileBytes = Number.isInteger(options.maxConfigFileBytes) && options.maxConfigFileBytes > 0
    ? options.maxConfigFileBytes
    : DEFAULT_MAX_CONFIG_FILE_BYTES;

  const baseline = activeWorktrees.find((wt) => wt.isMain) || activeWorktrees[0] || null;
  if (!baseline || activeWorktrees.length < 2 || checkedTargets.length === 0) {
    return createEmptyConfigParity(baseline, checkedTargets);
  }

  let anyTruncated = false;

  let baselineRealRoot;
  try {
    baselineRealRoot = await realpath(baseline.path);
  } catch {
    return createEmptyConfigParity(baseline, checkedTargets);
  }

  const baselineBudget = { count: 0, maxFiles, maxFileBytes, truncated: false };
  const baselineMap = new Map();
  const baselineTargets = [];
  for (const target of checkedTargets) {
    const state = await collectTargetState(baseline.path, target, baselineBudget, baselineRealRoot);
    baselineMap.set(target, state);
    if (state.exists) {
      baselineTargets.push({
        target,
        kind: state.kind,
        fileCount: state.files.size,
      });
    }
  }
  if (baselineBudget.truncated) anyTruncated = true;

  const issues = [];
  let missingDirCount = 0;
  let missingFileCount = 0;
  let extraFileCount = 0;
  let contentDriftCount = 0;

  for (const wt of activeWorktrees) {
    if (wt.id === baseline.id) continue;
    let wtRealRoot;
    try {
      wtRealRoot = await realpath(wt.path);
    } catch {
      continue;
    }
    const wtBudget = { count: 0, maxFiles, maxFileBytes, truncated: false };

    for (const target of checkedTargets) {
      const baseState = baselineMap.get(target);
      const targetState = await collectTargetState(wt.path, target, wtBudget, wtRealRoot);

      if (!baseState.exists && !targetState.exists) {
        continue;
      }

      // Directory exists in baseline, missing in derived worktree
      if (baseState.exists && baseState.kind === 'dir' && !targetState.exists) {
        const missingFiles = Array.from(baseState.files.keys()).sort((a, b) => a.localeCompare(b));
        missingDirCount += 1;
        issues.push({
          worktreeId: wt.id,
          worktreeLabel: wt.label,
          branch: wt.branch,
          target,
          path: target,
          kind: 'dir',
          status: 'missing_dir',
          missingFiles,
          baselineHash: null,
          targetHash: null,
        });
        continue;
      }

      // File exists in baseline, missing in derived worktree
      if (baseState.exists && baseState.kind === 'file' && !targetState.exists) {
        const baseMeta = baseState.files.get(target);
        if (!baseMeta) continue;
        missingFileCount += 1;
        issues.push({
          worktreeId: wt.id,
          worktreeLabel: wt.label,
          branch: wt.branch,
          target,
          path: target,
          kind: 'file',
          status: 'missing_file',
          missingFiles: [],
          baselineHash: baseMeta.sha256,
          targetHash: null,
        });
        continue;
      }

      // Target does not exist in baseline, but exists in derived worktree -> extra_file per file
      if (!baseState.exists && targetState.exists) {
        const extraPaths = Array.from(targetState.files.keys()).sort((a, b) => a.localeCompare(b));
        for (const relPath of extraPaths) {
          const meta = targetState.files.get(relPath);
          extraFileCount += 1;
          issues.push({
            worktreeId: wt.id,
            worktreeLabel: wt.label,
            branch: wt.branch,
            target,
            path: relPath,
            kind: 'file',
            status: 'extra_file',
            missingFiles: [],
            baselineHash: null,
            targetHash: meta.sha256,
          });
        }
        continue;
      }

      // Both exist: compare file sets and SHA-256 digests
      const allRelPaths = new Set([...baseState.files.keys(), ...targetState.files.keys()]);
      const sortedPaths = Array.from(allRelPaths).sort((a, b) => a.localeCompare(b));

      for (const relPath of sortedPaths) {
        const baseMeta = baseState.files.get(relPath);
        const wtMeta = targetState.files.get(relPath);
        if (baseMeta && !wtMeta) {
          missingFileCount += 1;
          issues.push({
            worktreeId: wt.id,
            worktreeLabel: wt.label,
            branch: wt.branch,
            target,
            path: relPath,
            kind: 'file',
            status: 'missing_file',
            missingFiles: [],
            baselineHash: baseMeta.sha256,
            targetHash: null,
          });
        } else if (!baseMeta && wtMeta) {
          extraFileCount += 1;
          issues.push({
            worktreeId: wt.id,
            worktreeLabel: wt.label,
            branch: wt.branch,
            target,
            path: relPath,
            kind: 'file',
            status: 'extra_file',
            missingFiles: [],
            baselineHash: null,
            targetHash: wtMeta.sha256,
          });
        } else if (baseMeta && wtMeta && baseMeta.sha256 !== wtMeta.sha256) {
          contentDriftCount += 1;
          issues.push({
            worktreeId: wt.id,
            worktreeLabel: wt.label,
            branch: wt.branch,
            target,
            path: relPath,
            kind: 'file',
            status: 'content_drift',
            missingFiles: [],
            baselineHash: baseMeta.sha256,
            targetHash: wtMeta.sha256,
          });
        }
      }
    }

    if (wtBudget.truncated) anyTruncated = true;
  }

  issues.sort(
    (a, b) => a.worktreeLabel.localeCompare(b.worktreeLabel)
      || a.path.localeCompare(b.path)
      || a.status.localeCompare(b.status),
  );

  return {
    baselineWorktreeId: baseline.id,
    baselineLabel: baseline.label,
    checkedTargets,
    baselineTargets,
    issues,
    truncated: anyTruncated,
    stats: {
      missingDirCount,
      missingFileCount,
      extraFileCount,
      contentDriftCount,
      totalIssues: issues.length,
    },
  };
}
