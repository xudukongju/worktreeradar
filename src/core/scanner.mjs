import { analyzeCollisions, DEFAULT_PROXIMITY_LINES } from './collision.mjs';
import {
  checkConfigParity,
  createEmptyConfigParity,
  DEFAULT_CONFIG_TARGETS,
  sanitizeConfigTargets,
} from './config-parity.mjs';
import { DEFAULT_MAX_DIRTY_FILES, scanAllWorktreeHunks } from './diff-hunks.mjs';
import { discoverWorktrees } from './discover.mjs';
import { checkEnvParity, DEFAULT_ENV_FILES } from './env-parity.mjs';
import { canonicalPath, getGitVersion } from './git.mjs';
import { predictMergeMatrix } from './merge-preview.mjs';
import { scanPortRadar } from './port-radar.mjs';
import { checkWorktreeHealth } from './worktree-health.mjs';

export const WORKTREERADAR_VERSION = '0.2.0';

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('WorktreeRadar scan aborted');
    err.name = 'AbortError';
    throw err;
  }
}

/**
 * Scan a Git repository and all of its active worktrees in strictly read-only mode.
 * Produces a stable snapshot containing worktrees, collisions, merge-tree conflict matrix,
 * recommended merge order, .env key parity issues, and aggregate summary metrics.
 */
