import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { canonicalPath, resolveContainedPathNoSymlinks, toPosixPath } from './git.mjs';

export const DEFAULT_AGENT_WORKTREE_DIRS = Object.freeze([
  '.claude/worktrees',
  '.codex/worktrees',
  '.cursor/worktrees',
  '.worktrees',
]);

const MAX_GITDIR_FILE_BYTES = 4096;

export function sanitizeAgentWorktreeDirs(dirs) {
  const input = Array.isArray(dirs) && dirs.length > 0 ? dirs : DEFAULT_AGENT_WORKTREE_DIRS;
  const seen = new Set();
  const clean = [];
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!trimmed || trimmed.includes('\0') || isAbsolute(raw)) continue;
    const parts = trimmed.split('/');
    if (parts.some((p) => !p || p === '.' || p === '..' || p === '.git')) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      clean.push(trimmed);
    }
  }
  return clean.length > 0 ? clean : [...DEFAULT_AGENT_WORKTREE_DIRS];
}

async function readSmallTextFile(filePath, maxBytes = MAX_GITDIR_FILE_BYTES) {
  let st;
  try {
    st = await lstat(filePath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size > maxBytes) {
    return null;
  }
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Parse the target path from a linked worktree `.git` pointer file (`gitdir: <path>`).
 */
export function parseGitPointerFile(content, worktreeDir) {
  const firstLine = String(content || '').replace(/\r\n/g, '\n').split('\n')[0]?.trim() || '';
  if (!firstLine.startsWith('gitdir:')) {
    return { valid: false, rawTarget: null, resolvedTarget: null };
  }
  const rawTarget = firstLine.slice('gitdir:'.length).trim();
  if (!rawTarget) {
    return { valid: false, rawTarget: null, resolvedTarget: null };
  }
  const resolvedTarget = isAbsolute(rawTarget)
    ? resolve(rawTarget)
    : resolve(worktreeDir, rawTarget);
  return { valid: true, rawTarget, resolvedTarget };
}

async function inspectCommonGitWorktrees(commonGitDir) {
  const adminRoot = join(commonGitDir, 'worktrees');
  let entries;
  try {
    entries = await readdir(adminRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const results = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const adminDir = join(adminRoot, ent.name);
    const gitdirFile = join(adminDir, 'gitdir');
    const raw = await readSmallTextFile(gitdirFile);

    if (raw === null) {
      results.push({
        adminName: ent.name,
        adminDir: canonicalPath(adminDir),
        gitdirTarget: null,
        worktreePath: null,
        broken: true,
        reason: 'missing or unreadable gitdir metadata file',
      });
      continue;
    }

    const trimmed = raw.trim();
    if (!trimmed) {
      results.push({
        adminName: ent.name,
        adminDir: canonicalPath(adminDir),
        gitdirTarget: null,
        worktreePath: null,
        broken: true,
        reason: 'empty gitdir metadata file',
      });
      continue;
    }

    const resolvedGitFile = isAbsolute(trimmed) ? resolve(trimmed) : resolve(adminDir, trimmed);
    const worktreePath = canonicalPath(dirname(resolvedGitFile));
    const gitFileExists = existsSync(resolvedGitFile);
    const dirExists = existsSync(worktreePath);

    let broken = false;
    let reason = null;
    if (!dirExists) {
      broken = true;
      reason = 'gitdir points to non-existent worktree directory';
    } else if (!gitFileExists) {
      broken = true;
      reason = 'worktree .git pointer file is missing';
    }

    results.push({
      adminName: ent.name,
      adminDir: canonicalPath(adminDir),
      gitdirTarget: resolvedGitFile,
      worktreePath,
      broken,
      reason,
    });
  }

  results.sort((a, b) => a.adminName.localeCompare(b.adminName));
  return results;
}

async function countTopLevelEntries(dirPath) {
  try {
    const list = await readdir(dirPath);
    return list.length;
  } catch {
    return 0;
  }
}

async function inspectWorktreeDotGit(worktreePath) {
  const dotGitPath = join(worktreePath, '.git');
  let st;
  try {
    st = await lstat(dotGitPath);
  } catch {
    return { exists: false, isFile: false, isDirectory: false, pointerBroken: false, target: null };
  }

  if (st.isDirectory()) {
    return { exists: true, isFile: false, isDirectory: true, pointerBroken: false, target: dotGitPath };
  }
  if (!st.isFile()) {
    return { exists: true, isFile: false, isDirectory: false, pointerBroken: true, target: null };
  }

  const content = await readSmallTextFile(dotGitPath);
  const parsed = parseGitPointerFile(content, worktreePath);
  if (!parsed.valid || !parsed.resolvedTarget) {
    return { exists: true, isFile: true, isDirectory: false, pointerBroken: true, target: null };
  }
  return {
    exists: true,
    isFile: true,
    isDirectory: false,
    pointerBroken: !existsSync(parsed.resolvedTarget),
    target: parsed.resolvedTarget,
  };
}

/**
 * Strictly read-only health check for stale/prunable worktrees, broken gitdir links,
 * locked worktrees, and orphan directories under common agent worktree folders
 * (e.g. `.claude/worktrees/*`).
 *
 * ZERO-WRITE CONTRACT: Never runs `git worktree prune`, never deletes or edits files.
 */
export async function checkWorktreeHealth({
  worktrees = [],
  commonGitDir,
  mainWorktree = null,
  options = {},
} = {}) {
  const checkedAgentDirs = sanitizeAgentWorktreeDirs(options.agentWorktreeDirs);

  const staleWorktrees = [];
  const staleByPath = new Map();
  const lockedWorktrees = [];

  for (const wt of worktrees) {
    if (wt.locked) {
      lockedWorktrees.push({
        worktreeId: wt.id,
        label: wt.label,
        path: wt.path,
        branch: wt.branch,
        lockReason: wt.lockReason || null,
        isMain: Boolean(wt.isMain),
      });
    }

    if (wt.prunable || !wt.existsOnDisk || (!wt.bare && !wt.active)) {
      const status = wt.prunable
        ? 'prunable'
        : !wt.existsOnDisk
          ? 'missing_dir'
          : 'inactive';
      const reason = wt.prunableReason
        || (!wt.existsOnDisk ? 'worktree directory does not exist on disk' : 'worktree is inactive or has unborn HEAD');
      const record = {
        worktreeId: wt.id,
        label: wt.label,
        path: wt.path,
        branch: wt.branch,
        status,
        reason,
        prunable: Boolean(wt.prunable),
        existsOnDisk: Boolean(wt.existsOnDisk),
        adminName: null,
        gitdirBroken: false,
      };
      staleWorktrees.push(record);
      if (wt.path) staleByPath.set(canonicalPath(wt.path), record);
      continue;
    }

    // Active linked worktree: verify its `.git` pointer file still resolves on disk
    if (!wt.isMain && !wt.bare && wt.existsOnDisk) {
      const dotGit = await inspectWorktreeDotGit(wt.path);
      if (dotGit.exists && dotGit.isFile && dotGit.pointerBroken) {
        const record = {
          worktreeId: wt.id,
          label: wt.label,
          path: wt.path,
          branch: wt.branch,
          status: 'broken_git_pointer',
          reason: 'worktree .git file points to a missing gitdir',
          prunable: false,
          existsOnDisk: true,
          adminName: null,
          gitdirBroken: true,
        };
        staleWorktrees.push(record);
        staleByPath.set(canonicalPath(wt.path), record);
      }
    }
  }

  // Inspect commonGitDir/worktrees/*/gitdir for dangling admin entries
  if (commonGitDir) {
    const adminChecks = await inspectCommonGitWorktrees(commonGitDir);
    for (const item of adminChecks) {
      if (!item.broken) continue;
      const existing = item.worktreePath ? staleByPath.get(item.worktreePath) : null;
      if (existing) {
        existing.adminName = item.adminName;
        existing.gitdirBroken = true;
        continue;
      }
      const record = {
        worktreeId: null,
        label: item.worktreePath ? basename(item.worktreePath) : item.adminName,
        path: item.worktreePath || item.adminDir,
        branch: null,
        status: 'broken_gitdir',
        reason: item.reason,
        prunable: true,
        existsOnDisk: item.worktreePath ? existsSync(item.worktreePath) : false,
        adminName: item.adminName,
        gitdirBroken: true,
      };
      staleWorktrees.push(record);
      if (item.worktreePath) staleByPath.set(item.worktreePath, record);
    }
  }

  // Scan main worktree's agent worktree container directories for unregistered orphan dirs
  const orphanDirs = [];
  const activePathSet = new Set(
    worktrees.filter((wt) => wt.active && wt.path).map((wt) => canonicalPath(wt.path)),
  );
  const prunablePathSet = new Set(
    worktrees.filter((wt) => wt.prunable && wt.path).map((wt) => canonicalPath(wt.path)),
  );

  const rootCandidate = mainWorktree
    || worktrees.find((wt) => wt.isMain && !wt.bare && wt.existsOnDisk)
    || worktrees.find((wt) => wt.active && !wt.bare && wt.existsOnDisk)
    || null;

  if (rootCandidate && !rootCandidate.bare && rootCandidate.existsOnDisk) {
    let rootReal = null;
    try {
      rootReal = await realpath(rootCandidate.path);
    } catch {
      rootReal = null;
    }
    const seenOrphanPaths = new Set();
    for (const relContainer of checkedAgentDirs) {
      if (!rootReal) break;
      const containerResolved = await resolveContainedPathNoSymlinks(rootCandidate.path, relContainer, rootReal);
      if (!containerResolved || !containerResolved.stat.isDirectory()) {
        continue;
      }
      const containerAbs = containerResolved.absPath;
      let entries;
      try {
        entries = await readdir(containerAbs, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const ent of entries) {
        if (ent.name === '.' || ent.name === '..') continue;
        const candidateAbs = join(containerAbs, ent.name);
        let st;
        try {
          st = await lstat(candidateAbs);
        } catch {
          continue;
        }
        if (!st.isDirectory() || st.isSymbolicLink()) continue;

        const normCandidate = canonicalPath(candidateAbs);
        if (activePathSet.has(normCandidate) || seenOrphanPaths.has(normCandidate)) {
          continue;
        }
        seenOrphanPaths.add(normCandidate);

        const dotGit = await inspectWorktreeDotGit(normCandidate);
        let kind;
        let reason;
        if (dotGit.exists && dotGit.pointerBroken) {
          kind = 'broken_git_pointer';
          reason = '.git pointer targets a non-existent gitdir';
        } else if (prunablePathSet.has(normCandidate)) {
          kind = 'prunable_worktree_dir';
          reason = 'directory matches a prunable git worktree entry';
        } else if (dotGit.exists) {
          kind = 'unregistered_worktree_dir';
          reason = 'contains .git metadata but is not registered as an active worktree';
        } else {
          kind = 'residual_orphan_dir';
          reason = 'unregistered residual directory without .git metadata';
        }

        const topLevelEntryCount = await countTopLevelEntries(normCandidate);
        orphanDirs.push({
          name: ent.name,
          container: relContainer,
          relPath: toPosixPath(`${relContainer}/${ent.name}`),
          path: normCandidate,
          kind,
          reason,
          hasGitMetadata: dotGit.exists,
          topLevelEntryCount,
        });
      }
    }
  }

  staleWorktrees.sort((a, b) => a.label.localeCompare(b.label) || a.path.localeCompare(b.path));
  orphanDirs.sort((a, b) => a.relPath.localeCompare(b.relPath));
  lockedWorktrees.sort((a, b) => a.label.localeCompare(b.label));

  // Build safe, non-destructive suggested commands (never executed by WorktreeRadar)
  const suggestedCommands = [];
  const hasPrunable = staleWorktrees.some(
    (w) => w.prunable || w.status === 'prunable' || w.status === 'broken_gitdir' || w.status === 'missing_dir',
  );
  if (hasPrunable) {
    suggestedCommands.push({
      command: 'git worktree prune --dry-run',
      description: 'Preview stale worktree admin metadata that Git would prune (read-only).',
      readOnly: true,
    });
    suggestedCommands.push({
      command: 'git worktree prune',
      description: 'Clean up stale worktree administrative entries after reviewing dry-run output.',
      readOnly: false,
    });
  }
  if (orphanDirs.length > 0) {
    suggestedCommands.push({
      command: 'git worktree list --verbose',
      description: 'Verify registered worktrees before manually archiving or deleting orphan agent directories.',
      readOnly: true,
    });
  }

  return {
    checkedAgentDirs,
    staleWorktrees,
    orphanDirs,
    lockedWorktrees,
    suggestedCommands,
    stats: {
      staleCount: staleWorktrees.length,
      orphanDirCount: orphanDirs.length,
      lockedCount: lockedWorktrees.length,
      totalIssues: staleWorktrees.length + orphanDirs.length,
    },
  };
}
