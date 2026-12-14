import { basename, dirname, join, relative } from 'node:path';
import * as vscode from 'vscode';
import { DEFAULT_CONFIG_TARGETS } from '../../src/core/config-parity.mjs';
import { DEFAULT_ENV_FILES } from '../../src/core/env-parity.mjs';
import { canonicalPath, toPosixPath } from '../../src/core/git.mjs';
import { renderHtmlReport } from '../../src/core/report.mjs';
import { createLatestWinsScanner } from '../../src/core/scanner.mjs';

const DEFAULT_MAX_WATCHED_WORKTREES = 8;

const IGNORED_WATCH_DIR_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'out',
  'target',
  '.venv',
  'venv',
  '.turbo',
  '.cache',
  'coverage',
  '__pycache__',
  '.pytest_cache',
  '.gradle',
  '.idea',
]);

function normalizePathWithCanonicalParent(filePath) {
  if (!filePath) return '';
  const direct = canonicalPath(filePath);
  if (direct !== filePath) return direct;
  const parent = canonicalPath(dirname(filePath));
  return join(parent, basename(filePath));
}

/**
 * Filter noisy build/dependency/temp file events inside watched worktrees while
 * preserving source files and `.env*` files for real-time collision & key-parity updates.
 */
export function shouldIgnoreWatchPath(uriFsPath, worktreePath = '') {
  if (!uriFsPath) return false;
  let relStr = uriFsPath;
  if (worktreePath) {
    const normWt = canonicalPath(worktreePath);
    const normUri = normalizePathWithCanonicalParent(uriFsPath);
    const rel = relative(normWt, normUri);
    if (rel && !rel.startsWith('..') && !rel.startsWith('/') && !/^[A-Za-z]:/.test(rel)) {
      relStr = rel;
    }
  }

  const posixRel = toPosixPath(relStr);
  const segments = posixRel.split('/').filter(Boolean);
  for (const seg of segments) {
    if (IGNORED_WATCH_DIR_SEGMENTS.has(seg)) return true;
  }

  const base = segments[segments.length - 1] || '';
  if (!base) return false;
  if (
    base === '.DS_Store'
    || base === 'Thumbs.db'
    || base.endsWith('.swp')
    || base.endsWith('.swo')
    || base.endsWith('.tmp')
    || base.endsWith('.bak')
    || base.endsWith('~')
    || (base.startsWith('#') && base.endsWith('#'))
  ) {
    return true;
  }
  return false;
}

