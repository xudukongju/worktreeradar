#!/usr/bin/env node
/**
 * Cross-platform zero-dependency test runner.
 * Explicitly enumerates `test/*.test.mjs` and passes concrete file paths to `node --test`,
 * avoiding Windows cmd.exe glob non-expansion failures on Node.js 20.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const TEST_DIR = join(ROOT, 'test');

export function discoverTestFiles(testDir = TEST_DIR) {
  return readdirSync(testDir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => join(testDir, name));
}

function main() {
  const testFiles = discoverTestFiles();
  if (testFiles.length === 0) {
    console.error(`No *.test.mjs files found in ${TEST_DIR}`);
    process.exit(1);
  }
  const extraArgs = process.argv.slice(2);
  const result = spawnSync(process.execPath, ['--test', ...extraArgs, ...testFiles], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: false,
  });
  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main();
}
