import { lstat, mkdir, mkdtemp, readFile, readlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execGit, execGitWithStdin, normalizeGitPath } from './git.mjs';
import { isIgnoredHeavyDir, isSecretFilePath } from './diff-hunks.mjs';

/**
 * Maximum single working-tree file size (bytes) hashed into the ephemeral isolated ODB
 * when synthesizing virtual trees for uncommitted merge-tree prediction.
 * Independent from `DEFAULT_DIFF_MAX_BYTES` and `DEFAULT_GIT_MAX_BUFFER` in `git.mjs`.
 */
export const MAX_VIRTUAL_BLOB_BYTES = 16 * 1024 * 1024;

/**
 * Parse NUL-delimited output of `git merge-tree --write-tree --name-only -z`.
 * Format:
 *   <tree-oid>\0<conflict-file-1>\0<conflict-file-2>\0\0<informational messages...>
 */
export function parseMergeTreeZOutput(stdout, exitCode) {
  const parts = String(stdout || '').split('\0');
  const treeOid = parts[0] ? parts[0].trim() : null;

  if (exitCode === 0) {
    return { treeOid, conflicts: [] };
  }

  const conflicts = [];
  for (let i = 1; i < parts.length; i += 1) {
    const token = parts[i];
    if (token === '') {
      // Empty token marks the end of conflicted filenames section
      break;
    }
    const norm = normalizeGitPath(token);
    if (norm && !conflicts.includes(norm)) {
      conflicts.push(norm);
    }
  }

  conflicts.sort((a, b) => a.localeCompare(b));
  return { treeOid, conflicts };
}

function buildIsolatedOdbEnv(tempOdb, commonObjectsDir, tempIndexFile) {
  const existingAlt = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  const altDirs = existingAlt
    ? `${commonObjectsDir}${delimiter}${existingAlt}`
    : commonObjectsDir;

  const env = {
    GIT_OBJECT_DIRECTORY: tempOdb,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: altDirs,
  };
  if (tempIndexFile) {
    env.GIT_INDEX_FILE = tempIndexFile;
  }
  return env;
}

/**
 * Compute blob OID read-only first; only write into `tempOdb` if not already present,
 * avoiding Git's alternate-ODB loose-object mtime freshening (utime) on real `.git/objects/`.
 */
async function writeBlobToIsolatedOdb(contentBuffer, worktreePath, isolatedEnv, options) {
  const probeRes = await execGitWithStdin(['hash-object', '--stdin'], contentBuffer, {
    cwd: worktreePath,
    env: isolatedEnv,
    timeout: options.timeout,
    signal: options.signal,
  });
  let blobOid = probeRes.stdout.trim();
  if (!blobOid) return null;

  const existsRes = await execGit(['cat-file', '-e', blobOid], {
    cwd: worktreePath,
    env: isolatedEnv,
    allowExitCodes: [0, 1],
    timeout: options.timeout,
    signal: options.signal,
  });
  if (existsRes.exitCode !== 0) {
    const hashRes = await execGitWithStdin(['hash-object', '-w', '--stdin'], contentBuffer, {
      cwd: worktreePath,
      env: isolatedEnv,
      timeout: options.timeout,
      signal: options.signal,
    });
    blobOid = hashRes.stdout.trim();
    if (!blobOid) return null;
  }

  return blobOid;
}

function formatSkippedReason(worktreeLabel, skippedDirtyPaths) {
  const preview = skippedDirtyPaths
    .slice(0, 3)
    .map((s) => `${s.path} (${s.reason})`)
    .join(', ');
  const suffix = skippedDirtyPaths.length > 3 ? ` (+${skippedDirtyPaths.length - 3} more)` : '';
  return `Virtual tree for ${worktreeLabel} skipped ${skippedDirtyPaths.length} unsynthesizable dirty ${skippedDirtyPaths.length === 1 ? 'entry' : 'entries'}: ${preview}${suffix}`;
}

/**
 * Synthesize a virtual Git tree OID representing HEAD + current uncommitted edits
 * strictly inside `tempOdb` and `tempIndexFile`, writing ZERO bytes to the real `.git/`.
 */