function escapeMarkdownText(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/([`*_{}[\]()#+\-.!|>])/g, '\\$1');
}

function safeCodeFence(preview) {
  const sanitized = String(preview || '').replace(/```/g, '`\u200b``');
  return `\`\`\`diff\n${sanitized}\n\`\`\``;
}

function formatRange(start, end) {
  return start === end ? `L${start}` : `L${start}–L${end}`;
}

function resolveDocumentWorktreeContext(docPath, snapshot) {
  if (!snapshot || snapshot.meta.singleWorktree || !docPath) return null;
  const normDoc = canonicalPath(docPath);

  // Match the longest worktree path prefix so nested worktrees resolve accurately
  const sorted = [...snapshot.worktrees]
    .filter((wt) => wt.active)
    .sort((a, b) => b.path.length - a.path.length);

  for (const wt of sorted) {
    const rel = relative(wt.path, normDoc);
    if (rel && !rel.startsWith('..') && !rel.startsWith('/') && !/^[A-Za-z]:/.test(rel)) {
      return {
        worktree: wt,
        relPath: toPosixPath(rel),
      };
    }
  }
  return null;
}

function getPeerCollisionsForDocument(docPath, snapshot) {
  const ctx = resolveDocumentWorktreeContext(docPath, snapshot);
  if (!ctx) return null;

  const collision = snapshot.collisions.find((c) => c.filePath === ctx.relPath);
  if (!collision) return { ...ctx, collision: null, peers: [] };

  const currentSide = collision.sides.find((s) => s.worktreeId === ctx.worktree.id);
  const peers = collision.sides
    .filter((s) => s.worktreeId !== ctx.worktree.id)
    .map((peerSide) => {
      const pair = collision.pairs.find(
        (p) =>
          (p.worktreeA === ctx.worktree.id && p.worktreeB === peerSide.worktreeId)
          || (p.worktreeB === ctx.worktree.id && p.worktreeA === peerSide.worktreeId),
      );
      const isA = pair ? pair.worktreeA === ctx.worktree.id : true;
      const overlapRanges = (pair?.overlapPairs || []).map((ov) => ({
        localRange: isA ? ov.rangeA : ov.rangeB,
        peerRange: isA ? ov.rangeB : ov.rangeA,
        peerSource: isA ? ov.sourceB : ov.sourceA,
        peerPreview: isA ? ov.previewB : ov.previewA,
        distance: ov.distance,
      }));
      return {
        peerSide,
        severity: pair?.severity || collision.severity,
        overlapRanges,
      };
    });

  return {
    ...ctx,
    collision,
    currentSide,
    peers,
  };
}

class RadarTreeItem extends vscode.TreeItem {
  constructor(label, collapsibleState, { description, tooltip, iconId, iconColor, command, children } = {}) {
    super(label, collapsibleState);
    if (description) this.description = description;
    if (tooltip) this.tooltip = tooltip;
    if (iconId) {
      this.iconPath = iconColor
        ? new vscode.ThemeIcon(iconId, new vscode.ThemeColor(iconColor))
        : new vscode.ThemeIcon(iconId);
    }
    if (command) this.command = command;
    this.children = children || [];
  }
}

class CollisionsTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.snapshot = null;
  }

  update(snapshot) {
    this.snapshot = snapshot;
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    if (element) return element.children || [];
    if (!this.snapshot) return [];
    if (this.snapshot.meta.singleWorktree) {
      return [
        new RadarTreeItem('Single worktree active (radar idle)', vscode.TreeItemCollapsibleState.None, {
          iconId: 'check',
        }),
      ];
    }
    if (this.snapshot.collisions.length === 0) {
      return [
        new RadarTreeItem('No active cross-worktree collisions', vscode.TreeItemCollapsibleState.None, {
          iconId: 'pass',
          iconColor: 'testing.iconPassed',
        }),
      ];
    }

    return this.snapshot.collisions.map((col) => {
      const isHard = col.severity === 'LINE_OVERLAP';
      const primarySide = col.sides[0];
      const children = col.sides.map((side) => {
        const rangeText = side.hunks.length > 0
          ? formatRange(
            Math.min(...side.hunks.map((h) => h.startLine)),
            Math.max(...side.hunks.map((h) => h.endLine)),
          )
          : 'file';
        const fileUri = vscode.Uri.file(join(side.worktreePath, col.filePath));
        const compareSide = col.sides.find((s) => s.worktreeId !== side.worktreeId) || primarySide;
        const otherUri = vscode.Uri.file(join(compareSide.worktreePath, col.filePath));

        return new RadarTreeItem(
          `${side.worktreeLabel} (${side.branch || 'detached'})`,
          vscode.TreeItemCollapsibleState.None,
          {
            description: `${side.changeKind} · ${rangeText}`,
            tooltip: `${col.filePath} in ${side.worktreeLabel}`,
            iconId: side.changeKind.includes('uncommitted') ? 'edit' : 'git-commit',
            command: {
              command: 'worktreeradar.peekDiff',
              title: 'Peek Cross-Worktree Diff',
              arguments: [{
                otherUri,
                currentUri: fileUri,
                title: `${col.filePath} (${compareSide.worktreeLabel} ↔ ${side.worktreeLabel})`,
              }],
            },
          },
        );
      });

      return new RadarTreeItem(
        col.filePath,
        vscode.TreeItemCollapsibleState.Expanded,
        {
          description: isHard ? 'LINE OVERLAP' : 'SAME FILE',
          tooltip: col.summary,
          iconId: isHard ? 'error' : 'warning',
          iconColor: isHard ? 'errorForeground' : 'editorWarning.foreground',
          children,
        },
      );
    });
  }
}

class MergeMatrixTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.snapshot = null;
  }

  update(snapshot) {
    this.snapshot = snapshot;
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    if (element) return element.children || [];
    if (!this.snapshot || this.snapshot.meta.singleWorktree) return [];

    const roots = [];

    if (!this.snapshot.mergeMatrix.supported) {
      roots.push(
        new RadarTreeItem('Git >= 2.38 required for merge-tree', vscode.TreeItemCollapsibleState.None, {
          description: this.snapshot.meta.gitVersion.raw,
          tooltip: this.snapshot.mergeMatrix.reason || undefined,
          iconId: 'info',
        }),
      );
    } else {
      const pairItems = this.snapshot.mergeMatrix.pairs.map((pair) => {
        const label = `${pair.worktreeALabel} × ${pair.worktreeBLabel}`;
        if (pair.status === 'conflict') {
          const conflictChildren = pair.conflicts.map(
            (filePath) => new RadarTreeItem(filePath, vscode.TreeItemCollapsibleState.None, {
              iconId: 'git-merge',
              iconColor: 'errorForeground',
            }),
          );
          return new RadarTreeItem(label, vscode.TreeItemCollapsibleState.Expanded, {
            description: `${pair.conflicts.length} conflict${pair.conflicts.length === 1 ? '' : 's'}`,
            iconId: 'error',
            iconColor: 'errorForeground',
            children: conflictChildren,
          });
        }
        if (pair.status === 'clean') {
          return new RadarTreeItem(label, vscode.TreeItemCollapsibleState.None, {
            description: 'clean merge',
            iconId: 'pass',
            iconColor: 'testing.iconPassed',
          });
        }
        if (pair.status === 'unknown') {
          return new RadarTreeItem(label, vscode.TreeItemCollapsibleState.None, {
            description: 'unknown (incomplete)',
            tooltip: pair.error || 'One or more worktrees could not be fully synthesized into a virtual tree.',
            iconId: 'warning',
            iconColor: 'editorWarning.foreground',
          });
        }
        return new RadarTreeItem(label, vscode.TreeItemCollapsibleState.None, {
          description: pair.status,
          tooltip: pair.error || undefined,
          iconId: 'warning',
        });
      });

      roots.push(
        new RadarTreeItem('Pairwise 3-Way Matrix', vscode.TreeItemCollapsibleState.Expanded, {
          description: `${pairItems.length} pairs`,
          iconId: 'git-compare',
          children: pairItems,
        }),
      );
    }

    if (this.snapshot.mergeOrder && this.snapshot.mergeOrder.length > 0) {
      const orderChildren = this.snapshot.mergeOrder.map(
        (item) => new RadarTreeItem(`${item.rank}. ${item.label}`, vscode.TreeItemCollapsibleState.None, {
          description: item.reason,
          tooltip: `${item.branch || 'detached'} — ${item.reason}`,
          iconId: item.safeFirst ? 'pass' : 'arrow-right',
          iconColor: item.safeFirst ? 'testing.iconPassed' : 'editorWarning.foreground',
        }),
      );
      roots.push(
        new RadarTreeItem('Recommended Merge Order', vscode.TreeItemCollapsibleState.Expanded, {
          iconId: 'list-ordered',
          children: orderChildren,
        }),
      );
    }

    return roots;
  }
}

class EnvParityTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.snapshot = null;
  }

  update(snapshot) {
    this.snapshot = snapshot;
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    if (element) return element.children || [];
    if (!this.snapshot || this.snapshot.meta.singleWorktree) return [];

    const envIssues = this.snapshot.envParity?.issues || [];
    const configIssues = this.snapshot.configParity?.issues || [];

    if (envIssues.length === 0 && configIssues.length === 0) {
      return [
        new RadarTreeItem('All .env keys & AI configs aligned', vscode.TreeItemCollapsibleState.None, {
          description: `vs ${this.snapshot.envParity?.baselineLabel || 'main'}`,
          iconId: 'pass',
          iconColor: 'testing.iconPassed',
        }),
      ];
    }

    const items = envIssues.map((issue) => {
      const children = [
        ...issue.missingKeys.map(
          (keyName) => new RadarTreeItem(`missing: ${keyName}`, vscode.TreeItemCollapsibleState.None, {
            iconId: 'diff-removed',
            iconColor: 'errorForeground',
          }),
        ),
        ...issue.extraKeys.map(
          (keyName) => new RadarTreeItem(`extra: ${keyName}`, vscode.TreeItemCollapsibleState.None, {
            iconId: 'diff-added',
          }),
        ),
      ];

      return new RadarTreeItem(
        `${issue.worktreeLabel} · ${issue.file}`,
        vscode.TreeItemCollapsibleState.Expanded,
        {
          description: issue.status === 'missing_file'
            ? 'missing file'
            : issue.status === 'extra_file'
              ? 'extra file'
              : `${issue.missingKeys.length} missing, ${issue.extraKeys.length} extra`,
          tooltip: 'Key names only — secret values are never read or displayed.',
          iconId: issue.status === 'missing_file' ? 'error' : 'warning',
          iconColor: issue.status === 'missing_file' ? 'errorForeground' : 'editorWarning.foreground',
          children,
        },
      );
    });

    if (configIssues.length > 0) {
      const configChildren = configIssues.map((issue) => {
        const subChildren = issue.status === 'missing_dir'
          ? (issue.missingFiles || []).slice(0, 12).map(
            (filePath) => new RadarTreeItem(`missing: ${filePath}`, vscode.TreeItemCollapsibleState.None, {
              iconId: 'diff-removed',
              iconColor: 'errorForeground',
            }),
          )
          : [];
        const statusDesc = issue.status === 'missing_dir'
          ? `missing dir (${(issue.missingFiles || []).length} files)`
          : issue.status === 'missing_file'
            ? 'missing file'
            : issue.status === 'extra_file'
              ? 'extra file'
              : `content drift (${(issue.baselineHash || '').slice(0, 7)} vs ${(issue.targetHash || '').slice(0, 7)})`;
        return new RadarTreeItem(
          `${issue.worktreeLabel} · ${issue.path}`,
          subChildren.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
          {
            description: statusDesc,
            tooltip: 'Compared by relative path and SHA-256 digest only — file contents are never stored.',
            iconId: issue.status === 'missing_dir' || issue.status === 'missing_file' ? 'error' : 'warning',
            iconColor: issue.status === 'missing_dir' || issue.status === 'missing_file'
              ? 'errorForeground'
              : 'editorWarning.foreground',
            children: subChildren,
          },
        );
      });

      items.push(
        new RadarTreeItem('AI Config Parity', vscode.TreeItemCollapsibleState.Expanded, {
          description: `${configIssues.length} drift${configIssues.length === 1 ? '' : 's'}`,
          tooltip: 'SHA-256 digest comparison across .claude, .cursor, .codex, CLAUDE.md, and AGENTS.md.',
          iconId: 'settings-gear',
          children: configChildren,
        }),
      );
    }

    return items;
  }
}

class HealthPortsTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.snapshot = null;
  }

  update(snapshot) {
    this.snapshot = snapshot;
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    if (element) return element.children || [];
    if (!this.snapshot) return [];

    const health = this.snapshot.worktreeHealth;
    const radar = this.snapshot.portRadar;
    const stale = health?.staleWorktrees || [];
    const orphans = health?.orphanDirs || [];
    const locked = health?.lockedWorktrees || [];
    const portConflicts = radar?.conflicts || [];
    const declarations = radar?.declarations || [];
    const isSingle = Boolean(this.snapshot.meta.singleWorktree);

    if (
      stale.length === 0
      && orphans.length === 0
      && portConflicts.length === 0
      && (isSingle || (locked.length === 0 && declarations.length === 0))
    ) {
      if (isSingle) {
        return [
          new RadarTreeItem('Worktree health clear (single worktree)', vscode.TreeItemCollapsibleState.None, {
            iconId: 'check',
          }),
        ];
      }
      return [
        new RadarTreeItem('All worktrees healthy · No port conflicts', vscode.TreeItemCollapsibleState.None, {
          iconId: 'pass',
          iconColor: 'testing.iconPassed',
        }),
      ];
    }

    const roots = [];

    if (stale.length > 0 || orphans.length > 0 || locked.length > 0) {
      const healthChildren = [];
      for (const item of stale) {
        healthChildren.push(
          new RadarTreeItem(item.label, vscode.TreeItemCollapsibleState.None, {
            description: `${item.status} · ${item.reason}`,
            tooltip: item.path,
            iconId: 'error',
            iconColor: 'errorForeground',
          }),
        );
      }
      for (const dir of orphans) {
        healthChildren.push(
          new RadarTreeItem(dir.relPath, vscode.TreeItemCollapsibleState.None, {
            description: `${dir.kind} (${dir.topLevelEntryCount} entries)`,
            tooltip: `${dir.path} — ${dir.reason}`,
            iconId: 'warning',
            iconColor: 'editorWarning.foreground',
          }),
        );
      }
      for (const wt of locked) {
        healthChildren.push(
          new RadarTreeItem(wt.label, vscode.TreeItemCollapsibleState.None, {
            description: wt.lockReason ? `locked: ${wt.lockReason}` : 'locked',
            tooltip: wt.path,
            iconId: 'lock',
          }),
        );
      }
      for (const cmd of (health?.suggestedCommands || []).slice(0, 2)) {
        healthChildren.push(
          new RadarTreeItem(`$ ${cmd.command}`, vscode.TreeItemCollapsibleState.None, {
            description: cmd.readOnly ? 'read-only hint' : 'manual cleanup',
            tooltip: cmd.description,
            iconId: 'terminal',
          }),
        );
      }

      roots.push(
        new RadarTreeItem('Worktree Health', vscode.TreeItemCollapsibleState.Expanded, {
          description: `${stale.length} stale · ${orphans.length} orphan`,
          iconId: stale.length > 0 ? 'error' : orphans.length > 0 ? 'warning' : 'heart',
          iconColor: stale.length > 0 ? 'errorForeground' : orphans.length > 0 ? 'editorWarning.foreground' : undefined,
          children: healthChildren,
        }),
      );
    }

    if (portConflicts.length > 0) {
      const conflictChildren = portConflicts.map((c) => {
        const wtChildren = c.worktrees.map(
          (w) => new RadarTreeItem(w.worktreeLabel, vscode.TreeItemCollapsibleState.None, {
            description: w.sources.join(', '),
            iconId: 'plug',
          }),
        );
        const desc = c.inUse
          ? `IN USE (${c.listeners.map((l) => `${l.process || 'pid'}:${l.pid ?? '?'}`).join(', ')})`
          : `${c.worktreeCount} worktrees`;
        return new RadarTreeItem(`Port :${c.port}`, vscode.TreeItemCollapsibleState.Expanded, {
          description: desc,
          tooltip: `Declared by ${c.worktrees.map((w) => w.worktreeLabel).join(', ')}`,
          iconId: c.inUse ? 'error' : 'warning',
          iconColor: c.inUse ? 'errorForeground' : 'editorWarning.foreground',
          children: wtChildren,
        });
      });

      roots.push(
        new RadarTreeItem('Dev-Server Port Conflicts', vscode.TreeItemCollapsibleState.Expanded, {
          description: `${portConflicts.length} conflict${portConflicts.length === 1 ? '' : 's'}`,
          iconId: 'radio-tower',
          children: conflictChildren,
        }),
      );
    } else if (declarations.length > 0 && !isSingle) {
      const declChildren = declarations.map(
        (d) => new RadarTreeItem(`:${d.port} · ${d.worktreeLabel}`, vscode.TreeItemCollapsibleState.None, {
          description: `${d.source} (${d.sourceDetail})`,
          iconId: 'plug',
        }),
      );
      roots.push(
        new RadarTreeItem('Declared Dev Ports', vscode.TreeItemCollapsibleState.Collapsed, {
          description: `${declarations.length} declared · 0 conflicts`,
          iconId: 'pass',
          iconColor: 'testing.iconPassed',
          children: declChildren,
        }),
      );
    }

    return roots;
  }
}

