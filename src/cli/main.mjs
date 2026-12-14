import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { renderHtmlReport } from '../core/report.mjs';
import { scanRepository, WORKTREERADAR_VERSION } from '../core/scanner.mjs';
import { runDemoScan } from './demo.mjs';
import {
  formatConfigText,
  formatEnvText,
  formatHealthText,
  formatMatrixText,
  formatPortsText,
  formatScanText,
} from './formatters.mjs';

const HELP_TEXT = `worktreeradar v${WORKTREERADAR_VERSION}
Zero-dependency local radar for cross-worktree live collisions, zero-write merge-tree previews,
worktree health, AI config & .env key parity, and dev-server port conflicts.

Usage:
  worktreeradar [command] [path] [options]

Commands:
  scan [path]      Full scan: collisions, merge-tree matrix, health, .env/AI config parity, ports (default)
  matrix [path]    Pairwise git merge-tree conflict matrix & recommended merge order
  env [path]       .env / .dev.vars key-name parity drift across worktrees (never prints values)
  health [path]    Read-only stale/prunable worktree & orphan agent directory health check
  config [path]    AI config directory/file parity (.claude, .cursor, .codex, CLAUDE.md, AGENTS.md)
  ports [path]     Dev-server static port declarations, cross-worktree conflicts & live listeners
  report [path]    Generate standalone zero-script HTML report (--out <file>)
  demo             Run a live scan on an isolated temporary 3-worktree collision repo

Options:
  --json               Emit machine-readable JSON snapshot
  --strict             Exit with code 2 when LINE_OVERLAP or predicted merge conflicts exist
  --out <file>         Output HTML file path (for report or demo --report)
  --report <file>      Alias for --out when running demo or scan
  --theme <light|dark> HTML report theme (default: light)
  --proximity <n>      Line proximity threshold for LINE_OVERLAP (default: 3)
  --max-dirty <n>      Per-worktree dirty file circuit breaker (default: 2000)
  --no-port-probe      Disable read-only OS listening socket probe for port radar
  --no-color           Disable ANSI colors
  -v, --version        Show version
  -h, --help           Show help
`;

function parseIntFlag(raw, name, minValue) {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < minValue) {
    throw new Error(`Invalid --${name} value: "${raw}" (expected integer >= ${minValue})`);
  }
  return parsed;
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: 'boolean', default: false },
        strict: { type: 'boolean', default: false },
        out: { type: 'string' },
        report: { type: 'string' },
        theme: { type: 'string', default: 'light' },
        proximity: { type: 'string' },
        'max-dirty': { type: 'string' },
        'no-port-probe': { type: 'boolean', default: false },
        'no-color': { type: 'boolean', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    stderr.write(`Error: ${err.message}\n\n${HELP_TEXT}`);
    return 1;
  }

  const { values, positionals } = parsed;

  if (values.help) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  if (values.version) {
    stdout.write(`${WORKTREERADAR_VERSION}\n`);
    return 0;
  }

  const knownCommands = new Set(['scan', 'matrix', 'env', 'health', 'config', 'ports', 'report', 'demo']);
  let command = 'scan';
  let targetPath = process.cwd();

  if (positionals.length > 0 && knownCommands.has(positionals[0])) {
    command = positionals[0];
    if (positionals[1]) targetPath = positionals[1];
  } else if (positionals.length > 0) {
    targetPath = positionals[0];
  }

  const theme = values.theme === 'dark' ? 'dark' : values.theme === 'light' ? 'light' : null;
  if (!theme) {
    stderr.write(`Error: Invalid --theme "${values.theme}" (expected "light" or "dark")\n`);
    return 1;
  }

  let proximityLines;
  let maxDirtyFiles;
  try {
    proximityLines = parseIntFlag(values.proximity, 'proximity', 0);
    maxDirtyFiles = parseIntFlag(values['max-dirty'], 'max-dirty', 1);
  } catch (err) {
    stderr.write(`Error: ${err.message}\n`);
    return 1;
  }

  const scanOptions = {
    ...(proximityLines !== undefined ? { proximityLines } : {}),
    ...(maxDirtyFiles !== undefined ? { maxDirtyFiles } : {}),
    ...(values['no-port-probe'] ? { probeListeners: false } : {}),
  };

  const reportOut = values.out || values.report || null;
  if (command === 'report' && !reportOut) {
    stderr.write('Error: `worktreeradar report` requires --out <file.html>\n');
    return 1;
  }

  let snapshot;
  try {
    if (command === 'demo') {
      snapshot = await runDemoScan(scanOptions);
    } else {
      snapshot = await scanRepository(resolve(targetPath), scanOptions);
    }
  } catch (err) {
    stderr.write(`Error: ${err.message}\n`);
    return 1;
  }

  if (reportOut) {
    const absOut = resolve(reportOut);
    await mkdir(dirname(absOut), { recursive: true });
    const html = renderHtmlReport(snapshot, {
      theme,
      title: command === 'demo' ? 'WorktreeRadar Demo Report' : 'WorktreeRadar Report',
    });
    await writeFile(absOut, html, 'utf8');
  }

  const useColor = !values['no-color'] && Boolean(stdout.isTTY) && !process.env.NO_COLOR;

  if (values.json) {
    const payload = command === 'matrix'
      ? { meta: snapshot.meta, mergeMatrix: snapshot.mergeMatrix, mergeOrder: snapshot.mergeOrder, summary: snapshot.summary }
      : command === 'env'
        ? { meta: snapshot.meta, envParity: snapshot.envParity, summary: snapshot.summary }
        : command === 'health'
          ? { meta: snapshot.meta, worktreeHealth: snapshot.worktreeHealth, summary: snapshot.summary }
          : command === 'config'
            ? { meta: snapshot.meta, configParity: snapshot.configParity, summary: snapshot.summary }
            : command === 'ports'
              ? { meta: snapshot.meta, portRadar: snapshot.portRadar, summary: snapshot.summary }
              : snapshot;
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (command === 'report') {
    stdout.write(`Report written to ${resolve(reportOut)} (${theme} theme)\n`);
  } else if (command === 'matrix') {
    stdout.write(`${formatMatrixText(snapshot, { color: useColor })}\n`);
  } else if (command === 'env') {
    stdout.write(`${formatEnvText(snapshot, { color: useColor })}\n`);
  } else if (command === 'health') {
    stdout.write(`${formatHealthText(snapshot, { color: useColor })}\n`);
  } else if (command === 'config') {
    stdout.write(`${formatConfigText(snapshot, { color: useColor })}\n`);
  } else if (command === 'ports') {
    stdout.write(`${formatPortsText(snapshot, { color: useColor })}\n`);
  } else {
    stdout.write(`${formatScanText(snapshot, { color: useColor })}\n`);
    if (reportOut) {
      stdout.write(`\nReport written to ${resolve(reportOut)} (${theme} theme)\n`);
    }
  }

  if (values.strict && snapshot.summary.hasBlockingRisk) {
    return 2;
  }
  return 0;
}
