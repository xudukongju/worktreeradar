#!/usr/bin/env node
/**
 * Renders crisp visual assets from real WorktreeRadar demo scan data via headless Chrome:
 * - vscode-extension/media/icon.png (128x128 from media/icon.svg)
 * - docs/preview-light.png (2880x1800, 1440x900 @ 2x)
 * - docs/preview-dark.png  (2880x1800, 1440x900 @ 2x)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDemoScan } from '../src/cli/demo.mjs';
import { escapeHtml } from '../src/core/report.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('Could not find Chrome/Chromium executable to render PNG assets.');
}

function renderHtmlToPng(chromePath, htmlPath, outPngPath, width, height, deviceScaleFactor = 1, userDataDir = null) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    '--disable-extensions',
    '--disable-background-networking',
    '--hide-scrollbars',
    '--default-background-color=00000000',
    `--force-device-scale-factor=${deviceScaleFactor}`,
    `--window-size=${width},${height}`,
    `--screenshot=${outPngPath}`,
  ];
  if (userDataDir) {
    args.push(`--user-data-dir=${userDataDir}`);
  }
  args.push(`file://${htmlPath}`);
  execFileSync(chromePath, args, { stdio: 'pipe', timeout: 30_000 });
}

function renderIconPng(chromePath, tmpDir) {
  const outPng = join(ROOT, 'vscode-extension', 'media', 'icon.png');
  if (existsSync(outPng) && !process.argv.includes('--render-icon')) {
    return outPng;
  }
  const svgPath = join(ROOT, 'vscode-extension', 'media', 'icon.svg');
  const svg = readFileSync(svgPath, 'utf8');
  // Render at 512px when on macOS so Chrome --headless=new never clips small window heights,
  // then downsample crisply to 128x128 with sips.
  const useOversample = process.platform === 'darwin';
  const renderDim = useOversample ? 512 : 128;
  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><style>
  html, body { margin: 0; padding: 0; width: ${renderDim}px; height: ${renderDim}px; background: transparent; overflow: hidden; }
  svg { display: block; width: ${renderDim}px; height: ${renderDim}px; }
</style></head>
<body>${svg}</body>
</html>`;
  const htmlPath = join(tmpDir, 'icon.html');
  const rawOut = useOversample ? join(tmpDir, 'icon-512.png') : outPng;
  writeFileSync(htmlPath, html, 'utf8');
  renderHtmlToPng(chromePath, htmlPath, rawOut, renderDim, renderDim, 1, join(tmpDir, 'chrome-profile-icon'));
  if (useOversample) {
    execFileSync('sips', ['-z', '128', '128', rawOut, '--out', outPng], { stdio: 'pipe', timeout: 15_000 });
  }
  return outPng;
}

function renderCodeLines(sourceText, hunks, mode) {
  const lines = sourceText.trimEnd().split('\n');
  const isLineHit = (lineNo) => hunks.some((h) => lineNo >= h.startLine && lineNo <= h.endLine);
  return lines.map((line, idx) => {
    const lineNo = idx + 1;
    const isHit = isLineHit(lineNo);
    const rowClass = isHit
      ? mode === 'peer' ? 'code-line peer-hit' : 'code-line local-hit'
      : 'code-line';
    const gutterMark = isHit ? `<span class="gutter-bar ${mode === 'peer' ? 'bar-peer' : 'bar-danger'}"></span>` : '<span class="gutter-bar"></span>';
    return `<div class="${rowClass}"><span class="ln">${lineNo}</span>${gutterMark}<span class="code-text">${escapeHtml(line)}</span></div>`;
  }).join('');
}

function buildIdePreviewHtml(demoData, theme) {
  const { snapshot, sources } = demoData;
  const isDark = theme === 'dark';

  const sessionCol = snapshot.collisions.find((c) => c.filePath === 'src/session.ts');
  const mwCol = snapshot.collisions.find((c) => c.filePath === 'src/middleware.ts');
  const pair0 = sessionCol?.pairs?.[0];
  const ov0 = pair0?.overlapPairs?.[0];
  const localStart = ov0?.rangeA?.startLine || 15;
  const localEnd = ov0?.rangeA?.endLine || 23;
  const peerStart = ov0?.rangeB?.startLine || 15;
  const peerEnd = ov0?.rangeB?.endLine || 23;

  const t = isDark
    ? {
      outerBg: '#090C10',
      frameBg: '#0F131A',
      sidebarBg: '#131822',
      activityBg: '#0C1017',
      editorBg: '#0F131A',
      paneHeaderBg: '#141A24',
      border: '#232C3B',
      text: '#E6EDF5',
      textDim: '#8B98AB',
      textMuted: '#647286',
      danger: '#EF4444',
      dangerBg: 'rgba(239, 68, 68, 0.12)',
      dangerPillBg: 'rgba(239, 68, 68, 0.18)',
      dangerPillText: '#FCA5A5',
      peerBg: 'rgba(56, 189, 248, 0.10)',
      peerBar: '#38BDF8',
      warn: '#F59E0B',
      warnPillBg: 'rgba(245, 158, 11, 0.16)',
      warnPillText: '#FCD34D',
      clean: '#10B981',
      cleanPillBg: 'rgba(16, 185, 129, 0.16)',
      cleanPillText: '#6EE7B7',
      lensBg: 'rgba(239, 68, 68, 0.09)',
      lensText: '#FCA5A5',
      statusBg: '#161D29',
      statusAlertBg: '#B91C1C',
      statusAlertText: '#FEF2F2',
      shadow: '0 24px 64px rgba(0, 0, 0, 0.55)',
    }
    : {
      outerBg: '#EEF2F6',
      frameBg: '#FFFFFF',
      sidebarBg: '#F8FAFC',
      activityBg: '#F1F5F9',
      editorBg: '#FFFFFF',
      paneHeaderBg: '#F8FAFC',
      border: '#E2E8F0',
      text: '#0F172A',
      textDim: '#475569',
      textMuted: '#94A3B8',
      danger: '#DC2626',
      dangerBg: 'rgba(220, 38, 38, 0.075)',
      dangerPillBg: '#FEF2F2',
      dangerPillText: '#B91C1C',
      peerBg: 'rgba(2, 132, 199, 0.07)',
      peerBar: '#0284C7',
      warn: '#D97706',
      warnPillBg: '#FFFBEB',
      warnPillText: '#B45309',
      clean: '#059669',
      cleanPillBg: '#ECFDF5',
      cleanPillText: '#047857',
      lensBg: '#FEF2F2',
      lensText: '#B91C1C',
      statusBg: '#F1F5F9',
      statusAlertBg: '#DC2626',
      statusAlertText: '#FFFFFF',
      shadow: '0 24px 60px rgba(15, 23, 42, 0.12)',
    };

  const matrixHtml = snapshot.mergeMatrix.pairs.map((p) => {
    const isConflict = p.status === 'conflict';
    const badge = isConflict
      ? `<span class="badge badge-danger">${p.conflicts.length} conflict</span>`
      : `<span class="badge badge-clean">clean</span>`;
    const sub = isConflict
      ? `<div class="tree-sub mono">${escapeHtml(p.conflicts.join(', '))}</div>`
      : '';
    return `
      <div class="tree-row">
        <div class="tree-line">
          <span class="dot ${isConflict ? 'dot-danger' : 'dot-clean'}"></span>
          <span class="mono tree-label">${escapeHtml(p.worktreeALabel)} × ${escapeHtml(p.worktreeBLabel)}</span>
          ${badge}
        </div>
        ${sub}
      </div>`;
  }).join('');

  const orderInline = snapshot.mergeOrder
    .map((o) => `${o.rank}. ${o.label}`)
    .join(' → ');

  const envHtml = snapshot.envParity.issues.slice(0, 2).map((iss) => `
    <div class="tree-row">
      <div class="tree-line">
        <span class="dot ${iss.status === 'missing_file' ? 'dot-danger' : 'dot-warn'}"></span>
        <span class="mono tree-label">${escapeHtml(iss.worktreeLabel)} · ${escapeHtml(iss.file)}</span>
      </div>
      <div class="tree-sub mono">${iss.status === 'missing_file'
        ? `missing file (${iss.missingKeys.length} keys)`
        : `missing: ${escapeHtml(iss.missingKeys.join(', '))}`}</div>
    </div>`).join('');

  const configIssues = snapshot.configParity?.issues || [];
  const configSummaryHtml = configIssues.length > 0
    ? `<div class="tree-row">
        <div class="tree-line">
          <span class="dot dot-warn"></span>
          <span class="mono tree-label">.claude/rules (AI config)</span>
          <span class="badge badge-warn">${configIssues.length} drift</span>
        </div>
        <div class="tree-sub mono">wt-auth: drift · wt-billing: missing dir</div>
      </div>`
    : '';

  const orphanDirs = snapshot.worktreeHealth?.orphanDirs || [];
  const orphanHtml = orphanDirs.slice(0, 1).map((dir) => `
    <div class="tree-row">
      <div class="tree-line">
        <span class="dot dot-danger"></span>
        <span class="mono tree-label">${escapeHtml(dir.relPath)}</span>
        <span class="badge badge-danger">orphan</span>
      </div>
      <div class="tree-sub mono">broken .git pointer · read-only notice</div>
    </div>`).join('');

  const portConflicts = snapshot.portRadar?.conflicts || [];
  const portsHtml = portConflicts.slice(0, 2).map((c) => {
    const live = c.inUse && c.listeners[0]
      ? `${c.listeners[0].process || 'pid'}:${c.listeners[0].pid ?? '?'}`
      : `${c.worktreeCount} WTs`;
    const firstSource = (c.worktrees[0]?.sources?.[0] || '').split(' ')[0] || 'config';
    return `
      <div class="tree-row">
        <div class="tree-line">
          <span class="dot ${c.inUse ? 'dot-danger' : 'dot-warn'}"></span>
          <span class="mono tree-label">:${escapeHtml(String(c.port))} · ${escapeHtml(firstSource)}</span>
          <span class="badge ${c.inUse ? 'badge-danger' : 'badge-warn'}">${escapeHtml(c.inUse ? live : 'conflict')}</span>
        </div>
        <div class="tree-sub mono">${escapeHtml(c.worktrees.map((w) => w.worktreeLabel).join(', '))}</div>
      </div>`;
  }).join('');

  const authSide = sessionCol?.sides?.find((s) => s.worktreeLabel === 'wt-auth');
  const billingSide = sessionCol?.sides?.find((s) => s.worktreeLabel === 'wt-billing');
  const authHunks = authSide?.hunks || [{ startLine: localStart, endLine: localEnd }];
  const billingHunks = billingSide?.hunks || [{ startLine: peerStart, endLine: peerEnd }];
  const localLines = renderCodeLines(sources.sessionAuth, authHunks, 'local');
  const peerLines = renderCodeLines(sources.sessionBilling, billingHunks, 'peer');

  const iconSvg = readFileSync(join(ROOT, 'vscode-extension', 'media', 'activity-icon.svg'), 'utf8');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 1440px;
    height: 900px;
    background: ${t.outerBg};
    color: ${t.text};
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Inter, sans-serif;
    -webkit-font-smoothing: antialiased;
    overflow: hidden;
  }
  .stage {
    width: 1440px;
    height: 900px;
    padding: 36px 44px 36px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .headline-bar {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    padding: 0 4px;
  }
  .brand-title {
    font-size: 20px;
    font-weight: 650;
    letter-spacing: -0.02em;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .brand-tag {
    font-size: 12px;
    font-weight: 500;
    color: ${t.textDim};
  }
  .pill-row {
    display: flex;
    gap: 10px;
    align-items: center;
  }
  .top-pill {
    font-size: 11.5px;
    font-weight: 600;
    padding: 4px 10px;
    border-radius: 999px;
    background: ${t.frameBg};
    border: 1px solid ${t.border};
    color: ${t.textDim};
  }
  .ide-window {
    flex: 1;
    background: ${t.frameBg};
    border: 1px solid ${t.border};
    border-radius: 14px;
    box-shadow: ${t.shadow};
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .titlebar {
    height: 36px;
    background: ${t.paneHeaderBg};
    border-bottom: 1px solid ${t.border};
    display: flex;
    align-items: center;
    padding: 0 14px;
    justify-content: space-between;
  }
  .traffic {
    display: flex;
    gap: 7px;
  }
  .traffic span {
    width: 11px;
    height: 11px;
    border-radius: 50%;
    background: ${t.border};
  }
  .title-text {
    font-size: 12px;
    color: ${t.textDim};
    font-weight: 500;
  }
  .workspace {
    flex: 1;
    display: flex;
    min-height: 0;
  }
  .activitybar {
    width: 46px;
    background: ${t.activityBg};
    border-right: 1px solid ${t.border};
    display: flex;
    flex-direction: column;
    align-items: center;
    padding-top: 14px;
    gap: 18px;
  }
  .act-icon {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: ${t.danger};
    background: ${t.dangerPillBg};
  }
  .act-icon svg { width: 20px; height: 20px; }
  .sidebar {
    width: 356px;
    background: ${t.sidebarBg};
    border-right: 1px solid ${t.border};
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .sb-header {
    padding: 10px 15px 9px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: ${t.textDim};
    border-bottom: 1px solid ${t.border};
  }
  .sb-section {
    padding: 10px 15px;
    border-bottom: 1px solid ${t.border};
  }
  .sb-section:last-child { border-bottom: none; }
  .sb-title {
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: ${t.textMuted};
    margin-bottom: 7px;
    display: flex;
    justify-content: space-between;
  }
  .tree-row { margin-bottom: 6px; }
  .tree-row:last-child { margin-bottom: 0; }
  .tree-line {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 11.5px;
  }
  .tree-label {
    flex: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tree-sub {
    margin-top: 2px;
    margin-left: 14px;
    font-size: 10px;
    line-height: 1.38;
    color: ${t.textDim};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .dot-danger { background: ${t.danger}; }
  .dot-warn { background: ${t.warn}; }
  .dot-clean { background: ${t.clean}; }
  .badge {
    font-size: 10px;
    font-weight: 650;
    padding: 1px 6px;
    border-radius: 999px;
    white-space: nowrap;
  }
  .badge-danger { background: ${t.dangerPillBg}; color: ${t.dangerPillText}; }
  .badge-warn { background: ${t.warnPillBg}; color: ${t.warnPillText}; }
  .badge-clean { background: ${t.cleanPillBg}; color: ${t.cleanPillText}; }
  .order-wrap {
    margin-top: 7px;
    padding-top: 6px;
    border-top: 1px dashed ${t.border};
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 10.5px;
    color: ${t.textDim};
  }
  .order-item {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 11.5px;
  }
  .order-num {
    width: 17px;
    height: 17px;
    border-radius: 50%;
    background: ${t.frameBg};
    border: 1px solid ${t.border};
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 650;
    color: ${t.textDim};
  }
  .order-meta {
    font-size: 11px;
    color: ${t.textMuted};
    margin-left: auto;
  }
  .editor-area {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    background: ${t.editorBg};
  }
  .tabs {
    height: 36px;
    background: ${t.paneHeaderBg};
    border-bottom: 1px solid ${t.border};
    display: flex;
    align-items: stretch;
  }
  .tab {
    padding: 0 16px;
    font-size: 12px;
    display: flex;
    align-items: center;
    gap: 8px;
    border-right: 1px solid ${t.border};
    color: ${t.textDim};
  }
  .tab.active {
    background: ${t.editorBg};
    color: ${t.text};
    font-weight: 600;
    border-top: 2px solid ${t.danger};
  }
  .codelens-bar {
    padding: 8px 18px;
    background: ${t.lensBg};
    border-bottom: 1px solid ${t.border};
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 12px;
    color: ${t.lensText};
  }
  .codelens-action {
    font-weight: 650;
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .split-diff {
    flex: 1;
    display: grid;
    grid-template-columns: 1fr 1fr;
    min-height: 0;
  }
  .pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow: hidden;
  }
  .pane:first-child {
    border-right: 1px solid ${t.border};
  }
  .pane-head {
    padding: 8px 16px;
    background: ${t.paneHeaderBg};
    border-bottom: 1px solid ${t.border};
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 11.5px;
  }
  .code-body {
    flex: 1;
    padding: 10px 0;
    font-family: "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
    font-size: 10.6px;
    line-height: 20px;
    overflow: hidden;
  }
  .code-line {
    display: flex;
    align-items: center;
    padding: 0 14px 0 0;
    white-space: pre;
  }
  .code-line.local-hit { background: ${t.dangerBg}; }
  .code-line.peer-hit { background: ${t.peerBg}; }
  .ln {
    width: 40px;
    text-align: right;
    padding-right: 10px;
    color: ${t.textMuted};
    font-size: 11px;
    user-select: none;
    flex-shrink: 0;
  }
  .gutter-bar {
    width: 3px;
    height: 20px;
    margin-right: 10px;
    flex-shrink: 0;
  }
  .bar-danger { background: ${t.danger}; }
  .bar-peer { background: ${t.peerBar}; }
  .code-text {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .statusbar {
    height: 28px;
    background: ${t.statusBg};
    border-top: 1px solid ${t.border};
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11.5px;
    color: ${t.textDim};
  }
  .sb-left {
    display: flex;
    align-items: center;
    height: 100%;
  }
  .sb-alert {
    height: 100%;
    padding: 0 14px;
    background: ${t.statusAlertBg};
    color: ${t.statusAlertText};
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .sb-meta {
    padding: 0 14px;
    display: flex;
    gap: 16px;
  }
  .mono {
    font-family: "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
  }
</style>
</head>
<body>
  <div class="stage">
    <div class="headline-bar">
      <div class="brand-title">
        <span>WorktreeRadar</span>
        <span class="brand-tag">v${escapeHtml(snapshot.meta.version)} · Cross-Worktree Collision, Merge-Tree, AI Config &amp; Port Radar</span>
      </div>
      <div class="pill-row">
        <span class="top-pill">Git ${escapeHtml(`${snapshot.meta.gitVersion.major}.${snapshot.meta.gitVersion.minor}.${snapshot.meta.gitVersion.patch}`)}</span>
        <span class="top-pill">Zero Writes to .git/</span>
        <span class="top-pill">Zero Secret Values</span>
      </div>
    </div>

    <div class="ide-window">
      <div class="titlebar">
        <div class="traffic"><span></span><span></span><span></span></div>
        <div class="title-text mono">src/session.ts — Peek Cross-Worktree Diff (wt-auth ↔ wt-billing)</div>
        <div style="width:48px"></div>
      </div>

      <div class="workspace">
        <div class="activitybar">
          <div class="act-icon">${iconSvg}</div>
        </div>

        <aside class="sidebar">
          <div class="sb-header">WorktreeRadar</div>

          <div class="sb-section">
            <div class="sb-title">
              <span>Active Collisions</span>
              <span>${snapshot.summary.totalCollisionCount}</span>
            </div>
            <div class="tree-row">
              <div class="tree-line">
                <span class="dot dot-danger"></span>
                <span class="mono tree-label">src/session.ts</span>
                <span class="badge badge-danger">OVERLAP</span>
              </div>
              <div class="tree-sub mono">wt-auth L${localStart}–L${localEnd} ↔ wt-billing L${peerStart}–L${peerEnd}</div>
            </div>
            ${mwCol ? `<div class="tree-row">
              <div class="tree-line">
                <span class="dot dot-warn"></span>
                <span class="mono tree-label">src/middleware.ts</span>
                <span class="badge badge-warn">SAME FILE</span>
              </div>
              <div class="tree-sub mono">wt-auth (committed) &amp; wt-billing (uncommitted)</div>
            </div>` : ''}
          </div>

          <div class="sb-section">
            <div class="sb-title">
              <span>Merge-Tree Matrix</span>
              <span>${snapshot.summary.predictedConflictPairCount} conflict</span>
            </div>
            ${matrixHtml}
            <div class="order-wrap">
              <span style="text-transform:uppercase;letter-spacing:0.04em;font-weight:700;font-size:10px;color:${t.textMuted}">Merge Order</span>
              <span class="mono">${escapeHtml(orderInline)}</span>
            </div>
          </div>

          <div class="sb-section">
            <div class="sb-title">
              <span>Env &amp; AI Config Parity</span>
              <span>keys &amp; sha256</span>
            </div>
            ${envHtml}
            ${configSummaryHtml}
          </div>

          <div class="sb-section">
            <div class="sb-title">
              <span>Worktree Health &amp; Ports</span>
              <span>${snapshot.summary.worktreeHealthIssueCount} orphan · ${snapshot.summary.portConflictCount} ports</span>
            </div>
            ${orphanHtml}
            ${portsHtml}
          </div>
        </aside>

        <main class="editor-area">
          <div class="tabs">
            <div class="tab active mono">
              <span class="dot dot-danger"></span>
              src/session.ts (wt-auth ↔ wt-billing)
            </div>
            <div class="tab mono">
              <span class="dot dot-warn"></span>
              src/middleware.ts
            </div>
          </div>

          <div class="codelens-bar mono">
            <span>Overlap with wt-billing (feat/billing-v2 · uncommitted · L${peerStart}–L${peerEnd})</span>
            <span class="codelens-action">Peek Diff · Merge conflict predicted</span>
          </div>

          <div class="split-diff">
            <div class="pane">
              <div class="pane-head">
                <span class="mono"><strong>wt-auth</strong> · feat/auth-rotation</span>
                <span class="badge badge-danger">uncommitted · L${localStart}–L${localEnd}</span>
              </div>
              <div class="code-body">${localLines}</div>
            </div>

            <div class="pane">
              <div class="pane-head">
                <span class="mono"><strong>wt-billing</strong> · feat/billing-v2</span>
                <span class="badge badge-danger">uncommitted · L${peerStart}–L${peerEnd}</span>
              </div>
              <div class="code-body">${peerLines}</div>
            </div>
          </div>
        </main>
      </div>

      <footer class="statusbar">
        <div class="sb-left">
          <div class="sb-alert mono">WorktreeRadar · ${snapshot.summary.activeWorktreeCount} WTs · ${snapshot.summary.lineOverlapCount} Clash</div>
          <div class="sb-meta mono">
            <span>feat/auth-rotation</span>
            <span>${snapshot.summary.predictedConflictPairCount} merge conflict</span>
            <span>${snapshot.summary.portConflictCount} port conflicts</span>
            <span>${snapshot.summary.configDriftCount} AI config drift</span>
            <span>${snapshot.summary.worktreeHealthIssueCount} orphan WT</span>
          </div>
        </div>
        <div class="sb-meta mono">
          <span>Zero writes to .git/</span>
          <span>UTF-8</span>
        </div>
      </footer>
    </div>
  </div>
</body>
</html>`;
}

async function main() {
  const chromePath = findChromeExecutable();
  const tmpDir = mkdtempSync(join(tmpdir(), 'worktreeradar-render-'));
  mkdirSync(join(ROOT, 'docs'), { recursive: true });

  try {
    const iconPath = renderIconPng(chromePath, tmpDir);
    console.log(`Rendered ${iconPath}`);

    let capturedDemo = null;
    await runDemoScan({
      listenerProbe: async () => ({
        status: 'ok',
        tool: 'lsof',
        reason: null,
        listeners: [
          { port: 3000, pid: 4218, process: 'node' },
          { port: 8787, pid: 4390, process: 'workerd' },
        ],
      }),
      onReady(data) {
        capturedDemo = data;
      },
    });

    for (const theme of ['light', 'dark']) {
      const html = buildIdePreviewHtml(capturedDemo, theme);
      const htmlPath = join(tmpDir, `preview-${theme}.html`);
      const outPath = join(ROOT, 'docs', `preview-${theme}.png`);
      writeFileSync(htmlPath, html, 'utf8');
      renderHtmlToPng(chromePath, htmlPath, outPath, 1440, 900, 2, join(tmpDir, `chrome-profile-${theme}`));
      console.log(`Rendered ${outPath}`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
