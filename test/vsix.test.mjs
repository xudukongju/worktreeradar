import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { inflateRawSync } from 'node:zlib';

import { buildVsix } from '../scripts/build-vsix.mjs';
import { execGit } from '../src/core/git.mjs';

const BUILTIN_SET = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
]);

/**
 * Pure Node.js ZIP reader for verifying OPC .vsix archives cross-platform without shelling out to `unzip`.
 */
function readZipEntries(zipBuffer) {
  // Locate End of Central Directory (signature 0x06054b50)
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= Math.max(0, zipBuffer.length - 65557); i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1, 'Valid ZIP EOCD signature must be present');

  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  let cursor = zipBuffer.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  for (let idx = 0; idx < entryCount; idx += 1) {
    assert.equal(zipBuffer.readUInt32LE(cursor), 0x02014b50, 'Central directory header signature');
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);
    const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

    assert.equal(zipBuffer.readUInt32LE(localHeaderOffset), 0x04034b50, 'Local file header signature');
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawPayload = zipBuffer.subarray(dataStart, dataStart + compSize);
    const content = method === 8 ? inflateRawSync(rawPayload) : Buffer.from(rawPayload);
    assert.equal(content.length, uncompSize, `Decompressed size mismatch for ${name}`);

    entries.set(name, content);
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function createMockVscodeHost(workspacePath, activeDocPath, activeDocLines, configOverrides = {}) {
  const registeredProviders = new Map();
  const registeredCommands = new Map();
  const watchers = [];
  let codeLensProvider = null;
  let lastDecorations = { hard: [], file: [] };
  let decorationTypeIndex = 0;

  class EventEmitter {
    constructor() {
      this._listeners = [];
      this.event = (fn) => {
        this._listeners.push(fn);
        return { dispose() {} };
      };
    }
    fire(v) {
      for (const fn of this._listeners) fn(v);
    }
    dispose() {}
  }

  class TreeItem {
    constructor(label, collapsibleState) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  }

  class ThemeIcon {
    constructor(id, color) {
      this.id = id;
      this.color = color;
    }
  }

  class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  }

  class MarkdownString {
    constructor(value = '', supportThemeIcons = false) {
      this.value = value;
      this.supportThemeIcons = supportThemeIcons;
      this.isTrusted = false;
      this.supportHtml = false;
    }
    appendMarkdown(str) {
      this.value += str;
      return this;
    }
  }

  class Range {
    constructor(startLine, startChar, endLine, endChar) {
      this.start = { line: startLine, character: startChar };
      this.end = { line: endLine, character: endChar };
    }
  }

  class CodeLens {
    constructor(range, command) {
      this.range = range;
      this.command = command;
    }
  }

  class RelativePattern {
    constructor(base, pattern) {
      this.base = base;
      this.pattern = pattern;
    }
  }

  const statusBarItem = {
    text: '',
    tooltip: '',
    backgroundColor: undefined,
    command: undefined,
    visible: false,
    show() { this.visible = true; },
    hide() { this.visible = false; },
    dispose() {},
  };

  const mockEditor = activeDocPath
    ? {
      document: {
        uri: { scheme: 'file', fsPath: activeDocPath },
        lineCount: activeDocLines,
      },
      setDecorations(type, ranges) {
        if (type._id === 1) lastDecorations.hard = ranges;
        else lastDecorations.file = ranges;
      },
    }
    : null;

  const vscode = {
    EventEmitter,
    TreeItem,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon,
    ThemeColor,
    MarkdownString,
    Range,
    CodeLens,
    RelativePattern,
    OverviewRulerLane: { Right: 4 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Beside: 2 },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3 },
    Uri: {
      file: (fsPath) => ({ scheme: 'file', fsPath }),
    },
    window: {
      activeTextEditor: mockEditor,
      visibleTextEditors: mockEditor ? [mockEditor] : [],
      activeColorTheme: { kind: 1 },
      createTextEditorDecorationType(opts) {
        decorationTypeIndex += 1;
        return { _id: decorationTypeIndex, opts, dispose() {} };
      },
      createStatusBarItem() {
        return statusBarItem;
      },
      registerTreeDataProvider(id, provider) {
        registeredProviders.set(id, provider);
        return { dispose() {} };
      },
      onDidChangeActiveTextEditor() { return { dispose() {} }; },
      showInformationMessage() {},
      createWebviewPanel() {
        return { webview: { html: '' } };
      },
    },
    languages: {
      registerCodeLensProvider(_selector, provider) {
        codeLensProvider = provider;
        return { dispose() {} };
      },
    },
    workspace: {
      workspaceFolders: [{ uri: { scheme: 'file', fsPath: workspacePath } }],
      getWorkspaceFolder() {
        return { uri: { scheme: 'file', fsPath: workspacePath } };
      },
      getConfiguration() {
        return {
          get(key, defVal) {
            return Object.prototype.hasOwnProperty.call(configOverrides, key)
              ? configOverrides[key]
              : defVal;
          },
        };
      },
      createFileSystemWatcher(pattern) {
        const listeners = { create: [], change: [], delete: [] };
        const record = {
          pattern,
          disposed: false,
          listeners,
          fire(kind, fsPath) {
            if (record.disposed) return;
            const uri = { scheme: 'file', fsPath };
            for (const fn of listeners[kind] || []) fn(uri);
          },
        };
        watchers.push(record);
        return {
          onDidCreate(fn) {
            listeners.create.push(fn);
            return { dispose() {} };
          },
          onDidChange(fn) {
            listeners.change.push(fn);
            return { dispose() {} };
          },
          onDidDelete(fn) {
            listeners.delete.push(fn);
            return { dispose() {} };
          },
          dispose() {
            record.disposed = true;
          },
        };
      },
      onDidSaveTextDocument() { return { dispose() {} }; },
      onDidChangeConfiguration() { return { dispose() {} }; },
    },
    commands: {
      registerCommand(id, fn) {
        registeredCommands.set(id, fn);
        return { dispose() {} };
      },
      async executeCommand() {},
    },
  };

  return {
    vscode,
    statusBarItem,
    registeredProviders,
    registeredCommands,
    watchers,
    getCodeLensProvider: () => codeLensProvider,
    getLastDecorations: () => lastDecorations,
  };
}

