import { normalizeGitPath } from './git.mjs';

export const DEFAULT_PROXIMITY_LINES = 3;

export const SEVERITY = Object.freeze({
  LINE_OVERLAP: 'LINE_OVERLAP',
  FILE_COLLISION: 'FILE_COLLISION',
  CLEAN: 'CLEAN',
});

/**
 * Compute distance between two inclusive 1-based line intervals [aStart, aEnd] and [bStart, bEnd].
 * Returns 0 when overlapping, or positive gap in lines otherwise.
 */
export function intervalDistance(aStart, aEnd, bStart, bEnd) {
  if (aStart <= bEnd && bStart <= aEnd) return 0;
  return aStart > bEnd ? aStart - bEnd : bStart - aEnd;
}

function compareHunkOverlap(hunkA, hunkB, proximityLines) {
  // Prefer base-file (old) coordinates when both hunks modify an existing tracked file,
  // so line shifts earlier in the file don't hide a genuine semantic overlap.
  const bothHaveOldCoords = hunkA.oldStart > 0 && hunkB.oldStart > 0;
  if (bothHaveOldCoords) {
    const oldDist = intervalDistance(hunkA.oldStart, hunkA.oldEnd, hunkB.oldStart, hunkB.oldEnd);
    if (oldDist <= proximityLines) {
      return { overlaps: true, distance: oldDist, coordinate: 'base' };
    }
  }

  // Also check new-file coordinates (handles untracked/newly created files and adjacent edits)
  const newDist = intervalDistance(hunkA.startLine, hunkA.endLine, hunkB.startLine, hunkB.endLine);
  if (newDist <= proximityLines) {
    return { overlaps: true, distance: newDist, coordinate: 'current' };
  }

  return { overlaps: false, distance: newDist, coordinate: 'current' };
}

function formatRange(start, end) {
  return start === end ? `L${start}` : `L${start}-L${end}`;
}

function summarizeFileRange(hunks, diffTruncated = false) {
  if (!hunks || hunks.length === 0) return diffTruncated ? 'diff truncated' : 'whole file';
  const start = Math.min(...hunks.map((h) => h.startLine));
  const end = Math.max(...hunks.map((h) => h.endLine));
  return formatRange(start, end);
}

/**
 * Analyze cross-worktree collisions from per-worktree diff hunk scans.
 */
