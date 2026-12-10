function makePalette(useColor) {
  if (!useColor) {
    return {
      bold: (s) => s,
      dim: (s) => s,
      red: (s) => s,
      amber: (s) => s,
      green: (s) => s,
      cyan: (s) => s,
    };
  }
  return {
    bold: (s) => `\u001b[1m${s}\u001b[0m`,
    dim: (s) => `\u001b[2m${s}\u001b[0m`,
    red: (s) => `\u001b[31m${s}\u001b[0m`,
    amber: (s) => `\u001b[33m${s}\u001b[0m`,
    green: (s) => `\u001b[32m${s}\u001b[0m`,
    cyan: (s) => `\u001b[36m${s}\u001b[0m`,
  };
}

export function formatScanText(snapshot, options = {}) {
  const c = makePalette(Boolean(options.color));
  const lines = [];
  const s = snapshot.summary;

  lines.push(
    `${c.bold('WorktreeRadar')} v${snapshot.meta.version} ${c.dim(`(${snapshot.meta.durationMs}ms · Git ${snapshot.meta.gitVersion.major}.${snapshot.meta.gitVersion.minor}.${snapshot.meta.gitVersion.patch})`)}`,
  );
  lines.push(c.dim(`Repo: ${snapshot.meta.cwd}`));

  if (snapshot.meta.singleWorktree) {
    lines.push(c.green('Single worktree detected — silent mode (0 cross-worktree collisions).'));
    return lines.join('\n');
  }

  const statusParts = [
    `${s.activeWorktreeCount} active WTs`,
    s.lineOverlapCount > 0 ? c.red(`${s.lineOverlapCount} line overlap`) : c.green('0 line overlap'),
    s.fileCollisionCount > 0 ? c.amber(`${s.fileCollisionCount} same-file`) : '0 same-file',
    s.predictedConflictPairCount > 0 ? c.red(`${s.predictedConflictPairCount} merge conflict pair`) : c.green('0 merge conflict'),
    s.envIssueCount > 0 ? c.amber(`${s.envIssueCount} .env drift`) : c.green('0 .env drift'),
  ];
  lines.push(`Summary: ${statusParts.join(' · ')}`);
  lines.push('');

  lines.push(c.bold('Active Collisions'));
  if (snapshot.collisions.length === 0) {
    lines.push(`  ${c.green('CLEAN')} No overlapping files across active worktrees.`);
  } else {
    for (const col of snapshot.collisions) {
      const tag = col.severity === 'LINE_OVERLAP'
        ? c.red('[LINE_OVERLAP]')
        : c.amber('[FILE_COLLISION]');
      lines.push(`  ${tag} ${c.bold(col.filePath)}`);
      for (const pair of col.pairs) {
        lines.push(`    ${pair.summary}`);
      }
    }
  }
  lines.push('');

  lines.push(formatMatrixText(snapshot, { color: options.color, embedded: true }));
  lines.push('');
  lines.push(formatEnvText(snapshot, { color: options.color, embedded: true }));

  if (snapshot.meta.truncatedWorktrees.length > 0) {
    lines.push('');
    lines.push(c.amber('Warnings:'));
    for (const w of snapshot.meta.truncatedWorktrees) {
      lines.push(`  - ${w.reason}`);
    }
  }

  return lines.join('\n');
}

export function formatMatrixText(snapshot, options = {}) {
  const c = makePalette(Boolean(options.color));
  const lines = [];

  if (!options.embedded) {
    lines.push(`${c.bold('WorktreeRadar Merge-Tree Matrix')} ${c.dim(`(${snapshot.meta.cwd})`)}`);
  } else {
    lines.push(c.bold('Merge-Tree Matrix (Zero-Write Isolated ODB)'));
  }

  if (snapshot.meta.singleWorktree) {
    lines.push(`  ${c.dim('Single worktree — nothing to merge.')}`);
    return lines.join('\n');
  }

  if (!snapshot.mergeMatrix.supported) {
    lines.push(`  ${c.amber('[UNSUPPORTED]')} ${snapshot.mergeMatrix.reason}`);
  } else if (snapshot.mergeMatrix.pairs.length === 0) {
    lines.push(`  ${c.dim('No worktree pairs.')}`);
  } else {
    for (const pair of snapshot.mergeMatrix.pairs) {
      const pairTitle = `${pair.worktreeALabel} × ${pair.worktreeBLabel}`;
      if (pair.status === 'conflict') {
        lines.push(`  ${c.red('[CONFLICT]')} ${c.bold(pairTitle)} -> ${pair.conflicts.join(', ')}`);
      } else if (pair.status === 'clean') {
        lines.push(`  ${c.green('[CLEAN]')}    ${pairTitle}`);
      } else if (pair.status === 'no_common_ancestor') {
        lines.push(`  ${c.dim('[UNRELATED]')} ${pairTitle} (no common ancestor)`);
      } else if (pair.status === 'unknown') {
        lines.push(`  ${c.amber('[UNKNOWN]')}  ${pairTitle}: ${pair.error || 'incomplete uncommitted state'}`);
      } else {
        lines.push(`  ${c.amber('[ERROR]')}    ${pairTitle}: ${pair.error || 'unknown error'}`);
      }
    }
  }

  if (snapshot.mergeOrder && snapshot.mergeOrder.length > 0) {
    lines.push('');
    lines.push(c.bold('Recommended Merge Order'));
    for (const item of snapshot.mergeOrder) {
      lines.push(`  ${item.rank}. ${c.cyan(item.label)} ${c.dim(`(${item.branch || 'detached'})`)} — ${item.reason}`);
    }
  }

  return lines.join('\n');
}

export function formatEnvText(snapshot, options = {}) {
  const c = makePalette(Boolean(options.color));
  const lines = [];

  if (!options.embedded) {
    lines.push(`${c.bold('WorktreeRadar .env Key Parity')} ${c.dim(`(${snapshot.meta.cwd})`)}`);
  } else {
    lines.push(c.bold('.env Key Parity (Key Names Only)'));
  }

  const parity = snapshot.envParity;
  if (!parity || parity.issues.length === 0) {
    lines.push(`  ${c.green('ALIGNED')} No missing files or key-name drift vs ${parity?.baselineLabel || 'main'}.`);
    return lines.join('\n');
  }

  for (const issue of parity.issues) {
    const tag = issue.status === 'missing_file'
      ? c.red('[MISSING FILE]')
      : issue.status === 'extra_file'
        ? c.dim('[EXTRA FILE]  ')
        : c.amber('[KEY DRIFT]   ');
    const detailParts = [];
    if (issue.missingKeys.length > 0) {
      detailParts.push(`missing: ${issue.missingKeys.join(', ')}`);
    }
    if (issue.extraKeys.length > 0) {
      detailParts.push(`extra: ${issue.extraKeys.join(', ')}`);
    }
    lines.push(`  ${tag} ${c.bold(issue.worktreeLabel)} ${issue.file} (${detailParts.join('; ')})`);
  }

  return lines.join('\n');
}