class RadarCodeLensProvider {
  constructor() {
    this._onDidChangeCodeLenses = new vscode.EventEmitter();
    this.onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;
    this.snapshot = null;
  }

  update(snapshot) {
    this.snapshot = snapshot;
    this._onDidChangeCodeLenses.fire();
  }

  provideCodeLenses(document) {
    if (!this.snapshot || this.snapshot.meta.singleWorktree) return [];
    const match = getPeerCollisionsForDocument(document.uri.fsPath, this.snapshot);
    if (!match || !match.collision || match.peers.length === 0) return [];

    const lenses = [];
    const maxLine = Math.max(0, document.lineCount - 1);

    for (const peer of match.peers) {
      const otherUri = vscode.Uri.file(join(peer.peerSide.worktreePath, match.relPath));
      const peerBranch = peer.peerSide.branch || 'detached';

      if (peer.severity === 'LINE_OVERLAP' && peer.overlapRanges.length > 0) {
        for (const ov of peer.overlapRanges) {
          const lineIdx = Math.min(maxLine, Math.max(0, (ov.localRange.startLine || 1) - 1));
          const range = new vscode.Range(lineIdx, 0, lineIdx, 0);
          const peerLines = formatRange(ov.peerRange.startLine, ov.peerRange.endLine);
          lenses.push(
            new vscode.CodeLens(range, {
              title: `Overlap with ${peer.peerSide.worktreeLabel} (${peerBranch} · ${ov.peerSource} · ${peerLines}) · Peek Diff`,
              command: 'worktreeradar.peekDiff',
              arguments: [{
                otherUri,
                currentUri: document.uri,
                title: `${match.relPath} (${peer.peerSide.worktreeLabel} ↔ ${match.worktree.label})`,
              }],
            }),
          );
        }
      } else {
        const firstHunk = peer.peerSide.hunks[0];
        const peerLines = firstHunk ? formatRange(firstHunk.startLine, firstHunk.endLine) : 'file';
        const localLine = match.currentSide?.hunks[0]?.startLine || 1;
        const lineIdx = Math.min(maxLine, Math.max(0, localLine - 1));
        const range = new vscode.Range(lineIdx, 0, lineIdx, 0);
        lenses.push(
          new vscode.CodeLens(range, {
            title: `Same file in ${peer.peerSide.worktreeLabel} (${peerBranch} · ${peer.peerSide.changeKind} · ${peerLines}) · Peek Diff`,
            command: 'worktreeradar.peekDiff',
            arguments: [{
              otherUri,
              currentUri: document.uri,
              title: `${match.relPath} (${peer.peerSide.worktreeLabel} ↔ ${match.worktree.label})`,
            }],
          }),
        );
      }
    }

    return lenses;
  }
}

let activeDisposeController = null;