async function buildVirtualTree(worktree, scan, { tempOdb, commonObjectsDir, tempIndexFile }, options) {
  if (!scan) {
    return {
      treeRef: worktree.head,
      synthetic: false,
      includedDirtyFiles: 0,
      incomplete: false,
      incompleteReason: null,
      skippedDirtyPaths: [],
    };
  }

  if (scan.scanError || scan.dirtyListTruncated) {
    return {
      treeRef: worktree.head,
      synthetic: false,
      includedDirtyFiles: 0,
      incomplete: true,
      incompleteReason: scan.truncationReason || scan.scanError || `Incomplete working-tree scan for ${worktree.label}`,
      skippedDirtyPaths: [],
    };
  }

  if (!scan.hasUncommittedChanges || !scan.dirtyPaths || scan.dirtyPaths.length === 0) {
    return {
      treeRef: worktree.head,
      synthetic: false,
      includedDirtyFiles: 0,
      incomplete: false,
      incompleteReason: null,
      skippedDirtyPaths: [],
    };
  }

  const eligiblePaths = scan.dirtyPaths.filter((item) => {
    const targetBlocked = isSecretFilePath(item.path) || isIgnoredHeavyDir(item.path);
    const origBlocked = item.origPath
      ? (isSecretFilePath(item.origPath) || isIgnoredHeavyDir(item.origPath))
      : false;
    return !targetBlocked && !origBlocked;
  });

  if (eligiblePaths.length === 0) {
    return {
      treeRef: worktree.head,
      synthetic: false,
      includedDirtyFiles: 0,
      incomplete: false,
      incompleteReason: null,
      skippedDirtyPaths: [],
    };
  }

  const isolatedEnv = buildIsolatedOdbEnv(tempOdb, commonObjectsDir, tempIndexFile);

  // Initialize temp index from HEAD without touching real .git/index
  await execGit(['read-tree', worktree.head], {
    cwd: worktree.path,
    env: isolatedEnv,
    timeout: options.timeout,
    signal: options.signal,
  });

  let applied = 0;
  const skippedDirtyPaths = [];

  // Pass 1: remove original paths for staged renames (`R`) before adding/updating target paths.
  // This handles rename-only, rename+edit, chained renames, and rename+recreate cleanly,
  // while leaving staged copies (`C`) original paths intact.
  const removedOrigPaths = new Set();
  for (const item of eligiblePaths) {
    const isRename = item.renamed || item.x === 'R' || item.y === 'R';
    if (isRename && item.origPath) {
      const origRelPath = normalizeGitPath(item.origPath);
      if (origRelPath && !removedOrigPaths.has(origRelPath)) {
        removedOrigPaths.add(origRelPath);
        await execGit(['update-index', '--force-remove', '--', origRelPath], {
          cwd: worktree.path,
          env: isolatedEnv,
          allowExitCodes: [0, 1],
          timeout: options.timeout,
          signal: options.signal,
        });
        applied += 1;
      }
    }
  }

  // Pass 2: apply current working-tree state for every dirty target path
  for (const item of eligiblePaths) {
    const relPath = normalizeGitPath(item.path);
    const absPath = join(worktree.path, relPath);

    let st = null;
    try {
      st = await lstat(absPath);
    } catch {
      st = null;
    }

    if (!st) {
      // File deleted in working tree
      await execGit(['update-index', '--force-remove', '--', relPath], {
        cwd: worktree.path,
        env: isolatedEnv,
        allowExitCodes: [0, 1],
        timeout: options.timeout,
        signal: options.signal,
      });
      applied += 1;
      continue;
    }

    if (st.isSymbolicLink()) {
      let targetStr;
      try {
        targetStr = await readlink(absPath);
      } catch {
        skippedDirtyPaths.push({ path: relPath, reason: 'symlink_read_error' });
        continue;
      }
      const blobOid = await writeBlobToIsolatedOdb(
        Buffer.from(targetStr, 'utf8'),
        worktree.path,
        isolatedEnv,
        options,
      );
      if (!blobOid) {
        skippedDirtyPaths.push({ path: relPath, reason: 'symlink_hash_error' });
        continue;
      }
      await execGit(['update-index', '--add', '--cacheinfo', '120000', blobOid, relPath], {
        cwd: worktree.path,
        env: isolatedEnv,
        timeout: options.timeout,
        signal: options.signal,
      });
      applied += 1;
      continue;
    }

    if (!st.isFile()) {
      skippedDirtyPaths.push({
        path: relPath,
        reason: st.isDirectory() ? 'directory_or_submodule' : 'unsupported_entry_type',
      });
      continue;
    }

    if (st.size > MAX_VIRTUAL_BLOB_BYTES) {
      skippedDirtyPaths.push({
        path: relPath,
        reason: `exceeds_${Math.round(MAX_VIRTUAL_BLOB_BYTES / (1024 * 1024))}MB_virtual_blob_limit`,
      });
      continue;
    }

    let content;
    try {
      content = await readFile(absPath);
    } catch {
      skippedDirtyPaths.push({ path: relPath, reason: 'read_error' });
      continue;
    }

    const blobOid = await writeBlobToIsolatedOdb(content, worktree.path, isolatedEnv, options);
    if (!blobOid) {
      skippedDirtyPaths.push({ path: relPath, reason: 'hash_error' });
      continue;
    }

    const isExecutable = process.platform !== 'win32' && (st.mode & 0o111) !== 0;
    const mode = isExecutable ? '100755' : '100644';

    await execGit(['update-index', '--add', '--cacheinfo', mode, blobOid, relPath], {
      cwd: worktree.path,
      env: isolatedEnv,
      timeout: options.timeout,
      signal: options.signal,
    });
    applied += 1;
  }

  const incomplete = skippedDirtyPaths.length > 0;
  const incompleteReason = incomplete ? formatSkippedReason(worktree.label, skippedDirtyPaths) : null;

  if (applied === 0) {
    return {
      treeRef: worktree.head,
      synthetic: false,
      includedDirtyFiles: 0,
      incomplete,
      incompleteReason,
      skippedDirtyPaths,
    };
  }

  const writeTreeRes = await execGit(['write-tree'], {
    cwd: worktree.path,
    env: isolatedEnv,
    timeout: options.timeout,
    signal: options.signal,
  });

  return {
    treeRef: writeTreeRes.stdout.trim(),
    synthetic: true,
    includedDirtyFiles: applied,
    incomplete,
    incompleteReason,
    skippedDirtyPaths,
  };
}

