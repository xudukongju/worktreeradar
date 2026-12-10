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

  const headlineTone = s.hasBlockingRisk ? 'danger' : (s.fileCollisionCount > 0 || s.envIssueCount > 0) ? 'warn' : 'clean';
  const headlineStatus = s.hasBlockingRisk
    ? `${s.lineOverlapCount} line overlap${s.lineOverlapCount === 1 ? '' : 's'} · ${s.predictedConflictPairCount} merge conflict pair${s.predictedConflictPairCount === 1 ? '' : 's'}`
    : s.fileCollisionCount > 0 || s.envIssueCount > 0
      ? `${s.fileCollisionCount} same-file touch · ${s.envIssueCount} env drift`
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
    </section>

    ${renderCollisionsSection(snapshot)}
    ${renderMergeSection(snapshot)}
    ${renderEnvParitySection(snapshot)}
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