function loadBundledExtension(extensionSource, mockVscode) {
  const realRequire = createRequire(import.meta.url);
  const loadedExternals = [];
  const customRequire = (id) => {
    loadedExternals.push(id);
    if (id === 'vscode') return mockVscode;
    assert.equal(BUILTIN_SET.has(id), true, `Bundle attempted to require disallowed module: ${id}`);
    return realRequire(id);
  };

  const mod = { exports: {} };
  const wrapper = new vm.Script(
    `(function(exports, require, module) {\n${extensionSource}\n})`,
    { filename: 'extension/dist/extension.js' },
  );
  const fn = wrapper.runInThisContext();
  fn(mod.exports, customRequire, mod);
  return { exports: mod.exports, loadedExternals };
}

test('VSIX archive contains valid OPC structure, 128x128 PNG icon, zero node_modules, and loads as CJS', async () => {
  const buildResult = buildVsix();
  const zipBuf = await readFile(buildResult.zipInfo.outZipPath);
  const entries = readZipEntries(zipBuf);

  const requiredNames = [
    '[Content_Types].xml',
    'extension.vsixmanifest',
    'extension/package.json',
    'extension/dist/extension.js',
    'extension/media/icon.png',
    'extension/media/icon.svg',
    'extension/media/activity-icon.svg',
    'extension/README.md',
    'extension/LICENSE',
  ];
  for (const name of requiredNames) {
    assert.equal(entries.has(name), true, `Missing required VSIX entry: ${name}`);
  }

  for (const name of entries.keys()) {
    assert.equal(name.includes('node_modules'), false, `VSIX must not contain node_modules: ${name}`);
    assert.equal(/(^|\/)\.env(\.|$)/.test(name), false, `VSIX must not contain .env files: ${name}`);
  }

  // Validate [Content_Types].xml uses non-dot Extension attributes per ECMA-376 OPC spec
  const contentTypes = entries.get('[Content_Types].xml').toString('utf8');
  assert.match(contentTypes, /Extension="vsixmanifest"/);
  assert.match(contentTypes, /Extension="json"/);
  assert.match(contentTypes, /Extension="js"/);
  assert.match(contentTypes, /Override PartName="\/extension\/LICENSE"/);

  // Validate extension.vsixmanifest identity
  const manifestXml = entries.get('extension.vsixmanifest').toString('utf8');
  assert.match(manifestXml, /Id="worktreeradar"/);
  assert.match(manifestXml, /Publisher="xudukongju"/);
  assert.match(manifestXml, /Version="0\.2\.0"/);

  // Validate extension/package.json contributions
  const extPkg = JSON.parse(entries.get('extension/package.json').toString('utf8'));
  assert.equal(extPkg.publisher, 'xudukongju');
  assert.equal(extPkg.name, 'worktreeradar');
  assert.equal(extPkg.main, './dist/extension.js');
  assert.equal(extPkg.contributes.views.worktreeradar.length, 4);
  assert.equal(extPkg.contributes.commands.length, 4);
  assert.ok(extPkg.contributes.configuration.properties['worktreeradar.configTargets']);
  assert.ok(extPkg.contributes.configuration.properties['worktreeradar.probeListeners']);

  // Validate extension/media/icon.png PNG magic header & exact 128x128 dimensions
  const png = entries.get('extension/media/icon.png');
  assert.deepEqual(Array.from(png.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.equal(width, 128);
  assert.equal(height, 128);

  // Verify extension/dist/extension.js loads cleanly and activates against a real multi-worktree repo
  const extensionSource = entries.get('extension/dist/extension.js').toString('utf8');
  const root = await mkdtemp(join(tmpdir(), 'wr-vsix-smoke-'));
  const mainDir = join(root, 'main');
  const wtA = join(root, 'wt-a');
  const wtB = join(root, 'wt-b');

  try {
    await mkdir(join(mainDir, 'src'), { recursive: true });
    await execGit(['init', '-b', 'main'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['config', 'user.email', 't@t.local'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['config', 'user.name', 't'], { cwd: mainDir, noOptionalLocks: false });
    await writeFile(join(mainDir, '.gitignore'), '.env.local\n', 'utf8');
    await writeFile(join(mainDir, 'src', 'session.ts'), 'line1\nline2\nline3\nline4\n', 'utf8');
    await execGit(['add', '.'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['commit', '-m', 'init'], { cwd: mainDir, noOptionalLocks: false });
    await writeFile(join(mainDir, '.env.local'), 'SECRET_KEY=SUPER_SECRET_VSIX_VALUE\n', 'utf8');

    await execGit(['worktree', 'add', '-b', 'feat/a', wtA], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['worktree', 'add', '-b', 'feat/b', wtB], { cwd: mainDir, noOptionalLocks: false });
    await writeFile(join(wtA, 'src', 'session.ts'), 'line1\nfromA\nline3\nline4\n', 'utf8');
    await writeFile(join(wtB, 'src', 'session.ts'), 'line1\nfromB\nline3\nline4\n', 'utf8');

    const host = createMockVscodeHost(wtA, join(wtA, 'src', 'session.ts'), 4);
    const { exports: extExports } = loadBundledExtension(extensionSource, host.vscode);
    assert.equal(typeof extExports.activate, 'function');
    assert.equal(typeof extExports.deactivate, 'function');

    const subscriptions = [];
    const api = extExports.activate({ subscriptions });
    const snap = await api.runScanNow();
    assert.ok(snap);
    assert.equal(snap.summary.lineOverlapCount, 1);

    // StatusBar visible, Codicon only, zero Emoji
    assert.equal(host.statusBarItem.visible, true);
    assert.match(host.statusBarItem.text, /^\$\(git-compare\) 3 WTs · 1 Clash$/);

    // Editor decorations + safe Hover (isTrusted = false, supportHtml = false)
    const decs = host.getLastDecorations();
    assert.equal(decs.hard.length, 1);
    assert.equal(decs.hard[0].hoverMessage.isTrusted, false);
    assert.equal(decs.hard[0].hoverMessage.supportHtml, false);

    // CodeLens injected with Peek Diff command
    const lenses = host.getCodeLensProvider().provideCodeLenses({
      uri: { scheme: 'file', fsPath: join(wtA, 'src', 'session.ts') },
      lineCount: 4,
    });
    assert.equal(lenses.length, 1);
    assert.match(lenses[0].command.title, /Overlap with wt-b.*Peek Diff/);
    assert.equal(lenses[0].command.command, 'worktreeradar.peekDiff');

    // TreeViews populated and zero secret value exposed
    const envItems = host.registeredProviders.get('worktreeradar.envParity').getChildren();
    assert.equal(envItems.length, 2);
    assert.equal(JSON.stringify(envItems).includes('SUPER_SECRET_VSIX_VALUE'), false);

    extExports.deactivate();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('bundled VS Code extension stays silent (hides statusBar and decorations) on single-worktree repos', async () => {
  const buildResult = buildVsix();
  const zipBuf = await readFile(buildResult.zipInfo.outZipPath);
  const entries = readZipEntries(zipBuf);
  const extensionSource = entries.get('extension/dist/extension.js').toString('utf8');

  const root = await mkdtemp(join(tmpdir(), 'wr-vsix-single-'));
  const mainDir = join(root, 'main');
  try {
    await mkdir(join(mainDir, 'src'), { recursive: true });
    await execGit(['init', '-b', 'main'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['config', 'user.email', 't@t.local'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['config', 'user.name', 't'], { cwd: mainDir, noOptionalLocks: false });
    await writeFile(join(mainDir, 'src', 'index.ts'), 'export const ok = true;\n', 'utf8');
    await execGit(['add', '.'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['commit', '-m', 'init'], { cwd: mainDir, noOptionalLocks: false });

    const host = createMockVscodeHost(mainDir, join(mainDir, 'src', 'index.ts'), 1);
    const { exports: extExports } = loadBundledExtension(extensionSource, host.vscode);
    const api = extExports.activate({ subscriptions: [] });
    const snap = await api.runScanNow();
    assert.equal(snap.meta.singleWorktree, true);
    assert.equal(host.statusBarItem.visible, false);
    assert.equal(host.getLastDecorations().hard.length, 0);
    assert.equal(host.getLastDecorations().file.length, 0);
    // Single-worktree repos must not attach any working-tree directory watchers
    assert.equal(api.getWatchedWorktreePaths().length, 0);
    extExports.deactivate();
    assert.equal(host.watchers.every((w) => w.disposed), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('H2: extension watches active peer worktrees in real time, ignores heavy dirs, preserves .env, and disposes cleanly', async () => {
  const buildResult = buildVsix();
  const zipBuf = await readFile(buildResult.zipInfo.outZipPath);
  const entries = readZipEntries(zipBuf);
  const extensionSource = entries.get('extension/dist/extension.js').toString('utf8');

  const root = await mkdtemp(join(tmpdir(), 'wr-vsix-h2-watch-'));
  const mainDir = join(root, 'main');
  const wtA = join(root, 'wt-a');
  const wtB = join(root, 'wt-b');

  try {
    await mkdir(join(mainDir, 'src'), { recursive: true });
    await execGit(['init', '-b', 'main'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['config', 'user.email', 't@t.local'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['config', 'user.name', 't'], { cwd: mainDir, noOptionalLocks: false });
    await writeFile(join(mainDir, 'src', 'session.ts'), 'line1\nline2\nline3\nline4\n', 'utf8');
    await execGit(['add', '.'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['commit', '-m', 'init'], { cwd: mainDir, noOptionalLocks: false });

    await execGit(['worktree', 'add', '-b', 'feat/a', wtA], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['worktree', 'add', '-b', 'feat/b', wtB], { cwd: mainDir, noOptionalLocks: false });

    // Start with only wt-a edited (no collision yet!)
    await writeFile(join(wtA, 'src', 'session.ts'), 'line1\nfromA\nline3\nline4\n', 'utf8');

    const host = createMockVscodeHost(wtA, join(wtA, 'src', 'session.ts'), 4, {
      debounceMs: 40,
      watchWorktrees: true,
      maxWatchedWorktrees: 8,
    });
    const { exports: extExports } = loadBundledExtension(extensionSource, host.vscode);

    // Unit check path filter exported by extension bundle
    assert.equal(extExports.shouldIgnoreWatchPath(join(wtB, 'node_modules', 'pkg', 'index.js'), wtB), true);
    assert.equal(extExports.shouldIgnoreWatchPath(join(wtB, 'dist', 'bundle.js'), wtB), true);
    assert.equal(extExports.shouldIgnoreWatchPath(join(wtB, '.git', 'index'), wtB), true);
    assert.equal(extExports.shouldIgnoreWatchPath(join(wtB, 'src', '.DS_Store'), wtB), true);
    assert.equal(extExports.shouldIgnoreWatchPath(join(wtB, 'src', 'session.ts.swp'), wtB), true);
    assert.equal(extExports.shouldIgnoreWatchPath(join(wtB, 'src', 'session.ts'), wtB), false);
    assert.equal(extExports.shouldIgnoreWatchPath(join(wtB, '.env.local'), wtB), false);

    const api = extExports.activate({ subscriptions: [] });
    const snap1 = await api.runScanNow();
    assert.equal(snap1.summary.lineOverlapCount, 0);
    assert.match(host.statusBarItem.text, /3 WTs · Clean/);

    // Verify git metadata watchers (worktrees/**, index, HEAD, refs/heads/**) AND active worktree watchers were created
    const gitPatterns = host.watchers.map((w) => w.pattern.pattern);
    assert.equal(gitPatterns.includes('worktrees/**'), true);
    assert.equal(gitPatterns.includes('index'), true);
    assert.equal(gitPatterns.includes('HEAD'), true);
    assert.equal(gitPatterns.includes('refs/heads/**'), true);

    const wtWatchers = host.watchers.filter((w) => w.pattern.pattern === '**/*');
    assert.equal(wtWatchers.length, 3, 'All 3 active worktrees must be watched');
    const peerWatcher = wtWatchers.find((w) => w.pattern.base.endsWith('wt-b'));
    assert.ok(peerWatcher, 'Peer worktree wt-b must have a live watcher');

    // Write an unstaged overlapping edit directly in peer wt-b, WITHOUT touching wt-a or .git/
    await writeFile(join(wtB, 'src', 'session.ts'), 'line1\nfromB\nline3\nline4\n', 'utf8');

    // Firing an ignored node_modules event on wt-b must NOT trigger a rescan
    peerWatcher.fire('change', join(wtB, 'node_modules', 'left-pad', 'index.js'));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(api.getLatestSnapshot().summary.lineOverlapCount, 0);

    // Firing the real src/session.ts change event on peer wt-b MUST trigger debounced rescan & update UI
    peerWatcher.fire('change', join(wtB, 'src', 'session.ts'));
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && api.getLatestSnapshot()?.summary?.lineOverlapCount !== 1) {
      await new Promise((r) => setTimeout(r, 50));
    }

    const snap2 = api.getLatestSnapshot();
    assert.equal(snap2.summary.lineOverlapCount, 1);
    assert.match(host.statusBarItem.text, /3 WTs · 1 Clash/);
    assert.equal(host.getLastDecorations().hard.length, 1);

    const lenses = host.getCodeLensProvider().provideCodeLenses({
      uri: { scheme: 'file', fsPath: join(wtA, 'src', 'session.ts') },
      lineCount: 4,
    });
    assert.equal(lenses.length, 1);
    assert.match(lenses[0].command.title, /Overlap with wt-b/);

    // Deactivation must dispose every watcher cleanly
    extExports.deactivate();
    assert.equal(host.watchers.length > 0, true);
    assert.equal(host.watchers.every((w) => w.disposed), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('v0.2.0: bundled extension populates Health & Ports and AI Config views, and gently alerts on single-worktree orphans without heavy watchers', async () => {
  const buildResult = buildVsix();
  const zipBuf = await readFile(buildResult.zipInfo.outZipPath);
  const entries = readZipEntries(zipBuf);
  const extensionSource = entries.get('extension/dist/extension.js').toString('utf8');

  const root = await mkdtemp(join(tmpdir(), 'wr-vsix-v02-'));
  const mainDir = join(root, 'main');
  const wtA = join(root, 'wt-a');

  try {
    await mkdir(join(mainDir, '.claude', 'rules'), { recursive: true });
    await execGit(['init', '-b', 'main'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['config', 'user.email', 't@t.local'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['config', 'user.name', 't'], { cwd: mainDir, noOptionalLocks: false });
    await writeFile(join(mainDir, '.gitignore'), '.claude/worktrees/\n.claude/rules/\n', 'utf8');
    await writeFile(join(mainDir, 'wrangler.toml'), '[dev]\nport = 8787\n', 'utf8');
    await execGit(['add', '.'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['commit', '-m', 'init'], { cwd: mainDir, noOptionalLocks: false });

    // Single worktree with an orphan agent dir -> gentle status bar warning, 0 multi-worktree watchers
    await mkdir(join(mainDir, '.claude', 'worktrees', 'stale-single'), { recursive: true });
    await writeFile(
      join(mainDir, '.claude', 'worktrees', 'stale-single', '.git'),
      'gitdir: /nonexistent/stale-single\n',
      'utf8',
    );

    const singleHost = createMockVscodeHost(mainDir, join(mainDir, 'wrangler.toml'), 2, {
      probeListeners: false,
    });
    const { exports: singleExt } = loadBundledExtension(extensionSource, singleHost.vscode);
    const singleApi = singleExt.activate({ subscriptions: [] });
    const singleSnap = await singleApi.runScanNow();
    assert.equal(singleSnap.meta.singleWorktree, true);
    assert.equal(singleSnap.summary.orphanDirCount, 1);
    assert.equal(singleHost.statusBarItem.visible, true);
    assert.match(singleHost.statusBarItem.text, /1 Stale\/Orphan WT/);
    assert.equal(singleApi.getWatchedWorktreePaths().length, 0);
    const singleHealthItems = singleHost.registeredProviders.get('worktreeradar.healthPorts').getChildren();
    assert.equal(singleHealthItems.some((item) => item.label === 'Worktree Health'), true);
    singleExt.deactivate();

    // Add a second worktree + AI config drift + port conflict
    await writeFile(join(mainDir, '.claude', 'rules', 'policy.md'), 'SECRET_RULE_CONTENT_XYZ987\n', 'utf8');
    await execGit(['worktree', 'add', '-b', 'feat/a', wtA], { cwd: mainDir, noOptionalLocks: false });

    const multiHost = createMockVscodeHost(mainDir, join(mainDir, 'wrangler.toml'), 2, {
      probeListeners: false,
    });
    const { exports: multiExt } = loadBundledExtension(extensionSource, multiHost.vscode);
    const multiApi = multiExt.activate({ subscriptions: [] });
    const multiSnap = await multiApi.runScanNow();
    assert.equal(multiSnap.summary.configDriftCount, 1);
    assert.equal(multiSnap.summary.portConflictCount, 1);

    const envAndConfigItems = multiHost.registeredProviders.get('worktreeradar.envParity').getChildren();
    assert.equal(envAndConfigItems.some((i) => i.label === 'AI Config Parity'), true);
    assert.equal(JSON.stringify(envAndConfigItems).includes('SECRET_RULE_CONTENT_XYZ987'), false);

    const healthPortItems = multiHost.registeredProviders.get('worktreeradar.healthPorts').getChildren();
    assert.equal(healthPortItems.some((i) => i.label === 'Worktree Health'), true);
    assert.equal(healthPortItems.some((i) => i.label === 'Dev-Server Port Conflicts'), true);

    multiExt.deactivate();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