/**
 * Compute Recommended Merge Order: sort worktrees from safest/cleanest to most conflicted/dirty.
 */
export function computeMergeOrder(activeWorktrees, mergeMatrix, collisions, worktreeScans) {
  const candidates = activeWorktrees.some((wt) => !wt.isMain)
    ? activeWorktrees.filter((wt) => !wt.isMain)
    : [...activeWorktrees];

  const scanById = new Map(worktreeScans.map((s) => [s.worktreeId, s]));

  const scored = candidates.map((wt) => {
    let conflictPairs = 0;
    let conflictFiles = 0;
    for (const pair of mergeMatrix) {
      if (pair.status === 'conflict' && (pair.worktreeA === wt.id || pair.worktreeB === wt.id)) {
        conflictPairs += 1;
        conflictFiles += pair.conflicts.length;
      }
    }

    let overlapCount = 0;
    for (const col of collisions) {
      if (col.severity === 'LINE_OVERLAP' && col.sides.some((s) => s.worktreeId === wt.id)) {
        overlapCount += 1;
      }
    }

    const scan = scanById.get(wt.id);
    const dirtyFileCount = scan ? scan.dirtyFileCount : 0;
    const touchedFileCount = scan ? scan.files.length : 0;

    return {
      worktreeId: wt.id,
      label: wt.label,
      branch: wt.branch,
      path: wt.path,
      conflictPairs,
      conflictFiles,
      overlapCount,
      dirtyFileCount,
      touchedFileCount,
    };
  });

  scored.sort((a, b) => (
    a.conflictPairs - b.conflictPairs
    || a.conflictFiles - b.conflictFiles
    || a.overlapCount - b.overlapCount
    || a.dirtyFileCount - b.dirtyFileCount
    || a.touchedFileCount - b.touchedFileCount
    || a.label.localeCompare(b.label)
  ));

  return scored.map((item, idx) => {
    const parts = [];
    if (item.conflictPairs === 0) {
      parts.push('0 predicted conflicts');
    } else {
      parts.push(`${item.conflictPairs} conflict ${item.conflictPairs === 1 ? 'pair' : 'pairs'} (${item.conflictFiles} ${item.conflictFiles === 1 ? 'file' : 'files'})`);
    }
    if (item.dirtyFileCount === 0) {
      parts.push('clean working tree');
    } else {
      parts.push(`${item.dirtyFileCount} uncommitted ${item.dirtyFileCount === 1 ? 'file' : 'files'}`);
    }
    if (item.conflictPairs > 0 && idx > 0) {
      parts.push('rebase after earlier merges');
    }

    return {
      rank: idx + 1,
      ...item,
      safeFirst: item.conflictPairs === 0 && item.overlapCount === 0,
      reason: parts.join(' · '),
    };
  });
}

