import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  analyzeCollisions,
  DEFAULT_DIFF_MAX_BYTES,
  extractEnvKeyNames,
  extractGitSubcommand,
  formatEnvText,
  formatScanText,
  MAX_VIRTUAL_BLOB_BYTES,
  normalizeGitPath,
  parseGitVersion,
  parseUnifiedDiffU0,
  parseWorktreePorcelain,
  renderHtmlReport,
  scanRepository,
  toPosixPath,
  unquoteGitPath,
} from './helpers.mjs';
import { execGit, GitCommandError } from '../src/core/git.mjs';

async function git(cwd, args) {
  return execGit(args, { cwd, noOptionalLocks: false });
}

async function createBaseRepo(prefix = 'wr-test-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const mainDir = join(root, 'main');
  await mkdir(join(mainDir, 'src'), { recursive: true });
  await git(mainDir, ['init', '-b', 'main']);
  await git(mainDir, ['config', 'user.email', 'test@worktreeradar.local']);
  await git(mainDir, ['config', 'user.name', 'WorktreeRadar Test']);
  await git(mainDir, ['config', 'maintenance.auto', 'false']);
  await git(mainDir, ['config', 'gc.auto', '0']);
  await writeFile(join(mainDir, '.gitignore'), '.env\n.env.local\n.env.*\n', 'utf8');

  const lines = Array.from({ length: 40 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join('\n') + '\n';
  await writeFile(join(mainDir, 'src', 'app.ts'), lines, 'utf8');
  await writeFile(join(mainDir, 'src', 'utils.ts'), 'export const VERSION = 1;\n', 'utf8');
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

  // Snapshot .git/objects, .git/index, and .git/worktrees/*/index
  await walk(join(gitDir, 'objects'), 'objects');
  try {
    const idxStat = await stat(join(gitDir, 'index'));
    result.index = { size: idxStat.size, mtimeMs: idxStat.mtimeMs };
  } catch {
    // ignore if bare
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
    // ignore if no linked worktrees
  }

  return result;
}

test('parseGitVersion distinguishes Git >= 2.38 vs older versions across platforms', () => {
  assert.equal(parseGitVersion('git version 2.49.0').supportsMergeTreeWriteTree, true);
  assert.equal(parseGitVersion('git version 2.38.0 (Apple Git-143)').supportsMergeTreeWriteTree, true);
  assert.equal(parseGitVersion('git version 2.47.1.windows.1').supportsMergeTreeWriteTree, true);
  assert.equal(parseGitVersion('git version 3.0.0').supportsMergeTreeWriteTree, true);
  assert.equal(parseGitVersion('git version 2.37.9').supportsMergeTreeWriteTree, false);
  assert.equal(parseGitVersion('git version 2.25.1').supportsMergeTreeWriteTree, false);
});

test('parseWorktreePorcelain handles spaces, bare, detached, locked, and prunable entries', () => {
  const sample = [
    'worktree /tmp/repo with spaces/main',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /tmp/repo with spaces/wt detached',
    'HEAD 2222222222222222222222222222222222222222',
    'detached',
    'locked active agent session',
    '',
    'worktree /tmp/repo with spaces/wt gone',
    'HEAD 3333333333333333333333333333333333333333',
    'branch refs/heads/old',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\n');

  const entries = parseWorktreePorcelain(sample);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].branch, 'main');
  assert.equal(entries[0].rawPath, '/tmp/repo with spaces/main');
  assert.equal(entries[1].detached, true);
  assert.equal(entries[1].locked, true);
  assert.equal(entries[1].lockReason, 'active agent session');
  assert.equal(entries[2].prunable, true);
});

test('discovers real multi-worktree repo including spaces in path, detached HEAD, and locked worktree', async () => {
  const { root, mainDir } = await createBaseRepo('wr-disc-');
  try {
    const wtSpace = join(root, 'wt with space');
    const wtDetached = join(root, 'wt-detached');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/space-branch', wtSpace]);
    await git(mainDir, ['worktree', 'add', '--detach', wtDetached, 'HEAD']);
    await git(mainDir, ['worktree', 'lock', '--reason', 'agent-running', wtDetached]);

    const snapshot = await scanRepository(mainDir);
    assert.equal(snapshot.meta.singleWorktree, false);
    assert.equal(snapshot.summary.activeWorktreeCount, 3);
    assert.equal(snapshot.meta.defaultBase.branch, 'main');

    const spaceEntry = snapshot.worktrees.find((w) => w.label === 'wt with space');
    assert.ok(spaceEntry);
    assert.equal(spaceEntry.branch, 'feat/space-branch');

    const detachedEntry = snapshot.worktrees.find((w) => w.label === 'wt-detached');
    assert.ok(detachedEntry);
    assert.equal(detachedEntry.detached, true);
    assert.equal(detachedEntry.locked, true);
    assert.equal(detachedEntry.lockReason, 'agent-running');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('single-worktree repo enters silent mode with zero collisions and empty matrix', async () => {
  const { root, mainDir } = await createBaseRepo('wr-single-');
  try {
    await writeFile(join(mainDir, 'src', 'app.ts'), 'export const changed = true;\n', 'utf8');
    const snapshot = await scanRepository(mainDir);
    assert.equal(snapshot.meta.singleWorktree, true);
    assert.equal(snapshot.summary.activeWorktreeCount, 1);
    assert.equal(snapshot.collisions.length, 0);
    assert.equal(snapshot.mergeMatrix.status, 'single_worktree');
    assert.equal(snapshot.summary.hasBlockingRisk, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('classifies LINE_OVERLAP (including exact ±3 proximity boundary), FILE_COLLISION, and CLEAN accurately', async () => {
  const { root, mainDir } = await createBaseRepo('wr-prox-');
  try {
    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/a', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/b', wtB]);

    // Edit line 10 in wt-a, line 13 in wt-b (distance = 3 -> LINE_OVERLAP at default proximity 3)
    const baseLines = Array.from({ length: 40 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
    const linesA = [...baseLines];
    linesA[9] = 'export const line_10 = "from-A";';
    await writeFile(join(wtA, 'src', 'app.ts'), linesA.join('\n') + '\n', 'utf8');

    const linesB = [...baseLines];
    linesB[12] = 'export const line_13 = "from-B";';
    await writeFile(join(wtB, 'src', 'app.ts'), linesB.join('\n') + '\n', 'utf8');

    // Clean disjoint file in wt-a only
    await writeFile(join(wtA, 'src', 'solo.ts'), 'export const solo = 1;\n', 'utf8');

    const snapProx3 = await scanRepository(mainDir, { proximityLines: 3 });
    const appCol3 = snapProx3.collisions.find((c) => c.filePath === 'src/app.ts');
    assert.ok(appCol3);
    assert.equal(appCol3.severity, 'LINE_OVERLAP');
    assert.equal(snapProx3.cleanFiles.some((f) => f.filePath === 'src/solo.ts' && f.severity === 'CLEAN'), true);

    // At proximityLines: 2, distance 3 becomes FILE_COLLISION
    const snapProx2 = await scanRepository(mainDir, { proximityLines: 2 });
    const appCol2 = snapProx2.collisions.find((c) => c.filePath === 'src/app.ts');
    assert.ok(appCol2);
    assert.equal(appCol2.severity, 'FILE_COLLISION');

    // Move wt-b edit to line 35 (distance 25) -> FILE_COLLISION even at default proximity 3
    const linesBFar = [...baseLines];
    linesBFar[34] = 'export const line_35 = "from-B-far";';
    await writeFile(join(wtB, 'src', 'app.ts'), linesBFar.join('\n') + '\n', 'utf8');
    const snapFar = await scanRepository(mainDir);
    assert.equal(snapFar.collisions.find((c) => c.filePath === 'src/app.ts').severity, 'FILE_COLLISION');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('merge-tree predicts committed AND uncommitted conflicts with ZERO bytes written to .git/objects or .git/index', async () => {
  const { root, mainDir } = await createBaseRepo('wr-zerowrite-');
  try {
    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    const wtC = join(root, 'wt-c');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/a', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/b', wtB]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/c', wtC]);

    // Committed conflict on src/utils.ts between wt-a and wt-b
    await writeFile(join(wtA, 'src', 'utils.ts'), 'export const VERSION = 2;\n', 'utf8');
    await git(wtA, ['commit', '-am', 'bump version to 2']);

    await writeFile(join(wtB, 'src', 'utils.ts'), 'export const VERSION = 3;\n', 'utf8');
    await git(wtB, ['commit', '-am', 'bump version to 3']);

    // Uncommitted conflict on src/app.ts line 5 between wt-a (unstaged) and wt-b (staged)
    const baseLines = Array.from({ length: 40 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
    const linesA = [...baseLines];
    linesA[4] = 'export const line_5 = "uncommitted-A";';
    await writeFile(join(wtA, 'src', 'app.ts'), linesA.join('\n') + '\n', 'utf8');

    const linesB = [...baseLines];
    linesB[4] = 'export const line_5 = "staged-B";';
    await writeFile(join(wtB, 'src', 'app.ts'), linesB.join('\n') + '\n', 'utf8');
    await git(wtB, ['add', 'src/app.ts']);

    // Clean committed change on wt-c (disjoint file -> should rank #1 in mergeOrder!)
    await writeFile(join(wtC, 'src', 'feature-c.ts'), 'export const c = true;\n', 'utf8');
    await git(wtC, ['add', 'src/feature-c.ts']);
    await git(wtC, ['commit', '-m', 'add feature c']);

    // Snapshot .git/objects and .git/index BEFORE scan
    const gitDir = join(mainDir, '.git');
    const beforeMeta = await snapshotGitMetadata(gitDir);
    await new Promise((r) => setTimeout(r, 30));

    const snapshot = await scanRepository(mainDir);

    // Snapshot .git/objects and .git/index AFTER scan and assert ZERO changes
    const afterMeta = await snapshotGitMetadata(gitDir);
    assert.deepEqual(afterMeta, beforeMeta, '.git/objects and .git/index must not change by even 1 byte or mtimeMs');

    // Verify both committed (src/utils.ts) and uncommitted (src/app.ts) conflicts were detected
    const abPair = snapshot.mergeMatrix.pairs.find(
      (p) => (p.worktreeALabel === 'wt-a' && p.worktreeBLabel === 'wt-b')
        || (p.worktreeALabel === 'wt-b' && p.worktreeBLabel === 'wt-a'),
    );
    assert.ok(abPair);
    assert.equal(abPair.status, 'conflict');
    assert.deepEqual(abPair.conflicts, ['src/app.ts', 'src/utils.ts']);
    assert.equal(abPair.includesUncommittedA, true);
    assert.equal(abPair.includesUncommittedB, true);

    // Verify clean pair with wt-c and mergeOrder placing wt-c first
    const acPair = snapshot.mergeMatrix.pairs.find(
      (p) => (p.worktreeALabel === 'wt-a' && p.worktreeBLabel === 'wt-c')
        || (p.worktreeALabel === 'wt-c' && p.worktreeBLabel === 'wt-a'),
    );
    assert.equal(acPair.status, 'clean');
    assert.equal(snapshot.mergeOrder[0].label, 'wt-c');
    assert.equal(snapshot.mergeOrder[0].safeFirst, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('merge-tree detects orphan worktree with no common ancestor cleanly', async () => {
  const { root, mainDir } = await createBaseRepo('wr-orphan-');
  try {
    const wtOrphan = join(root, 'wt-orphan');
    await git(mainDir, ['worktree', 'add', '--orphan', '-b', 'docs-orphan', wtOrphan]);
    await writeFile(join(wtOrphan, 'README.md'), '# orphan\n', 'utf8');
    await git(wtOrphan, ['add', 'README.md']);
    await git(wtOrphan, ['commit', '-m', 'orphan root']);

    const snapshot = await scanRepository(mainDir);
    assert.equal(snapshot.mergeMatrix.pairs.length, 1);
    assert.equal(snapshot.mergeMatrix.pairs[0].status, 'no_common_ancestor');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('env-parity detects missing_file, missing_keys, extra_keys AND strictly leaks ZERO secret values across JSON, CLI, and HTML', async () => {
  const { root, mainDir } = await createBaseRepo('wr-envsec-');
  const SECRET_A = 'SUPER_SECRET_TOKEN_99999';
  const SECRET_B = 'LIVE_STRIPE_KEY_DO_NOT_LEAK_77777';
  const SECRET_C = 'EXTRA_WT_SECRET_VAL_88888';

  try {
    await writeFile(
      join(mainDir, '.env.local'),
      [
        '# comment line',
        `DATABASE_URL=${SECRET_A}`,
        `export STRIPE_SECRET_KEY="${SECRET_B}"`,
        'REDIS_URL=redis://127.0.0.1:6379',
      ].join('\n') + '\n',
      'utf8',
    );

    const wtDrift = join(root, 'wt-drift');
    const wtMissing = join(root, 'wt-missing');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/drift', wtDrift]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/missing', wtMissing]);

    await writeFile(
      join(wtDrift, '.env.local'),
      [
        `DATABASE_URL=${SECRET_A}`,
        `LOCAL_OVERRIDE=${SECRET_C}`,
      ].join('\n') + '\n',
      'utf8',
    );

    const snapshot = await scanRepository(mainDir);
    assert.equal(snapshot.envParity.issues.length, 2);

    const driftIssue = snapshot.envParity.issues.find((i) => i.worktreeLabel === 'wt-drift');
    assert.equal(driftIssue.status, 'key_drift');
    assert.deepEqual(driftIssue.missingKeys, ['REDIS_URL', 'STRIPE_SECRET_KEY']);
    assert.deepEqual(driftIssue.extraKeys, ['LOCAL_OVERRIDE']);

    const missingIssue = snapshot.envParity.issues.find((i) => i.worktreeLabel === 'wt-missing');
    assert.equal(missingIssue.status, 'missing_file');
    assert.deepEqual(missingIssue.missingKeys, ['DATABASE_URL', 'REDIS_URL', 'STRIPE_SECRET_KEY']);

    // SECURITY RED LINE: none of the secret values may appear in JSON, CLI text, or HTML report
    const serializedAll = [
      JSON.stringify(snapshot),
      formatScanText(snapshot),
      formatEnvText(snapshot),
      renderHtmlReport(snapshot, { theme: 'light' }),
      renderHtmlReport(snapshot, { theme: 'dark' }),
    ].join('\n');

    for (const secret of [SECRET_A, SECRET_B, SECRET_C]) {
      assert.equal(serializedAll.includes(secret), false, `Secret "${secret}" must NEVER appear in any output`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Git < 2.38 gracefully degrades merge-tree while preserving collision and .env parity results', async () => {
  const { root, mainDir } = await createBaseRepo('wr-oldgit-');
  try {
    await writeFile(join(mainDir, '.env.local'), 'API_KEY=placeholder\n', 'utf8');
    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/a', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/b', wtB]);

    await writeFile(join(wtA, 'src', 'utils.ts'), 'export const VERSION = 10;\n', 'utf8');
    await writeFile(join(wtB, 'src', 'utils.ts'), 'export const VERSION = 20;\n', 'utf8');

    const snapshot = await scanRepository(mainDir, { gitVersionOverride: 'git version 2.35.1' });
    assert.equal(snapshot.mergeMatrix.supported, false);
    assert.equal(snapshot.mergeMatrix.status, 'unsupported_git_version');
    assert.match(snapshot.mergeMatrix.reason, /2\.38/);
    assert.equal(snapshot.collisions.length, 1);
    assert.equal(snapshot.collisions[0].severity, 'LINE_OVERLAP');
    assert.equal(snapshot.envParity.issues.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('circuit breaker marks truncated: true when dirty file count exceeds maxDirtyFiles', async () => {
  const { root, mainDir } = await createBaseRepo('wr-cb-');
  try {
    const wtA = join(root, 'wt-a');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/many', wtA]);
    for (let i = 0; i < 6; i += 1) {
      await writeFile(join(wtA, 'src', `extra-${i}.ts`), `export const n = ${i};\n`, 'utf8');
    }

    const snapshot = await scanRepository(mainDir, { maxDirtyFiles: 3 });
    assert.equal(snapshot.meta.truncatedWorktrees.length, 1);
    assert.equal(snapshot.meta.truncatedWorktrees[0].label, 'wt-a');
    const wtEntry = snapshot.worktrees.find((w) => w.label === 'wt-a');
    assert.equal(wtEntry.truncated, true);
    assert.match(wtEntry.truncationReason, /exceeded limit \(3\)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('HTML report escapes malicious branch names, file paths, and hunk previews with zero <script> tags', () => {
  const xssPayload = '<script>alert("xss")</script>';
  const syntheticSnapshot = {
    meta: {
      tool: 'worktreeradar',
      version: '0.1.0',
      scannedAt: '2026-12-10T00:00:00.000Z',
      durationMs: 12,
      cwd: `/tmp/${xssPayload}`,
      commonGitDir: '/tmp/.git',
      defaultBase: { branch: `main-${xssPayload}`, ref: 'refs/heads/main', oid: 'abc' },
      gitVersion: { raw: 'git version 2.49.0', major: 2, minor: 49, patch: 0, supportsMergeTreeWriteTree: true },
      proximityLines: 3,
      maxDirtyFiles: 2000,
      truncatedWorktrees: [],
      singleWorktree: false,
    },
    worktrees: [
      { id: 'wt-0', label: `wt-${xssPayload}`, path: `/tmp/${xssPayload}`, branch: `feat/${xssPayload}`, isMain: true, active: true, hasUncommittedChanges: true, dirtyFileCount: 1, touchedFileCount: 1 },
    ],
    collisions: [
      {
        filePath: `src/${xssPayload}.ts`,
        severity: 'LINE_OVERLAP',
        worktreeCount: 2,
        sides: [],
        pairs: [{
          worktreeA: 'wt-0',
          worktreeALabel: `wt-${xssPayload}`,
          branchA: `feat/${xssPayload}`,
          worktreeB: 'wt-1',
          worktreeBLabel: 'wt-b',
          branchB: 'feat/b',
          severity: 'LINE_OVERLAP',
          summary: `overlap in ${xssPayload}`,
          overlapPairs: [{
            rangeA: { startLine: 1, endLine: 2 },
            rangeB: { startLine: 1, endLine: 2 },
            distance: 0,
            sourceA: 'unstaged',
            sourceB: 'unstaged',
            previewA: `+${xssPayload}`,
            previewB: `+${xssPayload}`,
          }],
        }],
        summary: `overlap in ${xssPayload}`,
      },
    ],
    cleanFiles: [],
    mergeMatrix: {
      supported: true,
      status: 'ok',
      reason: null,
      pairs: [{
        worktreeA: 'wt-0',
        worktreeALabel: `wt-${xssPayload}`,
        worktreeB: 'wt-1',
        worktreeBLabel: 'wt-b',
        status: 'conflict',
        conflicts: [`src/${xssPayload}.ts`],
        includesUncommittedA: true,
        includesUncommittedB: false,
        error: null,
      }],
    },
    mergeOrder: [{ rank: 1, label: `wt-${xssPayload}`, branch: `feat/${xssPayload}`, reason: xssPayload }],
    envParity: {
      baselineLabel: 'main',
      issues: [{ worktreeLabel: `wt-${xssPayload}`, file: `.env.${xssPayload}`, status: 'key_drift', missingKeys: ['KEY_A'], extraKeys: [] }],
    },
    summary: {
      activeWorktreeCount: 2,
      lineOverlapCount: 1,
      fileCollisionCount: 0,
      predictedConflictPairCount: 1,
      envIssueCount: 1,
      hasBlockingRisk: true,
    },
  };

  for (const theme of ['light', 'dark']) {
    const html = renderHtmlReport(syntheticSnapshot, { theme, title: `Radar ${xssPayload}` });
    assert.equal(/<script\b/i.test(html), false, 'HTML report must contain zero <script> tags');
    assert.equal(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), true);
    assert.equal(/https?:\/\//i.test(html), false, 'HTML report must have zero external URLs');
  }
});

test('parseUnifiedDiffU0 handles pure insertions, pure deletions, and multi-hunk offsets accurately', () => {
  const diff = [
    'diff --git a/src/sample.ts b/src/sample.ts',
    '--- a/src/sample.ts',
    '+++ b/src/sample.ts',
    '@@ -5,0 +6,3 @@',
    '+const a = 1;',
    '+const b = 2;',
    '+const c = 3;',
    '@@ -20,2 +23,0 @@',
    '-old1',
    '-old2',
  ].join('\n');

  const files = parseUnifiedDiffU0(diff, 'unstaged');
  assert.equal(files.size, 1);
  const entry = files.get('src/sample.ts');
  assert.equal(entry.hunks.length, 2);
  assert.deepEqual(
    { startLine: entry.hunks[0].startLine, endLine: entry.hunks[0].endLine, oldStart: entry.hunks[0].oldStart },
    { startLine: 6, endLine: 8, oldStart: 5 },
  );
  assert.deepEqual(
    { startLine: entry.hunks[1].startLine, endLine: entry.hunks[1].endLine, oldStart: entry.hunks[1].oldStart, oldEnd: entry.hunks[1].oldEnd },
    { startLine: 23, endLine: 23, oldStart: 20, oldEnd: 21 },
  );
});

test('extractEnvKeyNames parses export prefixes and ignores comments, blank lines, and invalid lines', () => {
  const keys = extractEnvKeyNames(`
    # comment
    export FOO_BAR=secret123
    BAZ_1 = "quoted=value"
    not valid line
    =missing_name
    FOO_BAR=duplicate
  `);
  assert.deepEqual(keys, ['BAZ_1', 'FOO_BAR']);
});

test('analyzeCollisions flags two untracked files with the same path as LINE_OVERLAP', () => {
  const scans = [
    {
      worktreeId: 'wt-1',
      worktreeLabel: 'wt-a',
      worktreePath: '/tmp/a',
      branch: 'feat/a',
      head: 'aaa',
      files: [{
        path: 'src/new.ts',
        binary: false,
        added: true,
        deleted: false,
        sources: ['untracked'],
        changeKind: 'untracked',
        hunks: [{ oldStart: 0, oldCount: 0, oldEnd: 0, startLine: 1, endLine: 5, source: 'untracked', preview: '+a' }],
      }],
    },
    {
      worktreeId: 'wt-2',
      worktreeLabel: 'wt-b',
      worktreePath: '/tmp/b',
      branch: 'feat/b',
      head: 'bbb',
      files: [{
        path: 'src/new.ts',
        binary: false,
        added: true,
        deleted: false,
        sources: ['untracked'],
        changeKind: 'untracked',
        hunks: [{ oldStart: 0, oldCount: 0, oldEnd: 0, startLine: 1, endLine: 4, source: 'untracked', preview: '+b' }],
      }],
    },
  ];
  const res = analyzeCollisions(scans);
  assert.equal(res.collisions.length, 1);
  assert.equal(res.collisions[0].severity, 'LINE_OVERLAP');
});

test('diff-hunks excludes secret files (.env, .pem) and safely marks binary untracked files without reading bytes', async () => {
  const { root, mainDir } = await createBaseRepo('wr-binsec-');
  try {
    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/a', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/b', wtB]);

    // Untracked secret .pem and .dev.vars files in both worktrees must NOT enter collisions or previews
    await writeFile(join(wtA, 'private.pem'), '-----BEGIN PRIVATE KEY-----\nTOP_SECRET_PEM_111\n', 'utf8');
    await writeFile(join(wtB, 'private.pem'), '-----BEGIN PRIVATE KEY-----\nTOP_SECRET_PEM_222\n', 'utf8');

    // Untracked binary file in both worktrees should flag binary collision with empty preview
    const binA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
    const binB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x09, 0x08, 0x07]);
    await writeFile(join(wtA, 'logo.bin'), binA);
    await writeFile(join(wtB, 'logo.bin'), binB);

    const snapshot = await scanRepository(mainDir);
    const json = JSON.stringify(snapshot);
    assert.equal(json.includes('TOP_SECRET_PEM_111'), false);
    assert.equal(json.includes('TOP_SECRET_PEM_222'), false);
    assert.equal(snapshot.collisions.some((c) => c.filePath === 'private.pem'), false);

    const binCol = snapshot.collisions.find((c) => c.filePath === 'logo.bin');
    assert.ok(binCol);
    assert.equal(binCol.severity, 'LINE_OVERLAP');
    assert.equal(binCol.sides.every((s) => s.binary === true), true);
    assert.equal(binCol.pairs[0].overlapPairs[0].previewA, '');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('createLatestWinsScanner aborts stale scans and returns only the newest snapshot', async () => {
  const { createLatestWinsScanner } = await import('../src/core/scanner.mjs');
  let callIndex = 0;
  const fakeScan = async (_cwd, { signal }) => {
    callIndex += 1;
    const myId = callIndex;
    await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(resolvePromise, myId === 1 ? 80 : 10);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        const err = new Error('aborted');
        err.name = 'AbortError';
        rejectPromise(err);
      }, { once: true });
    });
    return { id: myId };
  };

  const coord = createLatestWinsScanner(fakeScan);
  const p1 = coord.scan('/tmp/repo');
  const p2 = coord.scan('/tmp/repo');
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.stale, true);
  assert.equal(r1.snapshot, null);
  assert.equal(r2.stale, false);
  assert.deepEqual(r2.snapshot, { id: 2 });
});

test('merge-tree handles deleted files in dirty worktrees with zero writes to real .git/', async () => {
  const { root, mainDir } = await createBaseRepo('wr-del-');
  try {
    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/del', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/edit', wtB]);

    // wtA deletes src/utils.ts uncommitted, wtB modifies src/utils.ts uncommitted -> modify/delete conflict!
    await rm(join(wtA, 'src', 'utils.ts'));
    await writeFile(join(wtB, 'src', 'utils.ts'), 'export const VERSION = 99;\n', 'utf8');

    const beforeMeta = await snapshotGitMetadata(join(mainDir, '.git'));
    await new Promise((r) => setTimeout(r, 25));
    const snapshot = await scanRepository(mainDir);
    const afterMeta = await snapshotGitMetadata(join(mainDir, '.git'));
    assert.deepEqual(afterMeta, beforeMeta);

    const pair = snapshot.mergeMatrix.pairs.find(
      (p) => (p.worktreeALabel === 'wt-a' && p.worktreeBLabel === 'wt-b')
        || (p.worktreeALabel === 'wt-b' && p.worktreeBLabel === 'wt-a'),
    );
    assert.ok(pair);
    assert.equal(pair.status, 'conflict');
    assert.deepEqual(pair.conflicts, ['src/utils.ts']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('C1: staged git mv + edit matches real git merge-tree oracle without leaking old path', async () => {
  const { root, mainDir } = await createBaseRepo('wr-c1-rename-');
  try {
    await writeFile(join(mainDir, 'src', 'old.ts'), 'export const x = 1;\nexport const y = 2;\n', 'utf8');
    await git(mainDir, ['add', 'src/old.ts']);
    await git(mainDir, ['commit', '-m', 'add old.ts']);

    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/a', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/b', wtB]);

    await git(wtA, ['mv', 'src/old.ts', 'src/new.ts']);
    await writeFile(join(wtA, 'src', 'new.ts'), 'export const x = 100;\nexport const y = 2;\n', 'utf8');
    await git(wtA, ['add', 'src/new.ts']);

    await git(wtB, ['mv', 'src/old.ts', 'src/new.ts']);
    await writeFile(join(wtB, 'src', 'new.ts'), 'export const x = 200;\nexport const y = 2;\n', 'utf8');
    await git(wtB, ['add', 'src/new.ts']);

    const beforeMeta = await snapshotGitMetadata(join(mainDir, '.git'));
    await new Promise((r) => setTimeout(r, 25));
    const snapshot = await scanRepository(mainDir);
    const afterMeta = await snapshotGitMetadata(join(mainDir, '.git'));
    assert.deepEqual(afterMeta, beforeMeta);

    const predicted = snapshot.mergeMatrix.pairs.find(
      (p) => (p.worktreeALabel === 'wt-a' && p.worktreeBLabel === 'wt-b')
        || (p.worktreeALabel === 'wt-b' && p.worktreeALabel === 'wt-a')
        || (p.worktreeALabel === 'wt-b' && p.worktreeBLabel === 'wt-a'),
    );
    assert.ok(predicted);
    assert.equal(predicted.status, 'conflict');
    assert.deepEqual(predicted.conflicts, ['src/new.ts']);

    // Oracle check: commit both sides and run real git merge-tree --write-tree --name-only
    await git(wtA, ['commit', '-m', 'rename a']);
    await git(wtB, ['commit', '-m', 'rename b']);
    const oracle = await execGit(['merge-tree', '--write-tree', '--name-only', 'feat/a', 'feat/b'], {
      cwd: mainDir,
      allowExitCodes: [0, 1],
    });
    assert.equal(oracle.exitCode, 1);
    assert.match(oracle.stdout, /src\/new\.ts/);
    assert.equal(oracle.stdout.includes('src/old.ts'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('C1/L2: staged pure rename-only vs peer deletion matches real git merge-tree oracle', async () => {
  const { root, mainDir } = await createBaseRepo('wr-l2-rename-only-');
  try {
    await writeFile(join(mainDir, 'src', 'only.ts'), 'export const only = 1;\n', 'utf8');
    await git(mainDir, ['add', 'src/only.ts']);
    await git(mainDir, ['commit', '-m', 'add only.ts']);

    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/a', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/b', wtB]);

    // wt-a performs staged rename-only; wt-b deletes src/only.ts
    await git(wtA, ['mv', 'src/only.ts', 'src/moved.ts']);
    await rm(join(wtB, 'src', 'only.ts'));

    const snapshot = await scanRepository(mainDir);
    const predicted = snapshot.mergeMatrix.pairs.find(
      (p) => (p.worktreeALabel === 'wt-a' && p.worktreeBLabel === 'wt-b')
        || (p.worktreeALabel === 'wt-b' && p.worktreeBLabel === 'wt-a'),
    );
    assert.ok(predicted);
    assert.equal(predicted.status, 'conflict');

    // Oracle check
    await git(wtA, ['commit', '-m', 'rename only']);
    await git(wtB, ['add', '-A']);
    await git(wtB, ['commit', '-m', 'delete only']);
    const oracle = await execGit(['merge-tree', '--write-tree', '--name-only', 'feat/a', 'feat/b'], {
      cwd: mainDir,
      allowExitCodes: [0, 1],
    });
    assert.equal(oracle.exitCode, 1);
    assert.equal(predicted.status, 'conflict');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('C2/L1/L3: streaming diff cap degrades gracefully to file-level collision without maxBuffer crash and reports true subcommand', async () => {
  assert.equal(DEFAULT_DIFF_MAX_BYTES, 16 * 1024 * 1024);
  assert.equal(MAX_VIRTUAL_BLOB_BYTES, 16 * 1024 * 1024);

  // L1: extractGitSubcommand skips global flags and GitCommandError preserves code & real subcommand
  assert.equal(extractGitSubcommand(['-c', 'core.quotepath=false', '--no-optional-locks', 'diff', '-U0']), 'diff');
  assert.equal(extractGitSubcommand(['-C', '/tmp', 'status', '--porcelain=v1']), 'status');

  const { root, mainDir } = await createBaseRepo('wr-c2-bigdiff-');
  try {
    // Verify GitCommandError message reports the actual subcommand rather than "-c"
    await assert.rejects(
      () => execGit(['-c', 'core.quotepath=false', 'rev-parse', '--verify', 'definitely-missing-ref-xyz'], { cwd: mainDir }),
      (err) => {
        assert.equal(err instanceof GitCommandError, true);
        assert.match(err.message, /git rev-parse failed/);
        assert.equal(err.message.includes('git -c failed'), false);
        assert.notEqual(err.code, undefined);
        return true;
      },
    );

    const bigA = Array.from({ length: 4000 }, (_, i) => `const base_line_${i} = "${'a'.repeat(32)}";`).join('\n') + '\n';
    await writeFile(join(mainDir, 'src', 'big.ts'), bigA, 'utf8');
    await git(mainDir, ['add', 'src/big.ts']);
    await git(mainDir, ['commit', '-m', 'add big.ts']);

    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/a', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/b', wtB]);

    // Rewrite every line in wt-a (~300 KB diff) and modify a single line in wt-b
    const rewriteA = Array.from({ length: 4000 }, (_, i) => `const edit_a_${i} = "${'b'.repeat(32)}";`).join('\n') + '\n';
    await writeFile(join(wtA, 'src', 'big.ts'), rewriteA, 'utf8');
    await writeFile(join(wtB, 'src', 'big.ts'), bigA.replace('base_line_0', 'edit_b_0'), 'utf8');

    // Enforce tight streaming cap (32 KiB) to trigger bounded truncation deterministically
    const snapshot = await scanRepository(mainDir, { maxDiffBytes: 32 * 1024 });
    const wtAEntry = snapshot.worktrees.find((w) => w.label === 'wt-a');
    assert.ok(wtAEntry);
    assert.equal(wtAEntry.scanError, null);
    assert.equal(wtAEntry.diffTruncated, true);
    assert.equal(wtAEntry.truncated, true);
    assert.match(wtAEntry.truncationReason, /diff exceeded \d+B output cap/);

    // File collision must still be preserved via --name-only -z fallback!
    const col = snapshot.collisions.find((c) => c.filePath === 'src/big.ts');
    assert.ok(col, 'src/big.ts must still be reported as a collision after diff truncation');
    assert.equal(col.severity, 'FILE_COLLISION');
    assert.equal(col.sides.some((s) => s.worktreeLabel === 'wt-a' && s.diffTruncated === true), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('C2: per-worktree failure is isolated with scanError without crashing healthy worktrees', async () => {
  const { root, mainDir } = await createBaseRepo('wr-c2-isolate-');
  try {
    const wtGood = join(root, 'wt-good');
    const wtBad = join(root, 'wt-bad');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/good', wtGood]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/bad', wtBad]);

    await writeFile(join(mainDir, 'src', 'utils.ts'), 'export const VERSION = 10;\n', 'utf8');
    await writeFile(join(wtGood, 'src', 'utils.ts'), 'export const VERSION = 20;\n', 'utf8');

    // Corrupt wt-bad's .git pointer file so git status inside wt-bad fails
    // Remove first because Git for Windows sets the Hidden attribute on .git files (writeFile EPERM)
    await rm(join(wtBad, '.git'), { force: true });
    await writeFile(join(wtBad, '.git'), 'gitdir: /nonexistent/broken/gitdir\n', 'utf8');

    const snapshot = await scanRepository(mainDir);
    const badEntry = snapshot.worktrees.find((w) => w.label === 'wt-bad');
    assert.ok(badEntry);
    assert.ok(badEntry.scanError, 'corrupted worktree must record scanError');

    // Healthy collision between main and wt-good must still be detected!
    const col = snapshot.collisions.find((c) => c.filePath === 'src/utils.ts');
    assert.ok(col);
    assert.equal(col.severity, 'LINE_OVERLAP');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M1: unquoteGitPath decodes C escapes & UTF-8 octals, normalizeGitPath preserves POSIX backslashes', () => {
  assert.equal(unquoteGitPath('"src/ta\\tb.ts"'), 'src/ta\tb.ts');
  assert.equal(unquoteGitPath('"src/say\\"hi.ts"'), 'src/say"hi.ts');
  assert.equal(unquoteGitPath('"src/new\\nline.ts"'), 'src/new\nline.ts');
  assert.equal(unquoteGitPath('"src/back\\\\slash.ts"'), 'src/back\\slash.ts');
  // UTF-8 octal for "中文.ts"
  assert.equal(unquoteGitPath('"src/\\344\\270\\255\\346\\226\\207.ts"'), 'src/中文.ts');

  assert.equal(normalizeGitPath('./src/back\\slash.ts'), 'src/back\\slash.ts');
  assert.equal(toPosixPath('src\\win\\file.ts', '\\'), 'src/win/file.ts');
  assert.equal(toPosixPath('src/posix\\name.ts', '/'), 'src/posix\\name.ts');
});

test('M1: special filenames (TAB, quote, newline, backslash) align identically across collisions and mergeMatrix', {
  skip: process.platform === 'win32',
}, async () => {
  const { root, mainDir } = await createBaseRepo('wr-m1-paths-');
  const trickyNames = ['ta\tb.ts', 'say"hi.ts', 'new\nline.ts', 'back\\slash.ts'];
  try {
    for (const name of trickyNames) {
      await writeFile(join(mainDir, 'src', name), 'line1\nline2\nline3\n', 'utf8');
    }
    await git(mainDir, ['add', '.']);
    await git(mainDir, ['commit', '-m', 'add tricky files']);

    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/a', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/b', wtB]);

    for (const name of trickyNames) {
      await writeFile(join(wtA, 'src', name), 'line1\nfromA\nline3\n', 'utf8');
      await writeFile(join(wtB, 'src', name), 'line1\nfromB\nline3\n', 'utf8');
    }

    const snapshot = await scanRepository(mainDir);
    const pair = snapshot.mergeMatrix.pairs.find(
      (p) => (p.worktreeALabel === 'wt-a' && p.worktreeBLabel === 'wt-b')
        || (p.worktreeALabel === 'wt-b' && p.worktreeBLabel === 'wt-a'),
    );
    assert.ok(pair);
    assert.equal(pair.status, 'conflict');

    for (const name of trickyNames) {
      const expected = `src/${name}`;
      const col = snapshot.collisions.find((c) => c.filePath === expected);
      assert.ok(col, `collisions must contain exact path ${JSON.stringify(expected)}`);
      assert.equal(col.severity, 'LINE_OVERLAP');
      assert.equal(
        pair.conflicts.includes(expected),
        true,
        `mergeMatrix conflicts must contain exact path ${JSON.stringify(expected)}`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M2: symlink typechange predicts conflict matching real git merge-tree oracle with zero writes to .git/', {
  skip: process.platform === 'win32',
}, async () => {
  const { root, mainDir } = await createBaseRepo('wr-m2-symlink-');
  try {
    await writeFile(join(mainDir, 'src', 'target.ts'), 'export const target = 1;\n', 'utf8');
    await writeFile(join(mainDir, 'src', 'link.ts'), 'export const link = 1;\n', 'utf8');
    await git(mainDir, ['add', '.']);
    await git(mainDir, ['commit', '-m', 'add link.ts']);

    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/a', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/b', wtB]);

    // wt-a replaces regular file with symlink (uncommitted); wt-b edits regular file (uncommitted)
    await rm(join(wtA, 'src', 'link.ts'));
    await symlink('./target.ts', join(wtA, 'src', 'link.ts'));
    await writeFile(join(wtB, 'src', 'link.ts'), 'export const link = 999;\n', 'utf8');

    const beforeMeta = await snapshotGitMetadata(join(mainDir, '.git'));
    await new Promise((r) => setTimeout(r, 25));
    const snapshot = await scanRepository(mainDir);
    const afterMeta = await snapshotGitMetadata(join(mainDir, '.git'));
    assert.deepEqual(afterMeta, beforeMeta);

    const predicted = snapshot.mergeMatrix.pairs.find(
      (p) => (p.worktreeALabel === 'wt-a' && p.worktreeBLabel === 'wt-b')
        || (p.worktreeALabel === 'wt-b' && p.worktreeBLabel === 'wt-a'),
    );
    assert.ok(predicted);
    assert.equal(predicted.status, 'conflict');
    assert.equal(predicted.conflicts.includes('src/link.ts'), true);

    // Oracle check
    await git(wtA, ['add', 'src/link.ts']);
    await git(wtA, ['commit', '-m', 'symlink']);
    await git(wtB, ['add', 'src/link.ts']);
    await git(wtB, ['commit', '-m', 'edit']);
    const oracle = await execGit(['merge-tree', '--write-tree', '--name-only', 'feat/a', 'feat/b'], {
      cwd: mainDir,
      allowExitCodes: [0, 1],
    });
    assert.equal(oracle.exitCode, 1);
    assert.match(oracle.stdout, /CONFLICT \(distinct types\)|src\/link\.ts/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M2: truncated/incomplete dirty worktree degrades clean mergeMatrix pair to status unknown rather than false clean', async () => {
  const { root, mainDir } = await createBaseRepo('wr-m2-unknown-');
  try {
    const wtA = join(root, 'wt-a');
    const wtB = join(root, 'wt-b');
    await git(mainDir, ['worktree', 'add', '-b', 'feat/a', wtA]);
    await git(mainDir, ['worktree', 'add', '-b', 'feat/b', wtB]);

    // Trigger dirtyListTruncated on wt-a with maxDirtyFiles: 2 while touching disjoint files
    for (let i = 0; i < 4; i += 1) {
      await writeFile(join(wtA, 'src', `many-${i}.ts`), `export const n = ${i};\n`, 'utf8');
    }
    await writeFile(join(wtB, 'src', 'other.ts'), 'export const other = 1;\n', 'utf8');

    const snapshot = await scanRepository(mainDir, { maxDirtyFiles: 2 });
    const abPair = snapshot.mergeMatrix.pairs.find(
      (p) => (p.worktreeALabel === 'wt-a' && p.worktreeBLabel === 'wt-b')
        || (p.worktreeALabel === 'wt-b' && p.worktreeBLabel === 'wt-a'),
    );
    assert.ok(abPair);
    assert.equal(abPair.status, 'unknown');
    assert.match(abPair.error || '', /incomplete|exceeded limit/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
