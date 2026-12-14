/**
 * Standalone zero-external, zero-<script> HTML Radar Report renderer.
 * Strict HTML escaping prevents XSS from untrusted branch names, filenames, or hunk previews.
 */

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatRange(start, end) {
  return start === end ? `L${start}` : `L${start}–L${end}`;
}

function renderStatusPill(label, tone) {
  return `<span class="pill pill-${escapeHtml(tone)}">${escapeHtml(label)}</span>`;
}

function renderWorktreeTable(snapshot) {
  const rows = snapshot.worktrees.map((wt) => {
    const branchLabel = wt.bare
      ? 'bare'
      : wt.detached
        ? `detached @ ${(wt.head || '').slice(0, 7)}`
        : (wt.branch || 'HEAD');

    const flags = [];
    if (wt.isMain) flags.push('base');
    if (wt.locked) flags.push('locked');
    if (wt.prunable) flags.push('prunable');
    if (wt.truncated) flags.push('truncated');

    const stateLabel = wt.hasUncommittedChanges
      ? `${wt.dirtyFileCount} uncommitted`
      : wt.touchedFileCount > 0
        ? `${wt.touchedFileCount} committed`
        : 'clean';

    return `
      <tr>
        <td class="mono strong">${escapeHtml(wt.label)}</td>
        <td class="mono">${escapeHtml(branchLabel)}</td>
        <td class="mono muted">${escapeHtml(wt.path)}</td>
        <td>${escapeHtml(stateLabel)}${flags.length ? ` <span class="muted">(${escapeHtml(flags.join(', '))})</span>` : ''}</td>
      </tr>`;
  }).join('');

  return `
    <section class="section">
      <div class="section-head">
        <h2>Worktrees</h2>
        <span class="meta-note">${escapeHtml(String(snapshot.summary.activeWorktreeCount))} active · base ${escapeHtml(snapshot.meta.defaultBase?.branch || 'HEAD')}</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Worktree</th>
              <th>Branch</th>
              <th>Path</th>
              <th>Working State</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>`;
}

function renderCollisionsSection(snapshot) {
  if (snapshot.collisions.length === 0) {
    return `
      <section class="section">
        <div class="section-head">
          <h2>Active Collisions</h2>
          ${renderStatusPill('No collisions', 'clean')}
        </div>
        <p class="empty-note">All active worktrees touch disjoint files.</p>
      </section>`;
  }

  const items = snapshot.collisions.map((col) => {
    const isHard = col.severity === 'LINE_OVERLAP';
    const badge = isHard
      ? renderStatusPill('LINE OVERLAP', 'danger')
      : renderStatusPill('SAME FILE', 'warn');

    const pairBlocks = col.pairs.map((pair) => {
      const overlapsHtml = pair.overlapPairs.slice(0, 3).map((ov) => {
        const previewBlock = (ov.previewA || ov.previewB)
          ? `<div class="preview-grid">
              ${ov.previewA ? `<div class="preview-box"><div class="preview-title">${escapeHtml(pair.worktreeALabel)} · ${escapeHtml(formatRange(ov.rangeA.startLine, ov.rangeA.endLine))} · ${escapeHtml(ov.sourceA)}</div><pre>${escapeHtml(ov.previewA)}</pre></div>` : ''}
              ${ov.previewB ? `<div class="preview-box"><div class="preview-title">${escapeHtml(pair.worktreeBLabel)} · ${escapeHtml(formatRange(ov.rangeB.startLine, ov.rangeB.endLine))} · ${escapeHtml(ov.sourceB)}</div><pre>${escapeHtml(ov.previewB)}</pre></div>` : ''}
            </div>`
          : '';
        return `
          <div class="overlap-detail">
            <span class="mono">${escapeHtml(pair.worktreeALabel)} ${escapeHtml(formatRange(ov.rangeA.startLine, ov.rangeA.endLine))}</span>
            <span class="muted">vs</span>
            <span class="mono">${escapeHtml(pair.worktreeBLabel)} ${escapeHtml(formatRange(ov.rangeB.startLine, ov.rangeB.endLine))}</span>
            <span class="muted">(${ov.distance === 0 ? 'direct overlap' : `${escapeHtml(String(ov.distance))} lines apart`})</span>
            ${previewBlock}
          </div>`;
      }).join('');

      return `
        <div class="pair-row">
          <div class="pair-summary">${escapeHtml(pair.summary)}</div>
          ${overlapsHtml}
        </div>`;
    }).join('');

    return `
      <article class="collision-item ${isHard ? 'tone-danger' : 'tone-warn'}">
        <div class="collision-head">
          <span class="mono file-path">${escapeHtml(col.filePath)}</span>
          ${badge}
        </div>
        ${pairBlocks}
      </article>`;
  }).join('');

  return `
    <section class="section">
      <div class="section-head">
        <h2>Active Collisions</h2>
        <span class="meta-note">${escapeHtml(String(snapshot.summary.lineOverlapCount))} line overlaps · ${escapeHtml(String(snapshot.summary.fileCollisionCount))} same-file · proximity ±${escapeHtml(String(snapshot.meta.proximityLines))} lines</span>
      </div>
      <div class="collision-list">${items}</div>
    </section>`;
}

