import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { canonicalPath, execGit, getGitCommonDir } from './git.mjs';

/**
 * Parse raw output of `git worktree list --porcelain`.
 * Handles paths with spaces, bare repos, detached HEAD, locked (with or without reason),
 * and prunable entries cleanly.
 */
export function parseWorktreePorcelain(stdout) {
  const text = String(stdout || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const rawEntries = [];
  let current = null;

  for (const line of lines) {
    if (line === '') {
      if (current && current.path) {
        rawEntries.push(current);
      }
      current = null;
      continue;
    }

    if (line.startsWith('worktree ')) {
      if (current && current.path) {
        rawEntries.push(current);
      }
      const wtPath = line.slice('worktree '.length);
      current = {
        path: canonicalPath(wtPath),
        rawPath: wtPath,
        head: null,
        branch: null,
        branchRef: null,
        detached: false,
        bare: false,
        locked: false,
        lockReason: null,
        prunable: false,
        prunableReason: null,
      };
      continue;
    }

    if (!current) continue;

    if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim();
    } else if (line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      current.branchRef = ref;
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (line === 'detached') {
      current.detached = true;
    } else if (line === 'bare') {
      current.bare = true;
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = true;
      const reason = line.slice('locked'.length).trim();
      current.lockReason = reason || null;
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.prunable = true;
      const reason = line.slice('prunable'.length).trim();
      current.prunableReason = reason || null;
    }
  }

  if (current && current.path) {
    rawEntries.push(current);
  }

  return rawEntries;
}

function assignLabelsAndIds(entries) {
  const baseCounts = new Map();
  for (const entry of entries) {
    const base = basename(entry.path) || entry.path;
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
  }

  const seenLabels = new Map();
  return entries.map((entry, index) => {
    const isMain = index === 0;
    const folderName = basename(entry.path) || `worktree-${index}`;
    let label = folderName;
    if ((baseCounts.get(folderName) || 0) > 1) {
      const next = (seenLabels.get(folderName) || 0) + 1;
      seenLabels.set(folderName, next);
      label = entry.branch ? `${folderName} (${entry.branch})` : `${folderName}#${next}`;
    }

    const existsOnDisk = existsSync(entry.path);
    const active = !entry.bare && !entry.prunable && existsOnDisk && Boolean(entry.head) && !/^0+$/.test(entry.head);

    return {
      id: `wt-${index}`,
      index,
      label,
      path: entry.path,
      head: entry.head,
      branch: entry.branch,
      branchRef: entry.branchRef,
      detached: entry.detached,
      bare: entry.bare,
      locked: entry.locked,
      lockReason: entry.lockReason,
      prunable: entry.prunable,
      prunableReason: entry.prunableReason,
      isMain,
      existsOnDisk,
      active,
    };
  });
}

async function refExists(cwd, ref, options) {
  const res = await execGit(['rev-parse', '--verify', '--quiet', ref], {
    cwd,
    allowExitCodes: [0, 1],
    timeout: options.timeout,
    signal: options.signal,
  });
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

export async function detectDefaultBase(cwd, worktrees, options = {}) {
  // 1. Check origin/HEAD symbolic-ref if configured
  const sym = await execGit(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], {
    cwd,
    allowExitCodes: [0, 1, 128],
    timeout: options.timeout,
    signal: options.signal,
  });
  if (sym.exitCode === 0) {
    const remoteBranch = sym.stdout.trim();
    const localCandidate = remoteBranch.startsWith('origin/')
      ? remoteBranch.slice('origin/'.length)
      : remoteBranch;
    const localOid = await refExists(cwd, `refs/heads/${localCandidate}`, options);
    if (localOid) {
      return { branch: localCandidate, ref: `refs/heads/${localCandidate}`, oid: localOid };
    }
    const remoteOid = await refExists(cwd, remoteBranch, options);
    if (remoteOid) {
      return { branch: localCandidate, ref: remoteBranch, oid: remoteOid };
    }
  }

  // 2. Check standard main / master local branches
  for (const candidate of ['main', 'master']) {
    const oid = await refExists(cwd, `refs/heads/${candidate}`, options);
    if (oid) {
      return { branch: candidate, ref: `refs/heads/${candidate}`, oid };
    }
  }

  // 3. Fallback to main worktree's branch or HEAD commit
  const mainWt = worktrees.find((wt) => wt.isMain && !wt.bare) || worktrees.find((wt) => wt.active);
  if (mainWt) {
    if (mainWt.branch && mainWt.branchRef) {
      return { branch: mainWt.branch, ref: mainWt.branchRef, oid: mainWt.head };
    }
    if (mainWt.head) {
      return { branch: 'HEAD', ref: mainWt.head, oid: mainWt.head };
    }
  }

  return { branch: null, ref: null, oid: null };
}

export async function discoverWorktrees(cwd, options = {}) {
  const targetDir = canonicalPath(cwd);
  const commonGitDir = await getGitCommonDir(targetDir, options);
  const { stdout } = await execGit(['worktree', 'list', '--porcelain'], {
    cwd: targetDir,
    timeout: options.timeout,
    signal: options.signal,
  });

  const parsed = parseWorktreePorcelain(stdout);
  const worktrees = assignLabelsAndIds(parsed);
  const mainWorktree = worktrees.find((wt) => wt.isMain && wt.active)
    || worktrees.find((wt) => wt.active)
    || worktrees[0]
    || null;

  const baseCheckDir = mainWorktree && !mainWorktree.bare && mainWorktree.existsOnDisk
    ? mainWorktree.path
    : targetDir;
  const defaultBase = await detectDefaultBase(baseCheckDir, worktrees, options);

  return {
    commonGitDir,
    worktrees,
    activeWorktrees: worktrees.filter((wt) => wt.active),
    mainWorktree,
    defaultBase,
  };
}
