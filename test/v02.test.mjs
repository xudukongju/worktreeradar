import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  formatConfigText,
  formatHealthText,
  formatPortsText,
  formatScanText,
  parseDockerComposePorts,
  parseEnvPortDeclarations,
  parseJsConfigPorts,
  parseLsofListenOutput,
  parseNetstatWindowsOutput,
  parsePackageJsonPorts,
  parseSsListenOutput,
  parseValidPortNumber,
  parseWranglerPorts,
  probeActiveListeners,
  renderHtmlReport,
  resolveContainedPathNoSymlinks,
  sanitizeAgentWorktreeDirs,
  sanitizeConfigTargets,
  scanRepository,
} from './helpers.mjs';
import { execGit } from '../src/core/git.mjs';

async function git(cwd, args) {
  return execGit(args, { cwd, noOptionalLocks: false });
}

async function createBaseRepo(prefix = 'wr-v02-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const mainDir = join(root, 'main');
  await mkdir(join(mainDir, 'src'), { recursive: true });
  await git(mainDir, ['init', '-b', 'main']);
  await git(mainDir, ['config', 'user.email', 'test@worktreeradar.local']);
  await git(mainDir, ['config', 'user.name', 'WorktreeRadar Test']);
  await git(mainDir, ['config', 'maintenance.auto', 'false']);
  await git(mainDir, ['config', 'gc.auto', '0']);
  await writeFile(
    join(mainDir, '.gitignore'),
    '.env\n.env.local\n.env.*\n.dev.vars\n.claude/worktrees/\n.claude/rules/\n.cursor/rules/\n',
    'utf8',
  );
  await writeFile(join(mainDir, 'src', 'index.ts'), 'export const ok = true;\n', 'utf8');
  await git(mainDir, ['add', '.']);
  await git(mainDir, ['commit', '-m', 'init']);
  return { root, mainDir };
}