function renderMergeSection(snapshot) {
  const matrix = snapshot.mergeMatrix;
  let body = '';

  if (!matrix.supported) {
    body = `<p class="notice">${escapeHtml(matrix.reason || 'git merge-tree --write-tree requires Git >= 2.38.')}</p>`;
  } else if (matrix.pairs.length === 0) {
    body = `<p class="empty-note">Need at least two active worktrees to compute pairwise merge previews.</p>`;
  } else {
    const pairRows = matrix.pairs.map((p) => {
      const statusBadge = p.status === 'conflict'
        ? renderStatusPill(`${p.conflicts.length} conflict${p.conflicts.length === 1 ? '' : 's'}`, 'danger')
        : p.status === 'clean'
          ? renderStatusPill('Clean merge', 'clean')
          : p.status === 'no_common_ancestor'
            ? renderStatusPill('No common ancestor', 'neutral')
            : p.status === 'unknown'
              ? renderStatusPill('Unknown', 'warn')
              : renderStatusPill('Error', 'warn');

      const detail = p.status === 'conflict'
        ? p.conflicts.map((f) => `<code class="chip">${escapeHtml(f)}</code>`).join(' ')
        : p.error
          ? `<span class="muted">${escapeHtml(p.error)}</span>`
          : `<span class="muted">Zero conflict markers predicted</span>`;

      const syntheticTag = (p.includesUncommittedA || p.includesUncommittedB)
        ? `<span class="muted"> (includes live uncommitted edits)</span>`
        : '';

      return `
        <tr>
          <td class="mono strong">${escapeHtml(p.worktreeALabel)} × ${escapeHtml(p.worktreeBLabel)}${syntheticTag}</td>
          <td>${statusBadge}</td>
          <td>${detail}</td>
        </tr>`;
    }).join('');

    body = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Worktree Pair</th>
              <th>3-Way Preview</th>
              <th>Conflicting Files</th>
            </tr>
          </thead>
          <tbody>${pairRows}</tbody>
        </table>
      </div>`;
  }

  const orderRows = (snapshot.mergeOrder || []).map((item) => `
    <li>
      <span class="order-rank">${escapeHtml(String(item.rank))}</span>
      <span class="mono strong">${escapeHtml(item.label)}</span>
      <span class="mono muted">${escapeHtml(item.branch || 'detached')}</span>
      <span class="muted">— ${escapeHtml(item.reason)}</span>
    </li>`).join('');

  const orderHtml = orderRows
    ? `<div class="order-block"><h3>Recommended Merge Order</h3><ol class="order-list">${orderRows}</ol></div>`
    : '';

  return `
    <section class="section">
      <div class="section-head">
        <h2>Merge-Tree Matrix</h2>
        <span class="meta-note">Zero-write isolated ODB · Git ${escapeHtml(`${snapshot.meta.gitVersion.major}.${snapshot.meta.gitVersion.minor}.${snapshot.meta.gitVersion.patch}`)}</span>
      </div>
      ${body}
      ${orderHtml}
    </section>`;
}

function renderEnvParitySection(snapshot) {
  const parity = snapshot.envParity;
  if (!parity || parity.issues.length === 0) {
    return `
      <section class="section">
        <div class="section-head">
          <h2>.env Key Parity</h2>
          ${renderStatusPill('Keys aligned', 'clean')}
        </div>
        <p class="empty-note">No missing files or key-name drift detected relative to ${escapeHtml(parity?.baselineLabel || 'main')}. Values are never read or displayed.</p>
      </section>`;
  }

  const rows = parity.issues.map((issue) => {
    const statusBadge = issue.status === 'missing_file'
      ? renderStatusPill('Missing file', 'danger')
      : issue.status === 'extra_file'
        ? renderStatusPill('Extra file', 'neutral')
        : renderStatusPill('Key drift', 'warn');

    const missingHtml = issue.missingKeys.length
      ? `<div><span class="muted">Missing keys:</span> ${issue.missingKeys.map((k) => `<code class="chip chip-danger">${escapeHtml(k)}</code>`).join(' ')}</div>`
      : '';
    const extraHtml = issue.extraKeys.length
      ? `<div><span class="muted">Extra keys:</span> ${issue.extraKeys.map((k) => `<code class="chip">${escapeHtml(k)}</code>`).join(' ')}</div>`
      : '';

    return `
      <tr>
        <td class="mono strong">${escapeHtml(issue.worktreeLabel)}</td>
        <td class="mono">${escapeHtml(issue.file)}</td>
        <td>${statusBadge}</td>
        <td>${missingHtml}${extraHtml}</td>
      </tr>`;
  }).join('');

  return `
    <section class="section">
      <div class="section-head">
        <h2>.env Key Parity</h2>
        <span class="meta-note">Key names only · baseline ${escapeHtml(parity.baselineLabel || 'main')} · zero secret values stored</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Worktree</th>
              <th>File</th>
              <th>Status</th>
              <th>Key Differences</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>`;
}

function renderWorktreeHealthSection(snapshot) {
  const health = snapshot.worktreeHealth;
  if (!health) {
    return '';
  }

  const stale = health.staleWorktrees || [];
  const orphans = health.orphanDirs || [];
  const locked = health.lockedWorktrees || [];
  const commands = health.suggestedCommands || [];

  if (stale.length === 0 && orphans.length === 0 && locked.length === 0) {
    return `
      <section class="section">
        <div class="section-head">
          <h2>Worktree Health</h2>
          ${renderStatusPill('Healthy', 'clean')}
        </div>
        <p class="empty-note">No stale/prunable worktrees, broken gitdir pointers, or unregistered orphan agent directories detected.</p>
      </section>`;
  }

  const rows = [];
  for (const item of stale) {
    const label = item.status === 'broken_gitdir' || item.status === 'broken_git_pointer'
      ? 'Broken pointer'
      : item.status === 'prunable'
        ? 'Prunable'
        : item.status === 'missing_dir'
          ? 'Missing dir'
          : 'Inactive';
    rows.push(`
      <tr>
        <td class="mono strong">${escapeHtml(item.label)}</td>
        <td>${renderStatusPill(label, 'danger')}</td>
        <td class="mono muted">${escapeHtml(item.path)}</td>
        <td>${escapeHtml(item.reason || '')}</td>
      </tr>`);
  }
  for (const dir of orphans) {
    const label = dir.kind === 'broken_git_pointer'
      ? 'Orphan (broken .git)'
      : dir.kind === 'residual_orphan_dir'
        ? 'Residual orphan'
        : 'Orphan dir';
    rows.push(`
      <tr>
        <td class="mono strong">${escapeHtml(dir.relPath)}</td>
        <td>${renderStatusPill(label, 'warn')}</td>
        <td class="mono muted">${escapeHtml(dir.path)}</td>
        <td>${escapeHtml(dir.reason || '')} <span class="muted">(${escapeHtml(String(dir.topLevelEntryCount))} top-level ${dir.topLevelEntryCount === 1 ? 'entry' : 'entries'})</span></td>
      </tr>`);
  }
  for (const wt of locked) {
    rows.push(`
      <tr>
        <td class="mono strong">${escapeHtml(wt.label)}</td>
        <td>${renderStatusPill('Locked', 'neutral')}</td>
        <td class="mono muted">${escapeHtml(wt.path)}</td>
        <td>${escapeHtml(wt.lockReason || 'Locked worktree')}</td>
      </tr>`);
  }

  const cmdHtml = commands.length > 0
    ? `<div class="order-block">
        <h3>Suggested Read-Only &amp; Cleanup Commands (Not Executed)</h3>
        <ol class="order-list">${commands.map((c, idx) => `
          <li>
            <span class="order-rank">${escapeHtml(String(idx + 1))}</span>
            <code class="chip">${escapeHtml(c.command)}</code>
            ${c.readOnly ? renderStatusPill('read-only', 'clean') : renderStatusPill('manual cleanup', 'warn')}
            <span class="muted">${escapeHtml(c.description)}</span>
          </li>`).join('')}
        </ol>
      </div>`
    : '';

  return `
    <section class="section">
      <div class="section-head">
        <h2>Worktree Health</h2>
        <span class="meta-note">${escapeHtml(String(stale.length))} stale · ${escapeHtml(String(orphans.length))} orphan dir${orphans.length === 1 ? '' : 's'} · ${escapeHtml(String(locked.length))} locked</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Entry</th>
              <th>Status</th>
              <th>Path</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>${rows.join('')}</tbody>
        </table>
      </div>
      ${cmdHtml}
    </section>`;
}

function renderConfigParitySection(snapshot) {
  const parity = snapshot.configParity;
  if (!parity) {
    return '';
  }

  const truncatedWarningHtml = parity.truncated
    ? '<p class="notice" style="margin-top: 12px; border-left: 3px solid var(--warn-border); color: var(--warn-text);"><strong>Partial scan (truncated):</strong> AI config parity hit the file-count or file-size cap; unchecked targets were not fully compared.</p>'
    : '';

  if (parity.issues.length === 0) {
    const statusPill = parity.truncated
      ? renderStatusPill('Partial (truncated)', 'warn')
      : renderStatusPill('Configs aligned', 'clean');
    return `
      <section class="section">
        <div class="section-head">
          <h2>AI Config Parity</h2>
          ${statusPill}
        </div>
        <p class="empty-note">No AI rule or context drift detected across scanned targets (.claude / .cursor / .codex / CLAUDE.md / AGENTS.md) relative to ${escapeHtml(parity.baselineLabel || 'main')}. Only SHA-256 digests are compared; file contents are never stored.</p>
        ${truncatedWarningHtml}
      </section>`;
  }

  const rows = parity.issues.map((issue) => {
    const badge = issue.status === 'missing_dir'
      ? renderStatusPill('Missing dir', 'danger')
      : issue.status === 'missing_file'
        ? renderStatusPill('Missing file', 'danger')
        : issue.status === 'extra_file'
          ? renderStatusPill('Extra file', 'neutral')
          : renderStatusPill('Content drift', 'warn');

    let detail = '';
    if (issue.status === 'missing_dir') {
      const count = (issue.missingFiles || []).length;
      detail = count > 0
        ? `<span class="muted">Missing ${escapeHtml(String(count))} file${count === 1 ? '' : 's'}:</span> ${(issue.missingFiles || []).slice(0, 6).map((f) => `<code class="chip chip-danger">${escapeHtml(f)}</code>`).join(' ')}`
        : '<span class="muted">Directory missing in peer worktree</span>';
    } else if (issue.status === 'content_drift') {
      detail = `<span class="muted">SHA-256 mismatch:</span> <code class="chip">${escapeHtml((issue.baselineHash || '').slice(0, 10))}</code> <span class="muted">vs</span> <code class="chip">${escapeHtml((issue.targetHash || '').slice(0, 10))}</code>`;
    } else if (issue.status === 'missing_file') {
      detail = `<span class="muted">Present in ${escapeHtml(parity.baselineLabel || 'main')}</span> <code class="chip">${escapeHtml((issue.baselineHash || '').slice(0, 10))}</code>`;
    } else {
      detail = `<span class="muted">Only in ${escapeHtml(issue.worktreeLabel)}</span> <code class="chip">${escapeHtml((issue.targetHash || '').slice(0, 10))}</code>`;
    }

    return `
      <tr>
        <td class="mono strong">${escapeHtml(issue.worktreeLabel)}</td>
        <td class="mono">${escapeHtml(issue.path)}</td>
        <td>${badge}</td>
        <td>${detail}</td>
      </tr>`;
  }).join('');

  return `
    <section class="section">
      <div class="section-head">
        <h2>AI Config Parity</h2>
        <span class="meta-note">SHA-256 digests only · baseline ${escapeHtml(parity.baselineLabel || 'main')} · zero file content stored${parity.truncated ? ' · partial (truncated)' : ''}</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Worktree</th>
              <th>Config Path</th>
              <th>Status</th>
              <th>Digest / Files</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      ${truncatedWarningHtml}
    </section>`;
}

function renderPortRadarSection(snapshot) {
  const radar = snapshot.portRadar;
  if (!radar) {
    return '';
  }

  const conflicts = radar.conflicts || [];
  const declarations = radar.declarations || [];
  const probeStatus = radar.probe?.status || 'skipped';
  const probeNote = probeStatus === 'ok'
    ? `read-only probe via ${radar.probe.tool || 'os'}`
    : probeStatus === 'unavailable'
      ? `listener probe unavailable (${radar.probe.reason || 'restricted'})`
      : probeStatus === 'disabled'
        ? 'listener probe disabled'
        : 'static scan';

  if (conflicts.length === 0 && declarations.length === 0) {
    return `
      <section class="section">
        <div class="section-head">
          <h2>Dev-Server Port Radar</h2>
          ${renderStatusPill('No ports declared', 'clean')}
        </div>
        <p class="empty-note">No static dev-server ports declared across active worktrees.</p>
      </section>`;
  }

  let bodyHtml = '';
  if (conflicts.length > 0) {
    const rows = conflicts.map((c) => {
      const wtList = c.worktrees
        .map((w) => `<div><span class="mono strong">${escapeHtml(w.worktreeLabel)}</span> <span class="muted">${escapeHtml(w.sources.join(', '))}</span></div>`)
        .join('');
      const listenerBadge = c.inUse
        ? renderStatusPill(
          `IN USE (${c.listeners.map((l) => `${l.process || 'pid'}:${l.pid ?? '?'}`).join(', ')})`,
          'danger',
        )
        : renderStatusPill('Declared conflict', 'warn');
      return `
        <tr>
          <td class="mono strong">:${escapeHtml(String(c.port))}</td>
          <td>${listenerBadge}</td>
          <td>${wtList}</td>
        </tr>`;
    }).join('');

    bodyHtml = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Port</th>
              <th>Status</th>
              <th>Conflicting Worktrees &amp; Sources</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  } else {
    const listenerByPort = new Map();
    for (const l of radar.activeListeners || []) {
      if (!listenerByPort.has(l.port)) listenerByPort.set(l.port, []);
      listenerByPort.get(l.port).push(l);
    }
    const rows = declarations.map((d) => {
      const listeners = listenerByPort.get(d.port) || [];
      const badge = listeners.length > 0
        ? renderStatusPill(
          `Listening (${listeners.map((l) => `${l.process || 'pid'}:${l.pid ?? '?'}`).join(', ')})`,
          'neutral',
        )
        : renderStatusPill('Idle', 'clean');
      return `
        <tr>
          <td class="mono strong">:${escapeHtml(String(d.port))}</td>
          <td class="mono">${escapeHtml(d.worktreeLabel)}</td>
          <td class="mono muted">${escapeHtml(`${d.source} (${d.sourceDetail})`)}</td>
          <td>${badge}</td>
        </tr>`;
    }).join('');
    bodyHtml = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Port</th>
              <th>Worktree</th>
              <th>Source</th>
              <th>Listener</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }

  return `
    <section class="section">
      <div class="section-head">
        <h2>Dev-Server Port Radar</h2>
        <span class="meta-note">${escapeHtml(String(conflicts.length))} conflict${conflicts.length === 1 ? '' : 's'} · ${escapeHtml(String(radar.stats?.inUsePortCount || 0))} in use · ${escapeHtml(probeNote)}</span>
      </div>
      ${bodyHtml}
    </section>`;
}

export function renderHtmlReport(snapshot, options = {}) {
  const theme = options.theme === 'dark' ? 'dark' : 'light';
  const title = options.title || 'WorktreeRadar Report';
  const s = snapshot.summary;

  const palette = theme === 'dark'
    ? {
      bg: '#0E1116',
      surface: '#151A22',
      surfaceAlt: '#1B222C',
      border: '#273140',
      text: '#EEF2F7',
      muted: '#94A3B8',
      accent: '#E11D48',
      dangerBg: 'rgba(220, 38, 38, 0.16)',
      dangerText: '#FCA5A5',
      dangerBorder: '#DC2626',
      warnBg: 'rgba(217, 119, 6, 0.16)',
      warnText: '#FCD34D',
      warnBorder: '#D97706',
      cleanBg: 'rgba(5, 150, 105, 0.16)',
      cleanText: '#6EE7B7',
      neutralBg: 'rgba(148, 163, 184, 0.14)',
      neutralText: '#CBD5E1',
      codeBg: '#0B0E13',
    }
    : {
      bg: '#F8FAFC',
      surface: '#FFFFFF',
      surfaceAlt: '#F1F5F9',
      border: '#E2E8F0',
      text: '#0F172A',
      muted: '#64748B',
      accent: '#DC2626',
      dangerBg: '#FEF2F2',
      dangerText: '#B91C1C',
      dangerBorder: '#DC2626',
      warnBg: '#FFFBEB',
      warnText: '#B45309',
      warnBorder: '#D97706',
      cleanBg: '#ECFDF5',
      cleanText: '#047857',
      neutralBg: '#F1F5F9',
      neutralText: '#475569',
      codeBg: '#F8FAFC',
    };

  const healthIssues = s.worktreeHealthIssueCount || 0;
  const configDrift = s.configDriftCount || 0;
  const portConflicts = s.portConflictCount || 0;
  const hasWarn = s.fileCollisionCount > 0 || s.envIssueCount > 0 || configDrift > 0 || portConflicts > 0 || healthIssues > 0;
  const headlineTone = s.hasBlockingRisk ? 'danger' : hasWarn ? 'warn' : 'clean';
  const headlineStatus = s.hasBlockingRisk
    ? `${s.lineOverlapCount} line overlap${s.lineOverlapCount === 1 ? '' : 's'} · ${s.predictedConflictPairCount} merge conflict pair${s.predictedConflictPairCount === 1 ? '' : 's'}`
    : hasWarn
      ? [
        s.fileCollisionCount > 0 ? `${s.fileCollisionCount} same-file` : null,
        s.envIssueCount > 0 ? `${s.envIssueCount} env drift` : null,
        configDrift > 0 ? `${configDrift} AI config drift` : null,
        portConflicts > 0 ? `${portConflicts} port conflict${portConflicts === 1 ? '' : 's'}` : null,
        healthIssues > 0 ? `${healthIssues} stale/orphan WT` : null,
      ].filter(Boolean).join(' · ')
      : 'All worktrees clear';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: ${theme};
      --bg: ${palette.bg};
      --surface: ${palette.surface};
      --surface-alt: ${palette.surfaceAlt};
      --border: ${palette.border};
      --text: ${palette.text};
      --muted: ${palette.muted};
      --danger-bg: ${palette.dangerBg};
      --danger-text: ${palette.dangerText};
      --danger-border: ${palette.dangerBorder};
      --warn-bg: ${palette.warnBg};
      --warn-text: ${palette.warnText};
      --warn-border: ${palette.warnBorder};
      --clean-bg: ${palette.cleanBg};
      --clean-text: ${palette.cleanText};
      --neutral-bg: ${palette.neutralBg};
      --neutral-text: ${palette.neutralText};
      --code-bg: ${palette.codeBg};
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 48px 28px 64px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Helvetica, Arial, sans-serif;
      font-size: 14px;
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
    }
    .container {
      max-width: 1080px;
      margin: 0 auto;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 24px;
      padding-bottom: 28px;
      border-bottom: 1px solid var(--border);
    }
    .eyebrow {
      font-size: 11px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
      font-weight: 600;
      margin-bottom: 6px;
    }
    h1 {
      margin: 0 0 6px;
      font-size: 26px;
      font-weight: 650;
      letter-spacing: -0.02em;
    }
    .repo-path {
      color: var(--muted);
      font-size: 13px;
    }
    .metrics {
      display: flex;
      flex-wrap: wrap;
      gap: 32px;
      padding: 24px 0 12px;
    }
    .metric {
      min-width: 110px;
    }
    .metric-val {
      font-size: 28px;
      font-weight: 650;
      letter-spacing: -0.02em;
      line-height: 1.15;
    }
    .metric-val.danger { color: var(--danger-text); }
    .metric-val.warn { color: var(--warn-text); }
    .metric-val.clean { color: var(--clean-text); }
    .metric-label {
      font-size: 12px;
      color: var(--muted);
      margin-top: 4px;
    }
    .section {
      margin-top: 40px;
    }
    .section-head {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 16px;
      margin-bottom: 14px;
    }
    h2 {
      margin: 0;
      font-size: 16px;
      font-weight: 650;
      letter-spacing: -0.01em;
    }
    h3 {
      margin: 0 0 10px;
      font-size: 13px;
      font-weight: 600;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .meta-note {
      font-size: 12px;
      color: var(--muted);
    }
    .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12.5px;
    }
    .strong { font-weight: 600; }
    .muted { color: var(--muted); }
    .pill {
      display: inline-block;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.03em;
      white-space: nowrap;
    }
    .pill-danger { background: var(--danger-bg); color: var(--danger-text); }
    .pill-warn { background: var(--warn-bg); color: var(--warn-text); }
    .pill-clean { background: var(--clean-bg); color: var(--clean-text); }
    .pill-neutral { background: var(--neutral-bg); color: var(--neutral-text); }
    .table-wrap {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow-x: auto;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th, td {
      text-align: left;
      padding: 11px 14px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    tr:last-child td { border-bottom: none; }
    th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      font-weight: 600;
      background: var(--surface-alt);
    }
    .collision-list {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .collision-item {
      background: var(--surface);
      border: 1px solid var(--border);
      border-left-width: 3px;
      border-radius: 10px;
      padding: 16px 18px;
    }
    .collision-item.tone-danger { border-left-color: var(--danger-border); }
    .collision-item.tone-warn { border-left-color: var(--warn-border); }
    .collision-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 10px;
    }
    .file-path {
      font-size: 13.5px;
      font-weight: 600;
    }
    .pair-row { margin-top: 8px; }
    .pair-summary { font-size: 13px; margin-bottom: 8px; }
    .overlap-detail {
      margin-top: 8px;
      font-size: 12.5px;
    }
    .preview-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 12px;
      margin-top: 10px;
    }
    .preview-box {
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
    }
    .preview-title {
      padding: 6px 10px;
      font-size: 11px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: var(--muted);
      border-bottom: 1px solid var(--border);
      background: var(--surface-alt);
    }
    pre {
      margin: 0;
      padding: 10px 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
      line-height: 1.45;
      overflow-x: auto;
      white-space: pre;
    }
    .chip {
      display: inline-block;
      padding: 1px 7px;
      margin: 2px 4px 2px 0;
      border-radius: 5px;
      background: var(--surface-alt);
      border: 1px solid var(--border);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
    }
    .chip-danger {
      background: var(--danger-bg);
      color: var(--danger-text);
      border-color: transparent;
    }
    .order-block {
      margin-top: 20px;
      padding: 16px 18px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    .order-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .order-list li {
      display: flex;
      align-items: baseline;
      gap: 10px;
      flex-wrap: wrap;
    }
    .order-rank {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      border-radius: 999px;
      background: var(--surface-alt);
      border: 1px solid var(--border);
      font-size: 11px;
      font-weight: 600;
    }
    .empty-note, .notice {
      margin: 0;
      padding: 14px 16px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      color: var(--muted);
    }
    footer {
      margin-top: 48px;
      padding-top: 18px;
      border-top: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      font-size: 12px;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <div class="eyebrow">WorktreeRadar v${escapeHtml(snapshot.meta.version)} · Local Read-Only Scan</div>
        <h1>${escapeHtml(title)}</h1>
        <div class="repo-path mono">${escapeHtml(snapshot.meta.cwd)}</div>
      </div>
      <div>${renderStatusPill(headlineStatus, headlineTone)}</div>
    </header>

    <section class="metrics" aria-label="Summary">
      <div class="metric">
        <div class="metric-val">${escapeHtml(String(s.activeWorktreeCount))}</div>
        <div class="metric-label">Active worktrees</div>
      </div>
      <div class="metric">
        <div class="metric-val ${s.lineOverlapCount > 0 ? 'danger' : 'clean'}">${escapeHtml(String(s.lineOverlapCount))}</div>
        <div class="metric-label">Line overlaps</div>
      </div>
      <div class="metric">
        <div class="metric-val ${s.fileCollisionCount > 0 ? 'warn' : ''}">${escapeHtml(String(s.fileCollisionCount))}</div>
        <div class="metric-label">Same-file touches</div>
      </div>
      <div class="metric">
        <div class="metric-val ${s.predictedConflictPairCount > 0 ? 'danger' : 'clean'}">${escapeHtml(String(s.predictedConflictPairCount))}</div>
        <div class="metric-label">Merge conflict pairs</div>
      </div>
      <div class="metric">
        <div class="metric-val ${s.envIssueCount > 0 ? 'warn' : 'clean'}">${escapeHtml(String(s.envIssueCount))}</div>
        <div class="metric-label">.env parity issues</div>
      </div>
      <div class="metric">
        <div class="metric-val ${configDrift > 0 ? 'warn' : 'clean'}">${escapeHtml(String(configDrift))}</div>
        <div class="metric-label">AI config drifts</div>
      </div>
      <div class="metric">
        <div class="metric-val ${portConflicts > 0 ? 'warn' : 'clean'}">${escapeHtml(String(portConflicts))}</div>
        <div class="metric-label">Port conflicts</div>
      </div>
      <div class="metric">
        <div class="metric-val ${healthIssues > 0 ? 'warn' : 'clean'}">${escapeHtml(String(healthIssues))}</div>
        <div class="metric-label">Stale / orphan WTs</div>
      </div>
    </section>

    ${renderCollisionsSection(snapshot)}
    ${renderMergeSection(snapshot)}
    ${renderEnvParitySection(snapshot)}
    ${renderConfigParitySection(snapshot)}
    ${renderPortRadarSection(snapshot)}
    ${renderWorktreeHealthSection(snapshot)}
    ${renderWorktreeTable(snapshot)}

    <footer>
      <span>Generated locally in ${escapeHtml(String(snapshot.meta.durationMs))}ms · Zero writes to .git/ · Zero secret values stored</span>
      <span class="mono">${escapeHtml(snapshot.meta.scannedAt)}</span>
    </footer>
  </div>
</body>
</html>
`;
}