export async function scanRepository(cwd = process.cwd(), options = {}) {
  const startedAt = Date.now();
  const targetCwd = canonicalPath(cwd);
  const proximityLines = Number.isInteger(options.proximityLines) && options.proximityLines >= 0
    ? options.proximityLines
    : DEFAULT_PROXIMITY_LINES;
  const maxDirtyFiles = Number.isInteger(options.maxDirtyFiles) && options.maxDirtyFiles > 0
    ? options.maxDirtyFiles
    : DEFAULT_MAX_DIRTY_FILES;
  const envFiles = Array.isArray(options.envFiles) && options.envFiles.length > 0
    ? options.envFiles
    : [...DEFAULT_ENV_FILES];
  const configTargets = Array.isArray(options.configTargets) && options.configTargets.length > 0
    ? sanitizeConfigTargets(options.configTargets)
    : [...DEFAULT_CONFIG_TARGETS];

  throwIfAborted(options.signal);

  const [gitVersion, discovery] = await Promise.all([
    getGitVersion(targetCwd, options),
    discoverWorktrees(targetCwd, options),
  ]);

  throwIfAborted(options.signal);

  const { commonGitDir, worktrees, activeWorktrees, mainWorktree, defaultBase } = discovery;

  // Run read-only worktree health & port radar BEFORE single-worktree fast path
  // so stale/prunable/orphan worktrees left behind after finishing parallel agents are still caught.
  const [worktreeHealth, portRadar] = await Promise.all([
    checkWorktreeHealth({
      worktrees,
      commonGitDir,
      mainWorktree,
      options,
    }),
    scanPortRadar(activeWorktrees, {
      probeListeners: options.probeListeners !== false,
      listenerProbe: options.listenerProbe,
      timeout: options.portProbeTimeoutMs,
      signal: options.signal,
    }),
  ]);

  throwIfAborted(options.signal);

  // Single worktree fast path: silent, zero noise (still surfaces stale/orphan health & port radar)
  if (activeWorktrees.length < 2) {
    const enrichedSingle = worktrees.map((wt) => ({
      ...wt,
      dirtyFileCount: 0,
      touchedFileCount: 0,
      hasUncommittedChanges: false,
      truncated: false,
      diffTruncated: false,
      truncationReason: null,
      scanError: null,
      files: [],
    }));
    const configParity = createEmptyConfigParity(activeWorktrees[0] || null, configTargets);

    return {
      meta: {
        tool: 'worktreeradar',
        version: WORKTREERADAR_VERSION,
        scannedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        cwd: targetCwd,
        commonGitDir,
        defaultBase,
        gitVersion,
        proximityLines,
        maxDirtyFiles,
        truncatedWorktrees: [],
        singleWorktree: true,
      },
      worktrees: enrichedSingle,
      collisions: [],
      cleanFiles: [],
      mergeMatrix: {
        supported: gitVersion.supportsMergeTreeWriteTree,
        status: 'single_worktree',
        reason: null,
        pairs: [],
      },
      mergeOrder: [],
      envParity: {
        baselineWorktreeId: activeWorktrees[0]?.id || null,
        baselineLabel: activeWorktrees[0]?.label || null,
        checkedFiles: envFiles,
        baselineFiles: [],
        issues: [],
        stats: {
          missingFileCount: 0,
          missingKeyCount: 0,
          extraKeyCount: 0,
          totalIssues: 0,
        },
      },
      worktreeHealth,
      configParity,
      portRadar,
      summary: {
        worktreeCount: worktrees.length,
        activeWorktreeCount: activeWorktrees.length,
        lineOverlapCount: 0,
        fileCollisionCount: 0,
        totalCollisionCount: 0,
        cleanFileCount: 0,
        predictedConflictPairCount: 0,
        predictedConflictFileCount: 0,
        envIssueCount: 0,
        staleWorktreeCount: worktreeHealth.stats.staleCount,
        orphanDirCount: worktreeHealth.stats.orphanDirCount,
        worktreeHealthIssueCount: worktreeHealth.stats.totalIssues,
        configDriftCount: 0,
        portConflictCount: portRadar.stats.conflictCount,
        portInUseCount: portRadar.stats.inUsePortCount,
        hasBlockingRisk: false,
      },
    };
  }

  // Scan diff hunks across all active worktrees, .env key parity, and AI config parity in parallel
  const [worktreeScans, envParity, configParity] = await Promise.all([
    scanAllWorktreeHunks(activeWorktrees, defaultBase, {
      ...options,
      maxDirtyFiles,
    }),
    checkEnvParity(activeWorktrees, { envFiles }),
    checkConfigParity(activeWorktrees, {
      configTargets,
      maxConfigFiles: options.maxConfigFiles,
      maxConfigFileBytes: options.maxConfigFileBytes,
    }),
  ]);

  throwIfAborted(options.signal);

  const collisionResult = analyzeCollisions(worktreeScans, { proximityLines });

  const mergeResult = await predictMergeMatrix({
    activeWorktrees,
    commonGitDir,
    gitVersion,
    worktreeScans,
    collisions: collisionResult.collisions,
    options,
  });

  throwIfAborted(options.signal);

  const scanById = new Map(worktreeScans.map((s) => [s.worktreeId, s]));
  const enrichedWorktrees = worktrees.map((wt) => {
    const scan = scanById.get(wt.id);
    return {
      ...wt,
      mergeBase: scan?.mergeBase || null,
      dirtyFileCount: scan?.dirtyFileCount || 0,
      touchedFileCount: scan?.files.length || 0,
      hasUncommittedChanges: Boolean(scan?.hasUncommittedChanges),
      truncated: Boolean(scan?.truncated),
      diffTruncated: Boolean(scan?.diffTruncated),
      truncationReason: scan?.truncationReason || null,
      scanError: scan?.scanError || null,
      files: scan?.files || [],
    };
  });

  const truncatedWorktrees = worktreeScans
    .filter((s) => s.truncated || s.scanError)
    .map((s) => ({
      worktreeId: s.worktreeId,
      label: s.worktreeLabel,
      dirtyFileCount: s.dirtyFileCount,
      diffTruncated: Boolean(s.diffTruncated),
      scanError: s.scanError || null,
      reason: s.truncationReason || s.scanError,
    }));

  const conflictPairs = mergeResult.pairs.filter((p) => p.status === 'conflict');
  const uniqueConflictFiles = new Set();
  for (const pair of conflictPairs) {
    for (const file of pair.conflicts) uniqueConflictFiles.add(file);
  }

  const summary = {
    worktreeCount: worktrees.length,
    activeWorktreeCount: activeWorktrees.length,
    lineOverlapCount: collisionResult.stats.lineOverlapCount,
    fileCollisionCount: collisionResult.stats.fileCollisionCount,
    totalCollisionCount: collisionResult.stats.totalCollisions,
    cleanFileCount: collisionResult.stats.cleanFileCount,
    predictedConflictPairCount: conflictPairs.length,
    predictedConflictFileCount: uniqueConflictFiles.size,
    envIssueCount: envParity.stats.totalIssues,
    staleWorktreeCount: worktreeHealth.stats.staleCount,
    orphanDirCount: worktreeHealth.stats.orphanDirCount,
    worktreeHealthIssueCount: worktreeHealth.stats.totalIssues,
    configDriftCount: configParity.stats.totalIssues,
    portConflictCount: portRadar.stats.conflictCount,
    portInUseCount: portRadar.stats.inUsePortCount,
    hasBlockingRisk: collisionResult.stats.lineOverlapCount > 0 || conflictPairs.length > 0,
  };

  return {
    meta: {
      tool: 'worktreeradar',
      version: WORKTREERADAR_VERSION,
      scannedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      cwd: targetCwd,
      commonGitDir,
      defaultBase,
      gitVersion,
      proximityLines,
      maxDirtyFiles,
      truncatedWorktrees,
      singleWorktree: false,
    },
    worktrees: enrichedWorktrees,
    collisions: collisionResult.collisions,
    cleanFiles: collisionResult.cleanFiles,
    mergeMatrix: {
      supported: mergeResult.supported,
      status: mergeResult.status,
      reason: mergeResult.reason,
      pairs: mergeResult.pairs,
    },
    mergeOrder: mergeResult.mergeOrder,
    envParity,
    worktreeHealth,
    configParity,
    portRadar,
    summary,
  };
}

/**
 * Single-flight latest-wins coordinator for watcher-driven rescans (used by VS Code extension).
 * Prevents concurrent subprocess storms by aborting stale scans when a newer request arrives.
 */
export function createLatestWinsScanner(scanFn = scanRepository) {
  let activeController = null;
  let sequence = 0;

  return {
    async scan(cwd, options = {}) {
      sequence += 1;
      const mySeq = sequence;

      if (activeController) {
        activeController.abort();
      }
      const controller = new AbortController();
      activeController = controller;

      try {
        const snapshot = await scanFn(cwd, {
          ...options,
          signal: controller.signal,
        });
        if (mySeq !== sequence) {
          return { stale: true, snapshot: null };
        }
        return { stale: false, snapshot };
      } catch (err) {
        if (controller.signal.aborted || err?.name === 'AbortError') {
          return { stale: true, snapshot: null };
        }
        throw err;
      } finally {
        if (activeController === controller) {
          activeController = null;
        }
      }
    },
    cancel() {
      if (activeController) {
        activeController.abort();
        activeController = null;
      }
    },
  };
}