async function snapshotGitMetadata(gitDir) {
  const result = {};

  async function walk(dir, relPrefix) {
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const abs = join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.name === 'maintenance.lock') continue;
      if (ent.isDirectory()) {
        await walk(abs, rel);
      } else if (ent.isFile()) {
        try {
          const st = await stat(abs);
          result[rel] = { size: st.size, mtimeMs: st.mtimeMs };
        } catch (err) {
          if (err && err.code === 'ENOENT') continue;
          throw err;
        }
      }
    }
  }

  await walk(join(gitDir, 'objects'), 'objects');
  try {
    const idxStat = await stat(join(gitDir, 'index'));
    result.index = { size: idxStat.size, mtimeMs: idxStat.mtimeMs };
  } catch {
    // ignore
  }
  try {
    const wtDirs = await readdir(join(gitDir, 'worktrees'), { withFileTypes: true });
    for (const wt of wtDirs) {
      if (!wt.isDirectory()) continue;
      try {
        const st = await stat(join(gitDir, 'worktrees', wt.name, 'index'));
        result[`worktrees/${wt.name}/index`] = { size: st.size, mtimeMs: st.mtimeMs };
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return result;
}

test('worktree-health detects prunable worktree and orphan agent directories even on single-worktree repo with ZERO writes to .git/', async () => {
  const { root, mainDir } = await createBaseRepo('wr-health-');
  try {
    // Create a linked worktree and remove its directory on disk so git marks it prunable
    const goneWt = join(root, 'wt-gone');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/gone', goneWt]);
    await rm(goneWt, { recursive: true, force: true });

    // Create two orphan dirs under .claude/worktrees/
    const brokenOrphan = join(mainDir, '.claude', 'worktrees', 'agent-broken');
    const residualOrphan = join(mainDir, '.claude', 'worktrees', 'agent-residual');
    await mkdir(brokenOrphan, { recursive: true });
    await mkdir(residualOrphan, { recursive: true });
    await writeFile(join(brokenOrphan, '.git'), 'gitdir: /nonexistent/broken/admin\n', 'utf8');
    await writeFile(join(brokenOrphan, 'scratch.txt'), 'a\n', 'utf8');
    await writeFile(join(residualOrphan, 'notes.md'), 'b\n', 'utf8');

    const beforeMeta = await snapshotGitMetadata(join(mainDir, '.git'));
    await new Promise((r) => setTimeout(r, 25));

    const snapshot = await scanRepository(mainDir, { probeListeners: false });

    const afterMeta = await snapshotGitMetadata(join(mainDir, '.git'));
    assert.deepEqual(afterMeta, beforeMeta, 'worktree-health must not mutate .git/objects, index, or worktrees/*/index');

    // Only 1 active worktree remains, so singleWorktree is true, yet health issues are captured!
    assert.equal(snapshot.meta.singleWorktree, true);
    assert.equal(snapshot.summary.activeWorktreeCount, 1);
    assert.equal(snapshot.summary.staleWorktreeCount, 1);
    assert.equal(snapshot.summary.orphanDirCount, 2);
    assert.equal(snapshot.summary.worktreeHealthIssueCount, 3);
    assert.equal(snapshot.configParity.issues.length, 0);

    const stale = snapshot.worktreeHealth.staleWorktrees[0];
    assert.equal(stale.label, 'wt-gone');
    assert.equal(stale.status, 'prunable');

    const brokenEntry = snapshot.worktreeHealth.orphanDirs.find((d) => d.name === 'agent-broken');
    assert.ok(brokenEntry);
    assert.equal(brokenEntry.kind, 'broken_git_pointer');
    assert.equal(brokenEntry.topLevelEntryCount, 2);

    const residualEntry = snapshot.worktreeHealth.orphanDirs.find((d) => d.name === 'agent-residual');
    assert.ok(residualEntry);
    assert.equal(residualEntry.kind, 'residual_orphan_dir');
    assert.equal(residualEntry.topLevelEntryCount, 1);

    assert.equal(
      snapshot.worktreeHealth.suggestedCommands.some((c) => c.command === 'git worktree prune --dry-run' && c.readOnly === true),
      true,
    );

    // Single-worktree CLI output surfaces health notice when issues exist
    const text = formatScanText(snapshot);
    assert.match(text, /Worktree Health/);
    assert.match(text, /agent-broken/);
    assert.match(text, /git worktree prune --dry-run/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('sanitizeConfigTargets and sanitizeAgentWorktreeDirs block path traversal, absolute paths, .git, .claude/worktrees, and secrets', () => {
  const safeTargets = sanitizeConfigTargets([
    '../outside.md',
    '/etc/passwd',
    'C:\\Windows\\System32',
    '.git/config',
    '.claude/worktrees/agent-1',
    '.claude/rules/.env',
    '.claude/rules/key.pem',
    '.claude/rules',
    'CLAUDE.md',
  ]);
  assert.deepEqual(safeTargets, ['.claude/rules', 'CLAUDE.md']);

  const safeDirs = sanitizeAgentWorktreeDirs([
    '../escape',
    '/tmp/evil',
    '.git/worktrees',
    '.claude/worktrees',
    '.custom/wt',
  ]);
  assert.deepEqual(safeDirs, ['.claude/worktrees', '.custom/wt']);
});

test('config-parity detects missing_dir, missing_file, extra_file, content_drift while excluding .claude/worktrees, secrets, and NEVER leaking file content', async () => {
  const { root, mainDir } = await createBaseRepo('wr-config-');
  const CONTENT_MAIN = 'TOP_SECRET_RULE_BODY_MAIN_884422';
  const CONTENT_DRIFT = 'TOP_SECRET_RULE_BODY_DRIFT_773311';
  const CONTENT_EXTRA = 'TOP_SECRET_EXTRA_RULE_662200';
  const SECRET_IN_CLAUDE = 'SUPER_SECRET_TOKEN_IN_CLAUDE_ENV_991100';

  try {
    // Baseline files in main
    await mkdir(join(mainDir, '.claude', 'rules'), { recursive: true });
    await mkdir(join(mainDir, '.claude', 'worktrees', 'ignored-wt'), { recursive: true });
    await writeFile(join(mainDir, '.claude', 'rules', 'security.md'), CONTENT_MAIN, 'utf8');
    await writeFile(join(mainDir, '.claude', 'rules', 'style.md'), 'style baseline\n', 'utf8');
    // Secret file placed inside .claude/rules must be excluded completely
    await writeFile(join(mainDir, '.claude', 'rules', '.env.local'), `API_KEY=${SECRET_IN_CLAUDE}\n`, 'utf8');
    // File inside .claude/worktrees must never be compared as AI config
    await writeFile(join(mainDir, '.claude', 'worktrees', 'ignored-wt', 'CLAUDE.md'), 'ignored\n', 'utf8');
    await writeFile(join(mainDir, 'CLAUDE.md'), CONTENT_MAIN, 'utf8');
    await git(mainDir, ['add', 'CLAUDE.md']);
    await git(mainDir, ['commit', '-m', 'add CLAUDE.md']);

    const wtDrift = join(root, 'wt-drift');
    const wtMissing = join(root, 'wt-missing');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/drift', wtDrift]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/missing', wtMissing]);

    // wt-drift: modified security.md (content_drift), missing style.md (missing_file), extra local.md (extra_file), drifted CLAUDE.md
    await mkdir(join(wtDrift, '.claude', 'rules'), { recursive: true });
    await writeFile(join(wtDrift, '.claude', 'rules', 'security.md'), CONTENT_DRIFT, 'utf8');
    await writeFile(join(wtDrift, '.claude', 'rules', 'local.md'), CONTENT_EXTRA, 'utf8');
    await writeFile(join(wtDrift, 'CLAUDE.md'), CONTENT_DRIFT, 'utf8');

    // wt-missing: lacks .claude/rules directory entirely (missing_dir) and removes CLAUDE.md (missing_file)
    await rm(join(wtMissing, 'CLAUDE.md'));

    const snapshot = await scanRepository(mainDir, { probeListeners: false });
    const issues = snapshot.configParity.issues;

    assert.equal(issues.some((i) => i.worktreeLabel === 'wt-drift' && i.path === '.claude/rules/security.md' && i.status === 'content_drift'), true);
    assert.equal(issues.some((i) => i.worktreeLabel === 'wt-drift' && i.path === '.claude/rules/style.md' && i.status === 'missing_file'), true);
    assert.equal(issues.some((i) => i.worktreeLabel === 'wt-drift' && i.path === '.claude/rules/local.md' && i.status === 'extra_file'), true);
    assert.equal(issues.some((i) => i.worktreeLabel === 'wt-drift' && i.path === 'CLAUDE.md' && i.status === 'content_drift'), true);
    assert.equal(issues.some((i) => i.worktreeLabel === 'wt-missing' && i.path === '.claude/rules' && i.status === 'missing_dir'), true);
    assert.equal(issues.some((i) => i.worktreeLabel === 'wt-missing' && i.path === 'CLAUDE.md' && i.status === 'missing_file'), true);

    // Secret file inside .claude/rules must NEVER appear in configParity issues
    assert.equal(issues.some((i) => i.path.includes('.env.local')), false);
    assert.equal(snapshot.summary.configDriftCount, issues.length);

    // Zero content leak across JSON, CLI, and HTML outputs
    const serializedConfigOnly = [
      JSON.stringify(snapshot.configParity),
      formatConfigText(snapshot),
      formatHealthText(snapshot),
    ].join('\n');
    for (const secret of [CONTENT_MAIN, CONTENT_DRIFT, CONTENT_EXTRA, SECRET_IN_CLAUDE]) {
      assert.equal(serializedConfigOnly.includes(secret), false, `Config body "${secret}" must NEVER appear in configParity outputs`);
    }

    // Also verify .env secret inside .claude/rules never leaks anywhere in full snapshot/report
    const fullSerialized = [
      JSON.stringify(snapshot),
      renderHtmlReport(snapshot, { theme: 'light' }),
      renderHtmlReport(snapshot, { theme: 'dark' }),
    ].join('\n');
    assert.equal(fullSerialized.includes(SECRET_IN_CLAUDE), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('port-radar static parsers cover wrangler, package.json, vite/next/astro, docker-compose, and strict whitelisted .env ports with zero secret leaks', () => {
  // wrangler.toml & wrangler.jsonc
  const wranglerTomlPorts = parseWranglerPorts(`
    name = "worker"
    [dev]
    port = 8787 # local worker port
    [env.staging.dev]
    port = 8788
  `, 'wrangler.toml');
  assert.deepEqual(wranglerTomlPorts.map((p) => p.port), [8787, 8788]);

  const wranglerJsoncPorts = parseWranglerPorts(`{
    // comment
    "name": "worker",
    "dev": {
      "port": 8790,
    },
  }`, 'wrangler.jsonc');
  assert.deepEqual(wranglerJsoncPorts.map((p) => p.port), [8790]);

  // package.json scripts
  const pkgPorts = parsePackageJsonPorts(JSON.stringify({
    scripts: {
      dev: 'vite --port 5173',
      web: 'next dev -p 3000',
      api: 'PORT=4001 node server.mjs',
      typecheck: 'tsc -p tsconfig.json',
    },
  }));
  assert.deepEqual(pkgPorts.map((p) => p.port), [5173, 3000, 4001]);

  // vite.config.ts with nested proxy object before server.port
  const vitePorts = parseJsConfigPorts(`
    export default defineConfig({
      server: {
        proxy: {
          '/api': { target: 'http://localhost:9999', changeOrigin: true },
        },
        port: 5174,
      },
      preview: {
        port: Number(process.env.PREVIEW_PORT) || 4173,
      },
    });
  `, 'vite.config.ts');
  assert.deepEqual(vitePorts.map((p) => p.port), [5174, 4173]);

  // docker-compose.yml (short & long syntax)
  const composePorts = parseDockerComposePorts(`
services:
  web:
    ports:
      - "3000:3000"
      - 127.0.0.1:8080:80/tcp
      - "9090"
  db:
    ports:
      - target: 5432
        published: 5433
`, 'docker-compose.yml');
  assert.deepEqual(composePorts.map((p) => p.port), [3000, 8080, 5433]);

  // .env strict whitelist & zero secret leak
  const SECRET_TOKEN = 'SK_LIVE_DO_NOT_LEAK_99887766';
  const envPorts = parseEnvPortDeclarations(`
    # comments ignored
    STRIPE_SECRET_KEY=${SECRET_TOKEN}
    SECRET_PORT=9999
    DATABASE_URL=postgres://admin:${SECRET_TOKEN}@localhost:5432/db
    PORT=3000
    export DEV_PORT="8787" # inline comment
    VITE_PORT='5173'
    APP_PORT=${SECRET_TOKEN}
    SERVER_PORT=70000
    NEXT_PUBLIC_PORT=4200
  `, '.env.local');
  assert.deepEqual(envPorts.map((p) => p.port), [3000, 8787, 5173, 4200]);
  assert.equal(JSON.stringify(envPorts).includes(SECRET_TOKEN), false);
});

test('port-radar cross-platform listener parsers handle lsof, ss, and Windows netstat cleanly', () => {
  const lsofSample = [
    'p1234',
    'cnode',
    'n*:3000',
    'n127.0.0.1:3000',
    'p5678',
    'cworkerd',
    'n[::1]:8787',
  ].join('\n');
  assert.deepEqual(parseLsofListenOutput(lsofSample), [
    { port: 3000, pid: 1234, process: 'node' },
    { port: 8787, pid: 5678, process: 'workerd' },
  ]);

  const ssSample = [
    'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
    'LISTEN 0      511    127.0.0.1:3000     0.0.0.0:*         users:(("node",pid=4100,fd=20))',
    'LISTEN 0      128    [::1]:8787         [::]:*',
  ].join('\n');
  assert.deepEqual(parseSsListenOutput(ssSample), [
    { port: 3000, pid: 4100, process: 'node' },
    { port: 8787, pid: null, process: null },
  ]);

  const netstatSample = [
    'Active Connections',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       4512',
    '  TCP    127.0.0.1:3000         127.0.0.1:55100        ESTABLISHED     4512',
    '  TCP    [::1]:8787             [::]:0                 LISTENING       9012',
  ].join('\r\n');
  assert.deepEqual(parseNetstatWindowsOutput(netstatSample), [
    { port: 3000, pid: 4512, process: null },
    { port: 8787, pid: 9012, process: null },
  ]);
});

test('port-radar detects cross-worktree conflicts, matches injected listeners, degrades gracefully on probe errors, and passes zero-write oracle', async () => {
  const { root, mainDir } = await createBaseRepo('wr-ports-');
  const SECRET_ENV_VAL = 'ULTRA_SECRET_PORT_TEST_VALUE_554433';

  try {
    await writeFile(
      join(mainDir, 'package.json'),
      JSON.stringify({ name: 'app', scripts: { dev: 'vite --port 3000' } }),
      'utf8',
    );
    await writeFile(join(mainDir, 'wrangler.toml'), '[dev]\nport = 8787\n', 'utf8');
    await git(mainDir, ['add', 'package.json', 'wrangler.toml']);
    await git(mainDir, ['commit', '-m', 'add dev configs']);

    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/a', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/b', wtB]);

    await writeFile(join(wtA, '.env.local'), `API_SECRET=${SECRET_ENV_VAL}\nDEV_PORT=4100\n`, 'utf8');
    await writeFile(join(wtB, '.env.local'), `API_SECRET=${SECRET_ENV_VAL}\nDEV_PORT=4100\n`, 'utf8');

    const beforeMeta = await snapshotGitMetadata(join(mainDir, '.git'));
    await new Promise((r) => setTimeout(r, 25));

    const snap = await scanRepository(mainDir, {
      listenerProbe: async () => ({
        status: 'ok',
        tool: 'lsof',
        listeners: [
          { port: 3000, pid: 1111, process: 'node' },
          { port: 9999, pid: 2222, process: 'unrelated-daemon' },
        ],
      }),
    });

    const afterMeta = await snapshotGitMetadata(join(mainDir, '.git'));
    assert.deepEqual(afterMeta, beforeMeta);

    assert.equal(snap.summary.portConflictCount, 3); // 3000, 4100, 8787
    assert.equal(snap.summary.portInUseCount, 1); // only 3000 is declared & listening
    // Unrelated OS port 9999 must be filtered out of activeListeners
    assert.equal(snap.portRadar.activeListeners.some((l) => l.port === 9999), false);
    assert.equal(snap.portRadar.activeListeners.length, 1);
    assert.equal(snap.portRadar.activeListeners[0].port, 3000);

    const conflict3000 = snap.portRadar.conflicts.find((c) => c.port === 3000);
    assert.ok(conflict3000);
    assert.equal(conflict3000.inUse, true);
    assert.equal(conflict3000.listeners[0].process, 'node');

    const serialized = [
      JSON.stringify(snap),
      formatPortsText(snap),
      renderHtmlReport(snap, { theme: 'light' }),
    ].join('\n');
    assert.equal(serialized.includes(SECRET_ENV_VAL), false);

    // Graceful degradation when listener probe throws
    const degraded = await probeActiveListeners({
      listenerProbe: async () => {
        throw new Error('EACCES permission denied');
      },
    });
    assert.equal(degraded.status, 'unavailable');
    assert.match(degraded.reason, /EACCES/);
    assert.deepEqual(degraded.listeners, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('HTML report escapes XSS payloads inside v0.2.0 worktreeHealth, configParity, and portRadar sections', () => {
  const xss = '<script>alert("v02")</script>';
  const snapshot = {
    meta: {
      tool: 'worktreeradar',
      version: '0.2.0',
      scannedAt: '2026-12-14T00:00:00.000Z',
      durationMs: 10,
      cwd: '/tmp/repo',
      commonGitDir: '/tmp/repo/.git',
      defaultBase: { branch: 'main', ref: 'refs/heads/main', oid: 'abc' },
      gitVersion: { raw: 'git version 2.50.0', major: 2, minor: 50, patch: 0, supportsMergeTreeWriteTree: true },
      proximityLines: 3,
      maxDirtyFiles: 2000,
      truncatedWorktrees: [],
      singleWorktree: false,
    },
    worktrees: [],
    collisions: [],
    cleanFiles: [],
    mergeMatrix: { supported: true, status: 'ok', reason: null, pairs: [] },
    mergeOrder: [],
    envParity: { baselineLabel: 'main', issues: [] },
    worktreeHealth: {
      staleWorktrees: [{ label: xss, path: `/tmp/${xss}`, status: 'prunable', reason: xss }],
      orphanDirs: [{ relPath: `.claude/worktrees/${xss}`, path: `/tmp/${xss}`, kind: 'broken_git_pointer', reason: xss, topLevelEntryCount: 1 }],
      lockedWorktrees: [{ label: xss, path: `/tmp/${xss}`, lockReason: xss }],
      suggestedCommands: [{ command: `git worktree prune -- ${xss}`, description: xss, readOnly: true }],
      stats: { staleCount: 1, orphanDirCount: 1, lockedCount: 1, totalIssues: 2 },
    },
    configParity: {
      baselineLabel: 'main',
      issues: [{
        worktreeLabel: xss,
        path: `.claude/rules/${xss}.md`,
        status: 'content_drift',
        missingFiles: [],
        baselineHash: 'aaaaaaaaaa',
        targetHash: 'bbbbbbbbbb',
      }],
      stats: { missingDirCount: 0, missingFileCount: 0, extraFileCount: 0, contentDriftCount: 1, totalIssues: 1 },
    },
    portRadar: {
      probe: { status: 'unavailable', tool: 'lsof', reason: xss },
      declarations: [],
      conflicts: [{
        port: 3000,
        worktreeCount: 2,
        worktrees: [
          { worktreeLabel: xss, sources: [`package.json (${xss})`] },
          { worktreeLabel: 'wt-b', sources: ['wrangler.toml (dev.port)'] },
        ],
        inUse: true,
        listeners: [{ port: 3000, pid: 123, process: xss }],
      }],
      activeListeners: [],
      stats: { declarationCount: 2, uniquePortCount: 1, conflictCount: 1, inUsePortCount: 1 },
    },
    summary: {
      activeWorktreeCount: 2,
      lineOverlapCount: 0,
      fileCollisionCount: 0,
      predictedConflictPairCount: 0,
      envIssueCount: 0,
      worktreeHealthIssueCount: 2,
      configDriftCount: 1,
      portConflictCount: 1,
      portInUseCount: 1,
      hasBlockingRisk: false,
    },
  };

  for (const theme of ['light', 'dark']) {
    const html = renderHtmlReport(snapshot, { theme });
    assert.equal(/<script\b/i.test(html), false, 'Zero <script> tags allowed in HTML report');
    assert.equal(/https?:\/\//i.test(html), false, 'Zero external URLs allowed in HTML report');
    assert.equal(html.includes('&lt;script&gt;alert(&quot;v02&quot;)&lt;/script&gt;'), true);
  }
});

test('M1: intermediate symlink (.claude -> external /tmp dir) cannot escape worktree root in configParity, worktreeHealth, or portRadar', async () => {
  const { root, mainDir } = await createBaseRepo('wr-symlink-escape-');
  const outsideDir = await mkdtemp(join(tmpdir(), 'wr-outside-secret-'));
  const OUTSIDE_MARKER_FILE = 'OUTSIDE_HOST_CANARY_991827.md';
  const OUTSIDE_ORPHAN_DIR = 'OUTSIDE_ORPHAN_ESCAPE_445566';

  try {
    // Populate external directory outside the repository
    await mkdir(join(outsideDir, 'rules'), { recursive: true });
    await mkdir(join(outsideDir, 'worktrees', OUTSIDE_ORPHAN_DIR), { recursive: true });
    await writeFile(join(outsideDir, 'rules', OUTSIDE_MARKER_FILE), 'TOP_SECRET_OUTSIDE_CONTENT\n', 'utf8');
    await writeFile(join(outsideDir, 'settings.json'), '{"secret":"outside"}\n', 'utf8');
    await writeFile(join(outsideDir, 'wrangler.toml'), '[dev]\nport = 8765\n', 'utf8');

    const wtPeer = join(root, 'wt-peer');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/symlink', wtPeer]);

    // Create legitimate .claude/rules in mainDir
    await mkdir(join(mainDir, '.claude', 'rules'), { recursive: true });
    await writeFile(join(mainDir, '.claude', 'rules', 'legit.md'), 'legit rule\n', 'utf8');

    // In wtPeer, make intermediate directory `.claude` a symlink to outsideDir,
    // and also make a leaf symlink `wrangler.toml` pointing outside.
    await symlink(outsideDir, join(wtPeer, '.claude'), 'dir');
    await symlink(join(outsideDir, 'wrangler.toml'), join(wtPeer, 'wrangler.toml'), 'file');

    // Also verify resolveContainedPathNoSymlinks directly rejects intermediate symlinked paths
    const directCheck = await resolveContainedPathNoSymlinks(wtPeer, '.claude/rules');
    assert.equal(directCheck, null, 'Intermediate symlink segment `.claude` must be rejected');

    // Also test worktreeHealth when mainDir itself has a symlinked `.codex` pointing outside
    await symlink(outsideDir, join(mainDir, '.codex'), 'dir');

    const snapshot = await scanRepository(mainDir, { probeListeners: false });

    const serializedAll = [
      JSON.stringify(snapshot),
      formatScanText(snapshot),
      formatConfigText(snapshot),
      renderHtmlReport(snapshot, { theme: 'light' }),
      renderHtmlReport(snapshot, { theme: 'dark' }),
    ].join('\n');

    assert.equal(
      serializedAll.includes(OUTSIDE_MARKER_FILE),
      false,
      'Outside filename behind intermediate .claude symlink must NEVER leak into configParity, JSON, CLI, or HTML',
    );
    assert.equal(
      serializedAll.includes(OUTSIDE_ORPHAN_DIR),
      false,
      'Outside directory behind symlinked .codex container must NEVER appear in worktreeHealth',
    );
    assert.equal(
      snapshot.portRadar.declarations.some((d) => d.port === 8765),
      false,
      'Symlinked wrangler.toml outside worktree root must not be read by portRadar',
    );

    // Because wtPeer/.claude is a rejected symlink, `.claude/rules` must be treated as missing_dir
    assert.equal(
      snapshot.configParity.issues.some(
        (i) => i.worktreeLabel === 'wt-peer' && i.path === '.claude/rules' && i.status === 'missing_dir',
      ),
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test('m1: docker-compose parser supports env default interpolation and port ranges without false positives on container-only or expose', () => {
  const compose = `
services:
  app:
    expose:
      - "7777"
      - "7778:7778"
    ports:
      - "\${PORT:-3009}:3009"
      - "\${ALT_PORT-3010}:3010"
      - "\${HOST_IP:-127.0.0.1}:\${BIND_PORT:-3011}:3011/tcp"
      - "8000-8010:8000-8010"
      - "9090"
      - "\${UNBOUND_ONLY}:4000"
  worker:
    ports:
      - target: 6000
        published: "\${WORKER_PORT:-6001}"
      - target: 6100
        published: "6100-6105"
`;
  const parsed = parseDockerComposePorts(compose, 'docker-compose.yml');
  assert.deepEqual(parsed.map((p) => p.port), [3009, 3010, 3011, 8000, 6001, 6100]);
  assert.equal(parsed.find((p) => p.port === 8000)?.sourceDetail, 'ports (8000-8010)');
  assert.equal(parsed.find((p) => p.port === 6100)?.sourceDetail, 'ports.published (6100-6105)');
  assert.equal(parsed.some((p) => p.port === 7777 || p.port === 7778 || p.port === 9090 || p.port === 4000), false);
});

test('m2: package.json scripts parser handles quoted port arguments and trailing commas', () => {
  const pkg = JSON.stringify({
    scripts: {
      a: 'vite --port "3007"',
      b: "vite --port='3008'",
      c: 'next dev -p "3009", --hostname 0.0.0.0',
      d: "PORT='3010' node server.mjs",
      e: 'concurrently "vite --port 3011" "wrangler dev -p 3012"',
      f: 'tsc -p tsconfig.json',
    },
  });
  const parsed = parsePackageJsonPorts(pkg, 'package.json');
  assert.deepEqual(parsed.map((p) => p.port), [3007, 3008, 3009, 3010, 3011, 3012]);
});

test('m3: wrangler.toml parser supports dotted keys and multiline inline dev tables', () => {
  const toml = `
name = "demo-worker"
dev.port = 8787
env.preview.dev.port = 8788

[env.staging]
dev.port = 8789

[env.canary]
dev = {
  ip = "127.0.0.1", # keep local
  port = 8790,
}
`;
  const parsed = parseWranglerPorts(toml, 'wrangler.toml');
  assert.deepEqual(parsed, [
    { port: 8787, source: 'wrangler.toml', sourceDetail: 'dev.port' },
    { port: 8788, source: 'wrangler.toml', sourceDetail: 'env.preview.dev.port' },
    { port: 8789, source: 'wrangler.toml', sourceDetail: 'env.staging.dev.port' },
    { port: 8790, source: 'wrangler.toml', sourceDetail: 'env.canary.dev.port' },
  ]);

  const rootMultiline = `
dev = {
  local_protocol = "http",
  port = 8791,
}
`;
  assert.deepEqual(parseWranglerPorts(rootMultiline, 'wrangler.toml'), [
    { port: 8791, source: 'wrangler.toml', sourceDetail: 'dev.port' },
  ]);
});

test('m4: parseValidPortNumber and env port parser accept single-digit 1-65535 ports while rejecting 0 and leading zeros', () => {
  assert.equal(parseValidPortNumber('1'), 1);
  assert.equal(parseValidPortNumber('7'), 7);
  assert.equal(parseValidPortNumber('80'), 80);
  assert.equal(parseValidPortNumber('65535'), 65535);
  assert.equal(parseValidPortNumber('0'), null);
  assert.equal(parseValidPortNumber('080'), null);
  assert.equal(parseValidPortNumber('003000'), null);
  assert.equal(parseValidPortNumber('65536'), null);

  const envPorts = parseEnvPortDeclarations('PORT=7\nDEV_PORT=080\nAPP_PORT=1\n', '.env');
  assert.deepEqual(envPorts.map((p) => p.port), [7, 1]);
});

test('m5: configParity.truncated renders visible truncation warnings in CLI text and HTML reports', async () => {
  const { root, mainDir } = await createBaseRepo('wr-config-trunc-');
  try {
    await mkdir(join(mainDir, '.claude', 'rules'), { recursive: true });
    await writeFile(join(mainDir, '.claude', 'rules', 'a.md'), 'rule a\n', 'utf8');
    await writeFile(join(mainDir, '.claude', 'rules', 'b.md'), 'rule b\n', 'utf8');
    await writeFile(join(mainDir, '.claude', 'rules', 'c.md'), 'rule c\n', 'utf8');

    const wtPeer = join(root, 'wt-peer');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/trunc', wtPeer]);
    await mkdir(join(wtPeer, '.claude', 'rules'), { recursive: true });
    await writeFile(join(wtPeer, '.claude', 'rules', 'a.md'), 'rule a\n', 'utf8');
    await writeFile(join(wtPeer, '.claude', 'rules', 'b.md'), 'rule b\n', 'utf8');
    await writeFile(join(wtPeer, '.claude', 'rules', 'c.md'), 'rule c\n', 'utf8');

    // Limit to 1 file so truncation triggers even when the 1 scanned file is aligned (0 issues)
    const alignedTrunc = await scanRepository(mainDir, {
      probeListeners: false,
      maxConfigFiles: 1,
    });
    assert.equal(alignedTrunc.configParity.truncated, true);
    assert.equal(alignedTrunc.configParity.issues.length, 0);

    const cfgText = formatConfigText(alignedTrunc);
    assert.match(cfgText, /\[TRUNCATED\]/);
    assert.equal(cfgText.includes('ALIGNED'), false);

    const scanText = formatScanText(alignedTrunc);
    assert.match(scanText, /Warnings:/);
    assert.match(scanText, /AI config parity scan was truncated/);

    const htmlZeroIssues = renderHtmlReport(alignedTrunc, { theme: 'light' });
    assert.match(htmlZeroIssues, /Partial \(truncated\)/);
    assert.match(htmlZeroIssues, /Partial scan \(truncated\):/);

    // Also test truncated WITH drift issues present
    await writeFile(join(wtPeer, '.claude', 'rules', 'a.md'), 'rule a drifted\n', 'utf8');
    const driftedTrunc = await scanRepository(mainDir, {
      probeListeners: false,
      maxConfigFiles: 1,
    });
    assert.equal(driftedTrunc.configParity.truncated, true);
    assert.equal(driftedTrunc.configParity.issues.length > 0, true);

    assert.match(formatConfigText(driftedTrunc), /\[TRUNCATED\]/);
    const htmlWithIssues = renderHtmlReport(driftedTrunc, { theme: 'dark' });
    assert.match(htmlWithIssues, /partial \(truncated\)/);
    assert.match(htmlWithIssues, /Partial scan \(truncated\):/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