/**
 * Predict pairwise 3-way merge conflicts across all active worktrees with ZERO writes to the real `.git/`.
 */
export async function predictMergeMatrix({
  activeWorktrees,
  commonGitDir,
  gitVersion,
  worktreeScans,
  collisions = [],
  options = {},
}) {
  if (activeWorktrees.length < 2) {
    return {
      supported: Boolean(gitVersion?.supportsMergeTreeWriteTree),
      status: 'single_worktree',
      reason: null,
      pairs: [],
      mergeOrder: [],
    };
  }

  if (!gitVersion?.supportsMergeTreeWriteTree) {
    const mergeOrder = computeMergeOrder(activeWorktrees, [], collisions, worktreeScans);
    return {
      supported: false,
      status: 'unsupported_git_version',
      reason: `git merge-tree --write-tree requires Git >= 2.38 (detected: ${gitVersion?.raw || 'unknown'}). Falling back to hunk collision & .env parity analysis.`,
      pairs: [],
      mergeOrder,
    };
  }

  const commonObjectsDir = join(commonGitDir, 'objects');
  const tmpRoot = await mkdtemp(join(tmpdir(), 'worktreeradar-odb-'));
  const tempOdb = join(tmpRoot, 'objects');

  try {
    await mkdir(tempOdb, { recursive: true });

    const scanById = new Map(worktreeScans.map((s) => [s.worktreeId, s]));
    const virtualTrees = new Map();

    // Synthesize virtual trees per active worktree strictly inside tempOdb/tempIndex
    for (let i = 0; i < activeWorktrees.length; i += 1) {
      const wt = activeWorktrees[i];
      const tempIndexFile = join(tmpRoot, `index-${i}`);
      let treeInfo;
      try {
        treeInfo = await buildVirtualTree(
          wt,
          scanById.get(wt.id),
          { tempOdb, commonObjectsDir, tempIndexFile },
          options,
        );
      } catch (err) {
        if (options.signal?.aborted || err?.name === 'AbortError') {
          throw err;
        }
        treeInfo = {
          treeRef: wt.head,
          synthetic: false,
          includedDirtyFiles: 0,
          incomplete: true,
          incompleteReason: `Failed to synthesize virtual tree for ${wt.label}: ${err instanceof Error ? err.message : String(err)}`,
          skippedDirtyPaths: [],
        };
      }
      virtualTrees.set(wt.id, treeInfo);
    }

    const isolatedOdbEnv = buildIsolatedOdbEnv(tempOdb, commonObjectsDir, null);
    const mainCwd = activeWorktrees[0].path;
    const pairs = [];

    for (let i = 0; i < activeWorktrees.length; i += 1) {
      for (let j = i + 1; j < activeWorktrees.length; j += 1) {
        const wtA = activeWorktrees[i];
        const wtB = activeWorktrees[j];
        const treeA = virtualTrees.get(wtA.id);
        const treeB = virtualTrees.get(wtB.id);

        const baseRes = await execGit(['merge-base', wtA.head, wtB.head], {
          cwd: mainCwd,
          env: isolatedOdbEnv,
          allowExitCodes: [0, 1, 128],
          timeout: options.timeout,
          signal: options.signal,
        });

        if (baseRes.exitCode !== 0 || !baseRes.stdout.trim()) {
          pairs.push({
            worktreeA: wtA.id,
            worktreeALabel: wtA.label,
            branchA: wtA.branch,
            worktreeB: wtB.id,
            worktreeBLabel: wtB.label,
            branchB: wtB.branch,
            includesUncommittedA: treeA.synthetic,
            includesUncommittedB: treeB.synthetic,
            mergeBase: null,
            status: 'no_common_ancestor',
            conflicts: [],
            error: null,
          });
          continue;
        }

        const mergeBase = baseRes.stdout.trim();

        // Fast-forward & identical-tree short-circuit:
        // If either side's tree equals the merge-base tree (or both sides have identical trees),
        // a 3-way merge is mathematically conflict-free and skips spawning merge-tree
        // (also preventing Git's alternate-ODB loose-object utime freshening).
        const [baseTreeRes, treeARes, treeBRes] = await Promise.all([
          execGit(['rev-parse', `${mergeBase}^{tree}`], {
            cwd: mainCwd,
            env: isolatedOdbEnv,
            allowExitCodes: [0, 1, 128],
            timeout: options.timeout,
            signal: options.signal,
          }),
          execGit(['rev-parse', `${treeA.treeRef}^{tree}`], {
            cwd: mainCwd,
            env: isolatedOdbEnv,
            allowExitCodes: [0, 1, 128],
            timeout: options.timeout,
            signal: options.signal,
          }),
          execGit(['rev-parse', `${treeB.treeRef}^{tree}`], {
            cwd: mainCwd,
            env: isolatedOdbEnv,
            allowExitCodes: [0, 1, 128],
            timeout: options.timeout,
            signal: options.signal,
          }),
        ]);
        const baseTreeOid = baseTreeRes.exitCode === 0 ? baseTreeRes.stdout.trim() : null;
        const oidA = treeARes.exitCode === 0 ? treeARes.stdout.trim() : null;
        const oidB = treeBRes.exitCode === 0 ? treeBRes.stdout.trim() : null;

        const pairIncompleteReasons = [
          treeA.incomplete ? treeA.incompleteReason : null,
          treeB.incomplete ? treeB.incompleteReason : null,
        ].filter(Boolean);
        const pairIncomplete = pairIncompleteReasons.length > 0;
        const pairIncompleteText = pairIncomplete ? pairIncompleteReasons.join('; ') : null;

        if (oidA && oidB && (oidA === oidB || (baseTreeOid && (oidA === baseTreeOid || oidB === baseTreeOid)))) {
          pairs.push({
            worktreeA: wtA.id,
            worktreeALabel: wtA.label,
            branchA: wtA.branch,
            worktreeB: wtB.id,
            worktreeBLabel: wtB.label,
            branchB: wtB.branch,
            includesUncommittedA: treeA.synthetic,
            includesUncommittedB: treeB.synthetic,
            mergeBase,
            status: pairIncomplete ? 'unknown' : 'clean',
            conflicts: [],
            error: pairIncompleteText,
          });
          continue;
        }

        const mergeRes = await execGit(
          [
            'merge-tree',
            '--write-tree',
            '--name-only',
            '-z',
            `--merge-base=${mergeBase}`,
            treeA.treeRef,
            treeB.treeRef,
          ],
          {
            cwd: mainCwd,
            env: isolatedOdbEnv,
            allowExitCodes: [0, 1],
            timeout: options.timeout,
            signal: options.signal,
          },
        ).catch((err) => ({ exitCode: err.exitCode ?? 2, stdout: err.stdout || '', stderr: err.stderr || err.message }));

        if (mergeRes.exitCode === 0) {
          pairs.push({
            worktreeA: wtA.id,
            worktreeALabel: wtA.label,
            branchA: wtA.branch,
            worktreeB: wtB.id,
            worktreeBLabel: wtB.label,
            branchB: wtB.branch,
            includesUncommittedA: treeA.synthetic,
            includesUncommittedB: treeB.synthetic,
            mergeBase,
            status: pairIncomplete ? 'unknown' : 'clean',
            conflicts: [],
            error: pairIncompleteText,
          });
        } else if (mergeRes.exitCode === 1) {
          const parsed = parseMergeTreeZOutput(mergeRes.stdout, 1);
          pairs.push({
            worktreeA: wtA.id,
            worktreeALabel: wtA.label,
            branchA: wtA.branch,
            worktreeB: wtB.id,
            worktreeBLabel: wtB.label,
            branchB: wtB.branch,
            includesUncommittedA: treeA.synthetic,
            includesUncommittedB: treeB.synthetic,
            mergeBase,
            status: 'conflict',
            conflicts: parsed.conflicts,
            error: null,
          });
        } else {
          pairs.push({
            worktreeA: wtA.id,
            worktreeALabel: wtA.label,
            branchA: wtA.branch,
            worktreeB: wtB.id,
            worktreeBLabel: wtB.label,
            branchB: wtB.branch,
            includesUncommittedA: treeA.synthetic,
            includesUncommittedB: treeB.synthetic,
            mergeBase,
            status: 'error',
            conflicts: [],
            error: mergeRes.stderr.trim() || `git merge-tree failed with exit code ${mergeRes.exitCode}`,
          });
        }
      }
    }

    const mergeOrder = computeMergeOrder(activeWorktrees, pairs, collisions, worktreeScans);

    return {
      supported: true,
      status: 'ok',
      reason: null,
      pairs,
      mergeOrder,
    };
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}
