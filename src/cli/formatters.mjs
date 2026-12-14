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
    const healthIssues = s.worktreeHealthIssueCount || 0;
    const portConflicts = s.portConflictCount || 0;
    if (healthIssues === 0 && portConflicts === 0) {
      lines.push(c.green('Single worktree detected — silent mode (0 cross-worktree collisions).'));
      return lines.join('\n');
    }
    lines.push(c.amber(`Single active worktree detected — ${healthIssues} worktree health notice(s), ${portConflicts} port conflict(s).`));
    lines.push('');
    if (healthIssues > 0) {
      lines.push(formatHealthText(snapshot, { color: options.color, embedded: true }));
    }
    if (portConflicts > 0) {
      if (healthIssues > 0) lines.push('');
      lines.push(formatPortsText(snapshot, { color: options.color, embedded: true }));
    }
    return lines.join('\n');
  }

  const healthCount = s.worktreeHealthIssueCount || 0;
  const configDriftCount = s.configDriftCount || 0;
  const portConflictCount = s.portConflictCount || 0;

  const statusParts = [
    `${s.activeWorktreeCount} active WTs`,
    s.lineOverlapCount > 0 ? c.red(`${s.lineOverlapCount} line overlap`) : c.green('0 line overlap'),
    s.fileCollisionCount > 0 ? c.amber(`${s.fileCollisionCount} same-file`) : '0 same-file',
    s.predictedConflictPairCount > 0 ? c.red(`${s.predictedConflictPairCount} merge conflict pair`) : c.green('0 merge conflict'),
    s.envIssueCount > 0 ? c.amber(`${s.envIssueCount} .env drift`) : c.green('0 .env drift'),
    configDriftCount > 0 ? c.amber(`${configDriftCount} AI config drift`) : c.green('0 AI config drift'),
    portConflictCount > 0 ? c.amber(`${portConflictCount} port conflict`) : c.green('0 port conflict'),
    healthCount > 0 ? c.amber(`${healthCount} stale/orphan WT`) : c.green('0 stale WT'),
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
  if (snapshot.configParity) {
    lines.push('');
    lines.push(formatConfigText(snapshot, { color: options.color, embedded: true }));
  }
  if (snapshot.portRadar) {
    lines.push('');
    lines.push(formatPortsText(snapshot, { color: options.color, embedded: true }));
  }
  if (snapshot.worktreeHealth) {
    lines.push('');
    lines.push(formatHealthText(snapshot, { color: options.color, embedded: true }));
  }

  const hasConfigTruncated = Boolean(snapshot.configParity?.truncated);
  if (snapshot.meta.truncatedWorktrees.length > 0 || hasConfigTruncated) {
    lines.push('');
    lines.push(c.amber('Warnings:'));
    for (const w of snapshot.meta.truncatedWorktrees) {
      lines.push(`  - ${w.reason}`);
    }
    if (hasConfigTruncated) {
      lines.push('  - AI config parity scan was truncated (file-count or file-size limit reached); config drift results may be incomplete.');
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

export function formatHealthText(snapshot, options = {}) {
  const c = makePalette(Boolean(options.color));
  const lines = [];

  if (!options.embedded) {
    lines.push(`${c.bold('WorktreeRadar Worktree Health')} ${c.dim(`(${snapshot.meta.cwd})`)}`);
  } else {
    lines.push(c.bold('Worktree Health (Read-Only)'));
  }

  const health = snapshot.worktreeHealth;
  if (!health || (health.staleWorktrees.length === 0 && health.orphanDirs.length === 0 && health.lockedWorktrees.length === 0)) {
    lines.push(`  ${c.green('HEALTHY')} No stale/prunable worktrees or orphan agent directories detected.`);
    return lines.join('\n');
  }

  for (const item of health.staleWorktrees) {
    lines.push(`  ${c.red('[STALE]')}  ${c.bold(item.label)} (${item.status}) — ${item.reason}`);
    lines.push(`           ${c.dim(item.path)}`);
  }

  for (const dir of health.orphanDirs) {
    const tag = dir.kind === 'broken_git_pointer' ? c.red('[ORPHAN]') : c.amber('[ORPHAN]');
    lines.push(`  ${tag} ${c.bold(dir.relPath)} (${dir.kind}, ${dir.topLevelEntryCount} top-level entries) — ${dir.reason}`);
  }

  for (const wt of health.lockedWorktrees) {
    lines.push(`  ${c.dim('[LOCKED]')} ${c.bold(wt.label)} — ${wt.lockReason || 'locked'}`);
  }

  if (health.suggestedCommands && health.suggestedCommands.length > 0) {
    lines.push(`  ${c.dim('Suggested commands (not executed):')}`);
    for (const cmd of health.suggestedCommands) {
      const mode = cmd.readOnly ? c.green('read-only') : c.amber('manual');
      lines.push(`    $ ${c.cyan(cmd.command)} ${c.dim(`[${mode}] ${cmd.description}`)}`);
    }
  }

  return lines.join('\n');
}

export function formatConfigText(snapshot, options = {}) {
  const c = makePalette(Boolean(options.color));
  const lines = [];

  if (!options.embedded) {
    lines.push(`${c.bold('WorktreeRadar AI Config Parity')} ${c.dim(`(${snapshot.meta.cwd})`)}`);
  } else {
    lines.push(c.bold('AI Config Parity (SHA-256 Digests Only)'));
  }

  const parity = snapshot.configParity;
  if (!parity || parity.issues.length === 0) {
    if (parity?.truncated) {
      lines.push(`  ${c.amber('[TRUNCATED]')} No AI config drift found in scanned files, but scan hit file-count/size limit (results are partial).`);
      return lines.join('\n');
    }
    lines.push(`  ${c.green('ALIGNED')} No AI config drift detected vs ${parity?.baselineLabel || 'main'}.`);
    return lines.join('\n');
  }

  for (const issue of parity.issues) {
    const tag = issue.status === 'missing_dir'
      ? c.red('[MISSING DIR]  ')
      : issue.status === 'missing_file'
        ? c.red('[MISSING FILE] ')
        : issue.status === 'extra_file'
          ? c.dim('[EXTRA FILE]   ')
          : c.amber('[CONTENT DRIFT]');

    let detail = '';
    if (issue.status === 'missing_dir') {
      detail = `${(issue.missingFiles || []).length} files missing`;
    } else if (issue.status === 'content_drift') {
      detail = `${(issue.baselineHash || '').slice(0, 8)} vs ${(issue.targetHash || '').slice(0, 8)}`;
    } else if (issue.status === 'missing_file') {
      detail = `base ${(issue.baselineHash || '').slice(0, 8)}`;
    } else {
      detail = `peer ${(issue.targetHash || '').slice(0, 8)}`;
    }

    lines.push(`  ${tag} ${c.bold(issue.worktreeLabel)} ${issue.path} ${c.dim(`(${detail})`)}`);
  }

  if (parity.truncated) {
    lines.push(`  ${c.amber('[TRUNCATED]')} AI config parity scan hit file-count or file-size limit; results are partial.`);
  }

  return lines.join('\n');
}

export function formatPortsText(snapshot, options = {}) {
  const c = makePalette(Boolean(options.color));
  const lines = [];

  if (!options.embedded) {
    lines.push(`${c.bold('WorktreeRadar Dev-Server Port Radar')} ${c.dim(`(${snapshot.meta.cwd})`)}`);
  } else {
    lines.push(c.bold('Dev-Server Port Radar'));
  }

  const radar = snapshot.portRadar;
  if (!radar || (radar.conflicts.length === 0 && radar.declarations.length === 0)) {
    lines.push(`  ${c.green('CLEAR')} No static dev-server port declarations found across active worktrees.`);
    return lines.join('\n');
  }

  if (radar.conflicts.length === 0) {
    lines.push(`  ${c.green('CLEAR')} ${radar.declarations.length} port declaration(s), 0 cross-worktree port conflicts.`);
    for (const d of radar.declarations) {
      lines.push(`    :${d.port}  ${d.worktreeLabel} ${c.dim(`(${d.source}: ${d.sourceDetail})`)}`);
    }
  } else {
    for (const conflict of radar.conflicts) {
      const tag = conflict.inUse ? c.red('[PORT IN USE]  ') : c.amber('[PORT CONFLICT]');
      const wtSummary = conflict.worktrees
        .map((w) => `${w.worktreeLabel} [${w.sources.join(', ')}]`)
        .join(' vs ');
      const liveText = conflict.inUse
        ? ` — listening: ${conflict.listeners.map((l) => `${l.process || 'pid'}:${l.pid ?? '?'}`).join(', ')}`
        : '';
      lines.push(`  ${tag} ${c.bold(`:${conflict.port}`)} ${wtSummary}${c.red(liveText)}`);
    }
  }

  if (radar.probe && radar.probe.status === 'unavailable') {
    lines.push(`  ${c.dim(`Listener probe unavailable: ${radar.probe.reason || 'restricted'}`)}`);
  }

  return lines.join('\n');
}
