import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_ENV_FILES = Object.freeze([
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.test',
  '.dev.vars',
]);

const ENV_KEY_PATTERN = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const MAX_ENV_FILE_BYTES = 512 * 1024;

/**
 * Extract ONLY variable key names from dotenv-style text.
 * SECURITY CONTRACT: Values are discarded immediately and never retained or returned.
 */
export function extractEnvKeyNames(text) {
  const keys = new Set();
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = line.match(ENV_KEY_PATTERN);
    if (match && match[1]) {
      keys.add(match[1]);
    }
  }
  return Array.from(keys).sort((a, b) => a.localeCompare(b));
}

async function readEnvKeysFromFile(worktreePath, envFileName) {
  const absPath = join(worktreePath, envFileName);
  let st;
  try {
    st = await lstat(absPath);
  } catch {
    return { exists: false, keys: [] };
  }
  if (!st.isFile() || st.size > MAX_ENV_FILE_BYTES) {
    return { exists: false, keys: [] };
  }
  try {
    const raw = await readFile(absPath, 'utf8');
    const keys = extractEnvKeyNames(raw);
    return { exists: true, keys };
  } catch {
    return { exists: false, keys: [] };
  }
}

/**
 * Compare ignored environment file key names between the baseline (main) worktree
 * and every derived active worktree. Never reads, stores, or returns values.
 */
export async function checkEnvParity(activeWorktrees, options = {}) {
  const envFiles = Array.isArray(options.envFiles) && options.envFiles.length > 0
    ? options.envFiles.filter((f) => typeof f === 'string' && f.trim().length > 0 && !f.includes('..'))
    : [...DEFAULT_ENV_FILES];

  const baseline = activeWorktrees.find((wt) => wt.isMain) || activeWorktrees[0] || null;
  if (!baseline || activeWorktrees.length < 2) {
    return {
      baselineWorktreeId: baseline?.id || null,
      baselineLabel: baseline?.label || null,
      checkedFiles: envFiles,
      baselineFiles: [],
      issues: [],
      stats: {
        missingFileCount: 0,
        missingKeyCount: 0,
        extraKeyCount: 0,
        totalIssues: 0,
      },
    };
  }

  const baselineMap = new Map();
  const baselineFiles = [];
  for (const fileName of envFiles) {
    const info = await readEnvKeysFromFile(baseline.path, fileName);
    baselineMap.set(fileName, info);
    if (info.exists) {
      baselineFiles.push({ file: fileName, keyCount: info.keys.length });
    }
  }

  const issues = [];
  let missingFileCount = 0;
  let missingKeyCount = 0;
  let extraKeyCount = 0;

  for (const wt of activeWorktrees) {
    if (wt.id === baseline.id) continue;

    for (const fileName of envFiles) {
      const baseInfo = baselineMap.get(fileName);
      const targetInfo = await readEnvKeysFromFile(wt.path, fileName);

      if (baseInfo.exists && !targetInfo.exists) {
        missingFileCount += 1;
        missingKeyCount += baseInfo.keys.length;
        issues.push({
          worktreeId: wt.id,
          worktreeLabel: wt.label,
          branch: wt.branch,
          file: fileName,
          status: 'missing_file',
          missingKeys: [...baseInfo.keys],
          extraKeys: [],
        });
        continue;
      }

      if (!baseInfo.exists && targetInfo.exists) {
        extraKeyCount += targetInfo.keys.length;
        issues.push({
          worktreeId: wt.id,
          worktreeLabel: wt.label,
          branch: wt.branch,
          file: fileName,
          status: 'extra_file',
          missingKeys: [],
          extraKeys: [...targetInfo.keys],
        });
        continue;
      }

      if (baseInfo.exists && targetInfo.exists) {
        const baseSet = new Set(baseInfo.keys);
        const targetSet = new Set(targetInfo.keys);
        const missingKeys = baseInfo.keys.filter((k) => !targetSet.has(k));
        const extraKeys = targetInfo.keys.filter((k) => !baseSet.has(k));

        if (missingKeys.length > 0 || extraKeys.length > 0) {
          missingKeyCount += missingKeys.length;
          extraKeyCount += extraKeys.length;
          issues.push({
            worktreeId: wt.id,
            worktreeLabel: wt.label,
            branch: wt.branch,
            file: fileName,
            status: 'key_drift',
            missingKeys,
            extraKeys,
          });
        }
      }
    }
  }

  issues.sort((a, b) => a.worktreeLabel.localeCompare(b.worktreeLabel) || a.file.localeCompare(b.file));

  return {
    baselineWorktreeId: baseline.id,
    baselineLabel: baseline.label,
    checkedFiles: envFiles,
    baselineFiles,
    issues,
    stats: {
      missingFileCount,
      missingKeyCount,
      extraKeyCount,
      totalIssues: issues.length,
    },
  };
}