export function activate(context) {
  const scanner = createLatestWinsScanner();
  const collisionsProvider = new CollisionsTreeProvider();
  const mergeMatrixProvider = new MergeMatrixTreeProvider();
  const envParityProvider = new EnvParityTreeProvider();
  const healthPortsProvider = new HealthPortsTreeProvider();
  const codeLensProvider = new RadarCodeLensProvider();

  const hardDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: 'rgba(220, 38, 38, 0.09)',
    borderWidth: '0 0 0 3px',
    borderStyle: 'solid',
    borderColor: '#DC2626',
    overviewRulerColor: '#DC2626',
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });

  const fileDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: 'rgba(217, 119, 6, 0.07)',
    borderWidth: '0 0 0 3px',
    borderStyle: 'solid',
    borderColor: '#D97706',
    overviewRulerColor: '#D97706',
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });

  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 95);
  statusBarItem.command = 'worktreeradar.showMatrixReport';

  let latestSnapshot = null;
  let debounceTimer = null;
  let gitMetadataWatchers = [];
  let watchedCommonGitDir = null;
  const worktreeWatchers = new Map();

  function getConfig() {
    const cfg = vscode.workspace.getConfiguration('worktreeradar');
    const rawMaxWatch = Number(cfg.get('maxWatchedWorktrees', DEFAULT_MAX_WATCHED_WORKTREES));
    const maxWatchedWorktrees = Number.isFinite(rawMaxWatch)
      ? Math.max(1, Math.min(32, Math.floor(rawMaxWatch)))
      : DEFAULT_MAX_WATCHED_WORKTREES;
    return {
      proximityLines: cfg.get('proximityLines', 3),
      debounceMs: cfg.get('debounceMs', 800),
      envFiles: cfg.get('envFiles', [...DEFAULT_ENV_FILES]),
      configTargets: cfg.get('configTargets', [...DEFAULT_CONFIG_TARGETS]),
      probeListeners: Boolean(cfg.get('probeListeners', true)),
      watchWorktrees: Boolean(cfg.get('watchWorktrees', true)),
      maxWatchedWorktrees,
    };
  }

  function applyDecorationsToEditor(editor) {
    if (!editor || editor.document.uri.scheme !== 'file') return;
    if (!latestSnapshot || latestSnapshot.meta.singleWorktree) {
      editor.setDecorations(hardDecoration, []);
      editor.setDecorations(fileDecoration, []);
      return;
    }

    const match = getPeerCollisionsForDocument(editor.document.uri.fsPath, latestSnapshot);
    if (!match || !match.collision || match.peers.length === 0) {
      editor.setDecorations(hardDecoration, []);
      editor.setDecorations(fileDecoration, []);
      return;
    }

    const hardRanges = [];
    const fileRanges = [];
    const maxLine = Math.max(0, editor.document.lineCount - 1);

    for (const peer of match.peers) {
      const peerBranch = peer.peerSide.branch || 'detached';
      if (peer.severity === 'LINE_OVERLAP' && peer.overlapRanges.length > 0) {
        for (const ov of peer.overlapRanges) {
          const startIdx = Math.min(maxLine, Math.max(0, (ov.localRange.startLine || 1) - 1));
          const endIdx = Math.min(maxLine, Math.max(startIdx, (ov.localRange.endLine || 1) - 1));
          const md = new vscode.MarkdownString(undefined, false);
          md.isTrusted = false;
          md.supportHtml = false;
          md.appendMarkdown(
            `**WorktreeRadar · Line Overlap**\n\n`
            + `Peer worktree: \`${escapeMarkdownText(peer.peerSide.worktreeLabel)}\` `
            + `(\`${escapeMarkdownText(peerBranch)}\` · ${escapeMarkdownText(ov.peerSource)} · `
            + `${escapeMarkdownText(formatRange(ov.peerRange.startLine, ov.peerRange.endLine))})\n\n`,
          );
          if (ov.peerPreview) {
            md.appendMarkdown(safeCodeFence(ov.peerPreview));
          }
          hardRanges.push({
            range: new vscode.Range(startIdx, 0, endIdx, 0),
            hoverMessage: md,
          });
        }
      } else {
        const localHunks = match.currentSide?.hunks || [];
        const targetHunks = localHunks.length > 0 ? localHunks : [{ startLine: 1, endLine: 1 }];
        const firstPeerHunk = peer.peerSide.hunks[0];
        const peerLines = firstPeerHunk ? formatRange(firstPeerHunk.startLine, firstPeerHunk.endLine) : 'file';
        const md = new vscode.MarkdownString(undefined, false);
        md.isTrusted = false;
        md.supportHtml = false;
        md.appendMarkdown(
          `**WorktreeRadar · Same File Touched**\n\n`
          + `Peer worktree: \`${escapeMarkdownText(peer.peerSide.worktreeLabel)}\` `
          + `(\`${escapeMarkdownText(peerBranch)}\` · ${escapeMarkdownText(peer.peerSide.changeKind)} · ${escapeMarkdownText(peerLines)})\n\n`,
        );
        if (firstPeerHunk?.preview) {
          md.appendMarkdown(safeCodeFence(firstPeerHunk.preview));
        }
        for (const h of targetHunks) {
          const startIdx = Math.min(maxLine, Math.max(0, (h.startLine || 1) - 1));
          const endIdx = Math.min(maxLine, Math.max(startIdx, (h.endLine || 1) - 1));
          fileRanges.push({
            range: new vscode.Range(startIdx, 0, endIdx, 0),
            hoverMessage: md,
          });
        }
      }
    }

    editor.setDecorations(hardDecoration, hardRanges);
    editor.setDecorations(fileDecoration, fileRanges);
  }

  function updateStatusBar(snapshot) {
    if (!snapshot) {
      statusBarItem.hide();
      return;
    }

    const s = snapshot.summary;
    const healthIssues = s.worktreeHealthIssueCount || 0;
    const configDrift = s.configDriftCount || 0;
    const portConflicts = s.portConflictCount || 0;

    if (snapshot.meta.singleWorktree) {
      if (healthIssues === 0 && portConflicts === 0) {
        statusBarItem.hide();
        return;
      }
      const notes = [];
      if (healthIssues > 0) notes.push(`${healthIssues} Stale/Orphan WT`);
      if (portConflicts > 0) notes.push(`${portConflicts} Port Conflict`);
      statusBarItem.text = `$(warning) ${notes.join(' · ')}`;
      statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      statusBarItem.tooltip = `Single active worktree with ${healthIssues} stale/orphan health notice(s) and ${portConflicts} port conflict(s)`;
      statusBarItem.show();
      return;
    }

    const wtCount = s.activeWorktreeCount;
    const clashCount = s.lineOverlapCount + s.predictedConflictPairCount;
    const tooltipSummary = [
      `${s.lineOverlapCount} line overlaps`,
      `${s.predictedConflictPairCount} merge conflict pairs`,
      `${s.envIssueCount} .env drift`,
      `${configDrift} AI config drift`,
      `${portConflicts} port conflicts`,
      `${healthIssues} stale/orphan WTs`,
    ].join(', ');

    if (clashCount > 0) {
      statusBarItem.text = `$(git-compare) ${wtCount} WTs · ${s.lineOverlapCount} ${s.lineOverlapCount === 1 ? 'Clash' : 'Clashes'}`;
      statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      statusBarItem.tooltip = tooltipSummary;
    } else if (s.fileCollisionCount > 0 || s.envIssueCount > 0) {
      statusBarItem.text = `$(git-compare) ${wtCount} WTs · ${s.fileCollisionCount} Same-File`;
      statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      statusBarItem.tooltip = tooltipSummary;
    } else if (portConflicts > 0 || configDrift > 0 || healthIssues > 0) {
      const noticeCount = portConflicts + configDrift + healthIssues;
      statusBarItem.text = `$(git-compare) ${wtCount} WTs · ${noticeCount} ${noticeCount === 1 ? 'Notice' : 'Notices'}`;
      statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      statusBarItem.tooltip = tooltipSummary;
    } else {
      statusBarItem.text = `$(git-compare) ${wtCount} WTs · Clean`;
      statusBarItem.backgroundColor = undefined;
      statusBarItem.tooltip = `${wtCount} active worktrees — no cross-worktree collisions`;
    }
    statusBarItem.show();
  }

  function disposeWatcherRecord(rec) {
    if (!rec) return;
    for (const d of rec.disposables || []) {
      try {
        d?.dispose?.();
      } catch {
        // ignore
      }
    }
    try {
      rec.watcher?.dispose?.();
    } catch {
      // ignore
    }
  }

  function disposeGitMetadataWatchers() {
    for (const rec of gitMetadataWatchers) {
      disposeWatcherRecord(rec);
    }
    gitMetadataWatchers = [];
    watchedCommonGitDir = null;
  }

  function disposeAllWorktreeWatchers() {
    for (const rec of worktreeWatchers.values()) {
      disposeWatcherRecord(rec);
    }
    worktreeWatchers.clear();
  }

  function ensureGitMetadataWatchers(commonGitDir) {
    if (!commonGitDir || watchedCommonGitDir === commonGitDir) return;
    disposeGitMetadataWatchers();
    watchedCommonGitDir = commonGitDir;

    const patterns = ['worktrees/**', 'index', 'HEAD', 'refs/heads/**'];
    for (const glob of patterns) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(commonGitDir, glob),
      );
      const disposables = [
        watcher.onDidCreate(() => scheduleScan()),
        watcher.onDidChange(() => scheduleScan()),
        watcher.onDidDelete(() => scheduleScan()),
      ];
      gitMetadataWatchers.push({ watcher, disposables });
    }
  }

  function reconcileWorktreeWatchers(snapshot, cfg, scanRoot) {
    if (!snapshot || snapshot.meta.singleWorktree || !cfg.watchWorktrees) {
      disposeAllWorktreeWatchers();
      return;
    }

    const normRoot = scanRoot ? canonicalPath(scanRoot) : '';
    const activeWorktrees = (snapshot.worktrees || []).filter((wt) => wt.active && wt.path);

    // Prioritize peer worktrees first when active worktrees exceed maxWatchedWorktrees,
    // since the current workspace already receives onDidSaveTextDocument events.
    const prioritized = [...activeWorktrees].sort((a, b) => {
      const aIsCurrent = normRoot && canonicalPath(a.path) === normRoot ? 1 : 0;
      const bIsCurrent = normRoot && canonicalPath(b.path) === normRoot ? 1 : 0;
      if (aIsCurrent !== bIsCurrent) return aIsCurrent - bIsCurrent;
      return a.path.localeCompare(b.path);
    });

    const desiredPaths = new Set(
      prioritized.slice(0, cfg.maxWatchedWorktrees).map((wt) => wt.path),
    );

    for (const [wtPath, rec] of worktreeWatchers.entries()) {
      if (!desiredPaths.has(wtPath)) {
        disposeWatcherRecord(rec);
        worktreeWatchers.delete(wtPath);
      }
    }

    for (const wtPath of desiredPaths) {
      if (worktreeWatchers.has(wtPath)) continue;
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(wtPath, '**/*'),
      );
      const onFsEvent = (uri) => {
        if (shouldIgnoreWatchPath(uri?.fsPath, wtPath)) return;
        scheduleScan();
      };
      const disposables = [
        watcher.onDidCreate(onFsEvent),
        watcher.onDidChange(onFsEvent),
        watcher.onDidDelete(onFsEvent),
      ];
      worktreeWatchers.set(wtPath, { watcher, disposables });
    }
  }

  function getScanRoot() {
    const activeUri = vscode.window.activeTextEditor?.document?.uri;
    if (activeUri?.scheme === 'file') {
      const folder = vscode.workspace.getWorkspaceFolder(activeUri);
      if (folder) return folder.uri.fsPath;
    }
    const firstFolder = vscode.workspace.workspaceFolders?.[0];
    return firstFolder ? firstFolder.uri.fsPath : null;
  }

  async function runScanNow() {
    const root = getScanRoot();
    if (!root) {
      latestSnapshot = null;
      disposeAllWorktreeWatchers();
      statusBarItem.hide();
      return null;
    }

    const cfg = getConfig();
    try {
      const { stale, snapshot } = await scanner.scan(root, {
        proximityLines: cfg.proximityLines,
        envFiles: cfg.envFiles,
        configTargets: cfg.configTargets,
        probeListeners: cfg.probeListeners,
      });
      if (stale || !snapshot) return null;

      latestSnapshot = snapshot;
      ensureGitMetadataWatchers(snapshot.meta.commonGitDir);
      reconcileWorktreeWatchers(snapshot, cfg, root);

      collisionsProvider.update(snapshot);
      mergeMatrixProvider.update(snapshot);
      envParityProvider.update(snapshot);
      healthPortsProvider.update(snapshot);
      codeLensProvider.update(snapshot);
      updateStatusBar(snapshot);

      for (const editor of vscode.window.visibleTextEditors || []) {
        applyDecorationsToEditor(editor);
      }
      return snapshot;
    } catch {
      // Non-git workspace or transient git state: stay silent
      disposeAllWorktreeWatchers();
      statusBarItem.hide();
      return null;
    }
  }

  function scheduleScan() {
    if (debounceTimer) clearTimeout(debounceTimer);
    const { debounceMs } = getConfig();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runScanNow();
    }, debounceMs);
  }

  activeDisposeController = {
    dispose() {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      scanner.cancel();
      disposeGitMetadataWatchers();
      disposeAllWorktreeWatchers();
    },
  };

  context.subscriptions.push(
    activeDisposeController,
    hardDecoration,
    fileDecoration,
    statusBarItem,
    vscode.window.registerTreeDataProvider('worktreeradar.collisions', collisionsProvider),
    vscode.window.registerTreeDataProvider('worktreeradar.mergeMatrix', mergeMatrixProvider),
    vscode.window.registerTreeDataProvider('worktreeradar.envParity', envParityProvider),
    vscode.window.registerTreeDataProvider('worktreeradar.healthPorts', healthPortsProvider),
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLensProvider),
    vscode.workspace.onDidSaveTextDocument(() => scheduleScan()),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) applyDecorationsToEditor(editor);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('worktreeradar')) {
        const cfg = getConfig();
        if (!cfg.watchWorktrees) disposeAllWorktreeWatchers();
        scheduleScan();
      }
    }),
    vscode.commands.registerCommand('worktreeradar.refresh', () => runScanNow()),
    vscode.commands.registerCommand('worktreeradar.peekDiff', async (arg) => {
      if (!arg || !arg.otherUri || !arg.currentUri) return;
      await vscode.commands.executeCommand(
        'vscode.diff',
        arg.otherUri,
        arg.currentUri,
        arg.title || 'WorktreeRadar Cross-Worktree Diff',
      );
    }),
    vscode.commands.registerCommand('worktreeradar.openWorktreeFile', async (arg) => {
      if (!arg || !arg.uri) return;
      const doc = await vscode.workspace.openTextDocument(arg.uri);
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
    vscode.commands.registerCommand('worktreeradar.showMatrixReport', async () => {
      const snap = latestSnapshot || await runScanNow();
      if (!snap) {
        vscode.window.showInformationMessage('WorktreeRadar: No Git repository found in the active workspace.');
        return;
      }
      const isDark = vscode.window.activeColorTheme?.kind === vscode.ColorThemeKind.Dark
        || vscode.window.activeColorTheme?.kind === vscode.ColorThemeKind.HighContrast;
      const panel = vscode.window.createWebviewPanel(
        'worktreeradarReport',
        'WorktreeRadar Report',
        vscode.ViewColumn.Beside,
        { enableScripts: false },
      );
      panel.webview.html = renderHtmlReport(snap, {
        theme: isDark ? 'dark' : 'light',
        title: 'WorktreeRadar Report',
      });
    }),
  );

  void runScanNow();

  return {
    runScanNow,
    getLatestSnapshot: () => latestSnapshot,
    getWatchedWorktreePaths: () => [...worktreeWatchers.keys()],
  };
}

export function deactivate() {
  if (activeDisposeController) {
    activeDisposeController.dispose();
    activeDisposeController = null;
  }
}