export function analyzeCollisions(worktreeScans, options = {}) {
  const proximityLines = Number.isInteger(options.proximityLines) && options.proximityLines >= 0
    ? options.proximityLines
    : DEFAULT_PROXIMITY_LINES;

  const byFile = new Map();

  for (const scan of worktreeScans) {
    for (const file of scan.files) {
      const normPath = normalizeGitPath(file.path);
      if (!byFile.has(normPath)) {
        byFile.set(normPath, []);
      }
      byFile.get(normPath).push({
        worktreeId: scan.worktreeId,
        worktreeLabel: scan.worktreeLabel,
        worktreePath: scan.worktreePath,
        branch: scan.branch,
        head: scan.head,
        sources: file.sources,
        changeKind: file.changeKind,
        binary: file.binary,
        added: file.added,
        deleted: file.deleted,
        diffTruncated: Boolean(file.diffTruncated),
        hunks: file.hunks,
      });
    }
  }

  const collisions = [];
  const cleanFiles = [];

  for (const [filePath, sides] of byFile.entries()) {
    if (sides.length <= 1) {
      const only = sides[0];
      cleanFiles.push({
        filePath,
        severity: SEVERITY.CLEAN,
        worktreeId: only.worktreeId,
        worktreeLabel: only.worktreeLabel,
        branch: only.branch,
        changeKind: only.changeKind,
        sources: only.sources,
      });
      continue;
    }

    const pairs = [];
    let fileSeverity = SEVERITY.FILE_COLLISION;

    for (let i = 0; i < sides.length; i += 1) {
      for (let j = i + 1; j < sides.length; j += 1) {
        const sideA = sides[i];
        const sideB = sides[j];
        const overlapPairs = [];

        if (sideA.binary || sideB.binary) {
          // Concurrent edits to the same binary file are always hard collisions
          overlapPairs.push({
            rangeA: { startLine: 1, endLine: 1 },
            rangeB: { startLine: 1, endLine: 1 },
            distance: 0,
            coordinate: 'binary',
            sourceA: sideA.changeKind,
            sourceB: sideB.changeKind,
            previewA: '',
            previewB: '',
          });
        } else {
          for (const hA of sideA.hunks) {
            for (const hB of sideB.hunks) {
              const cmp = compareHunkOverlap(hA, hB, proximityLines);
              if (cmp.overlaps) {
                overlapPairs.push({
                  rangeA: { startLine: hA.startLine, endLine: hA.endLine, oldStart: hA.oldStart, oldEnd: hA.oldEnd },
                  rangeB: { startLine: hB.startLine, endLine: hB.endLine, oldStart: hB.oldStart, oldEnd: hB.oldEnd },
                  distance: cmp.distance,
                  coordinate: cmp.coordinate,
                  sourceA: hA.source,
                  sourceB: hB.source,
                  previewA: hA.preview,
                  previewB: hB.preview,
                });
              }
            }
          }
        }

        const pairSeverity = overlapPairs.length > 0 ? SEVERITY.LINE_OVERLAP : SEVERITY.FILE_COLLISION;
        if (pairSeverity === SEVERITY.LINE_OVERLAP) {
          fileSeverity = SEVERITY.LINE_OVERLAP;
        }

        const rangeDescA = overlapPairs.length > 0
          ? formatRange(overlapPairs[0].rangeA.startLine, overlapPairs[0].rangeA.endLine)
          : summarizeFileRange(sideA.hunks, sideA.diffTruncated);
        const rangeDescB = overlapPairs.length > 0
          ? formatRange(overlapPairs[0].rangeB.startLine, overlapPairs[0].rangeB.endLine)
          : summarizeFileRange(sideB.hunks, sideB.diffTruncated);

        const pairSummary = pairSeverity === SEVERITY.LINE_OVERLAP
          ? `${sideA.worktreeLabel} (${rangeDescA}, ${sideA.changeKind}) overlaps ${sideB.worktreeLabel} (${rangeDescB}, ${sideB.changeKind})`
          : `${sideA.worktreeLabel} (${rangeDescA}, ${sideA.changeKind}) & ${sideB.worktreeLabel} (${rangeDescB}, ${sideB.changeKind}) touch separate ranges`;

        pairs.push({
          worktreeA: sideA.worktreeId,
          worktreeALabel: sideA.worktreeLabel,
          branchA: sideA.branch,
          changeKindA: sideA.changeKind,
          worktreeB: sideB.worktreeId,
          worktreeBLabel: sideB.worktreeLabel,
          branchB: sideB.branch,
          changeKindB: sideB.changeKind,
          severity: pairSeverity,
          overlapPairs,
          summary: pairSummary,
        });
      }
    }

    const headlinePair = pairs.find((p) => p.severity === SEVERITY.LINE_OVERLAP) || pairs[0];
    collisions.push({
      filePath,
      severity: fileSeverity,
      worktreeCount: sides.length,
      sides,
      pairs,
      summary: headlinePair ? headlinePair.summary : `${sides.length} worktrees touch ${filePath}`,
    });
  }

  collisions.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === SEVERITY.LINE_OVERLAP ? -1 : 1;
    }
    return a.filePath.localeCompare(b.filePath);
  });

  cleanFiles.sort((a, b) => a.filePath.localeCompare(b.filePath));

  const lineOverlapCount = collisions.filter((c) => c.severity === SEVERITY.LINE_OVERLAP).length;
  const fileCollisionCount = collisions.filter((c) => c.severity === SEVERITY.FILE_COLLISION).length;

  return {
    proximityLines,
    collisions,
    cleanFiles,
    stats: {
      lineOverlapCount,
      fileCollisionCount,
      totalCollisions: collisions.length,
      cleanFileCount: cleanFiles.length,
    },
  };
}
