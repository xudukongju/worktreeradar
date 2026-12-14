import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { execGit } from '../src/core/git.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const BIN = join(ROOT, 'bin', 'worktreeradar.mjs');

function runBin(args, cwd = ROOT) {
  return new Promise((resolvePromise) => {
    execFile(process.execPath, [BIN, ...args], { cwd, timeout: 30_000 }, (error, stdout, stderr) => {
      resolvePromise({
        exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

test('CLI --version and --help return 0 with expected text', async () => {
  const ver = await runBin(['--version']);
  assert.equal(ver.exitCode, 0);
  assert.equal(ver.stdout.trim(), '0.2.0');

  const help = await runBin(['--help']);
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /worktreeradar v0\.2\.0/);
  assert.match(help.stdout, /--strict/);
  assert.match(help.stdout, /\bhealth\b/);
  assert.match(help.stdout, /\bconfig\b/);
  assert.match(help.stdout, /\bports\b/);
  assert.match(help.stdout, /--no-port-probe/);
});

test('CLI demo runs real 3-worktree collision scan, writes optional --report, and cleans up temp repo', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'wr-cli-out-'));
  const reportPath = join(outDir, 'demo-report.html');
  try {
    const res = await runBin(['demo', '--json', '--report', reportPath, '--theme', 'dark']);
    assert.equal(res.exitCode, 0, res.stderr);

    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.summary.activeWorktreeCount, 3);
    assert.equal(parsed.summary.lineOverlapCount, 1);
    assert.equal(parsed.summary.fileCollisionCount, 1);
    assert.equal(parsed.summary.predictedConflictPairCount, 1);
    assert.equal(parsed.summary.envIssueCount, 2);
    assert.equal(parsed.summary.orphanDirCount, 1);
    assert.equal(parsed.summary.worktreeHealthIssueCount, 1);
    assert.equal(parsed.summary.configDriftCount, 3);
    assert.equal(parsed.summary.portConflictCount, 2);

    // Temp demo directory must already be cleaned up after exit
    assert.equal(existsSync(parsed.meta.cwd), false, 'demo temp directory must be removed on exit');

    // Generated HTML report must exist and contain zero <script> plus all v0.2.0 sections
    const html = await readFile(reportPath, 'utf8');
    assert.match(html, /WorktreeRadar Demo Report/);
    assert.equal(/<script\b/i.test(html), false);
    assert.match(html, /src\/session\.ts/);
    assert.match(html, /Worktree Health/);
    assert.match(html, /AI Config Parity/);
    assert.match(html, /Dev-Server Port Radar/);
    assert.match(html, /stale-agent/);
    assert.match(html, /:3000/);
    assert.match(html, /:8787/);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test('CLI demo --strict exits with code 2 when blocking collisions/conflicts exist', async () => {
  const res = await runBin(['demo', '--strict', '--no-color']);
  assert.equal(res.exitCode, 2);
  assert.match(res.stdout, /LINE_OVERLAP/);
  assert.match(res.stdout, /CONFLICT/);
});

test('CLI --strict exits with code 0 on a clean multi-worktree repo and supports matrix/env/report subcommands', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wr-cli-clean-'));
  const mainDir = join(root, 'main');
  const wtA = join(root, 'wt-a');
  const wtB = join(root, 'wt-b');
  const reportFile = join(root, 'clean.html');

  try {
    await mkdir(mainDir, { recursive: true });
    await execGit(['init', '-b', 'main'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['config', 'user.email', 't@t.local'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['config', 'user.name', 't'], { cwd: mainDir, noOptionalLocks: false });
    await writeFile(join(mainDir, 'base.txt'), 'hello\n', 'utf8');
    await execGit(['add', '.'], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['commit', '-m', 'init'], { cwd: mainDir, noOptionalLocks: false });

    await execGit(['worktree', 'add', '-b', 'feat/a', wtA], { cwd: mainDir, noOptionalLocks: false });
    await execGit(['worktree', 'add', '-b', 'feat/b', wtB], { cwd: mainDir, noOptionalLocks: false });
    await writeFile(join(wtA, 'only-a.txt'), 'a\n', 'utf8');
    await writeFile(join(wtB, 'only-b.txt'), 'b\n', 'utf8');

    const strictRes = await runBin(['scan', mainDir, '--strict', '--no-color']);
    assert.equal(strictRes.exitCode, 0, strictRes.stderr);
    assert.match(strictRes.stdout, /CLEAN/);

    const matrixRes = await runBin(['matrix', mainDir, '--json']);
    assert.equal(matrixRes.exitCode, 0);
    const matrixJson = JSON.parse(matrixRes.stdout);
    assert.equal(matrixJson.mergeMatrix.pairs.every((p) => p.status === 'clean'), true);

    const envRes = await runBin(['env', mainDir, '--no-color']);
    assert.equal(envRes.exitCode, 0);
    assert.match(envRes.stdout, /ALIGNED/);

    const reportRes = await runBin(['report', mainDir, '--out', reportFile, '--theme', 'light']);
    assert.equal(reportRes.exitCode, 0);
    const html = await readFile(reportFile, 'utf8');
    assert.match(html, /All worktrees clear/);

    const healthRes = await runBin(['health', mainDir, '--no-color']);
    assert.equal(healthRes.exitCode, 0);
    assert.match(healthRes.stdout, /HEALTHY/);

    const configRes = await runBin(['config', mainDir, '--no-color']);
    assert.equal(configRes.exitCode, 0);
    assert.match(configRes.stdout, /ALIGNED/);

    const portsRes = await runBin(['ports', mainDir, '--no-port-probe', '--json']);
    assert.equal(portsRes.exitCode, 0);
    const portsJson = JSON.parse(portsRes.stdout);
    assert.equal(portsJson.portRadar.probe.status, 'disabled');
    assert.equal(portsJson.portRadar.conflicts.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CLI health, config, and ports subcommands report JSON and text diagnostics accurately', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wr-cli-v02-'));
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

    await writeFile(join(mainDir, '.claude', 'rules', 'guide.md'), 'DO_NOT_LEAK_CONFIG_BODY_12345\n', 'utf8');
    await mkdir(join(mainDir, '.claude', 'worktrees', 'ghost-wt'), { recursive: true });
    await writeFile(join(mainDir, '.claude', 'worktrees', 'ghost-wt', 'note.txt'), 'orphan\n', 'utf8');

    await execGit(['worktree', 'add', '-b', 'feat/a', wtA], { cwd: mainDir, noOptionalLocks: false });

    const healthJsonRes = await runBin(['health', mainDir, '--json']);
    assert.equal(healthJsonRes.exitCode, 0);
    const healthJson = JSON.parse(healthJsonRes.stdout);
    assert.equal(healthJson.worktreeHealth.orphanDirs.length, 1);
    assert.equal(healthJson.worktreeHealth.orphanDirs[0].name, 'ghost-wt');

    const configJsonRes = await runBin(['config', mainDir, '--json']);
    assert.equal(configJsonRes.exitCode, 0);
    assert.equal(configJsonRes.stdout.includes('DO_NOT_LEAK_CONFIG_BODY_12345'), false);
    const configJson = JSON.parse(configJsonRes.stdout);
    assert.equal(configJson.configParity.issues.length, 1);
    assert.equal(configJson.configParity.issues[0].status, 'missing_dir');

    const portsTextRes = await runBin(['ports', mainDir, '--no-port-probe', '--no-color']);
    assert.equal(portsTextRes.exitCode, 0);
    assert.match(portsTextRes.stdout, /PORT CONFLICT/);
    assert.match(portsTextRes.stdout, /:8787/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CLI rejects invalid flags and missing report --out cleanly with exit code 1', async () => {
  const badFlag = await runBin(['--does-not-exist']);
  assert.equal(badFlag.exitCode, 1);

  const missingOut = await runBin(['report']);
  assert.equal(missingOut.exitCode, 1);
  assert.match(missingOut.stderr, /--out/);
});

test('H1: cross-platform test runner discovers explicit *.test.mjs paths without shell globbing', async () => {
  const { discoverTestFiles } = await import('../scripts/run-tests.mjs');
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node ./scripts/run-tests.mjs');
  assert.equal(pkg.scripts.test.includes('*'), false, 'package.json test script must not rely on shell glob expansion');

  const files = discoverTestFiles();
  assert.equal(files.length >= 3, true);
  for (const f of files) {
    assert.equal(f.endsWith('.test.mjs'), true);
    assert.equal(f.includes('*'), false);
    assert.equal(existsSync(f), true);
  }

  // Execute the runner script itself against a single targeted test name to verify end-to-end exit 0
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  const runnerRes = await new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [join(ROOT, 'scripts', 'run-tests.mjs'), '--test-name-pattern', 'CLI --version and --help'],
      { cwd: ROOT, env: cleanEnv, timeout: 30_000 },
      (error, stdout, stderr) => {
        resolvePromise({
          exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      },
    );
  });
  assert.equal(runnerRes.exitCode, 0, runnerRes.stderr);
  assert.match(runnerRes.stdout, /CLI --version and --help/);
});
