import { lstat, open, readFile, readlink } from 'node:fs/promises';
import { join, posix } from 'node:path';
import {
  DEFAULT_DIFF_MAX_BYTES,
  execGit,
  execGitBounded,
  normalizeGitPath,
} from './git.mjs';

export const DEFAULT_MAX_DIRTY_FILES = 2000;
export const MAX_PREVIEW_LINES = 6;
export const MAX_PREVIEW_CHARS = 320;
export const MAX_UNTRACKED_PREVIEW_BYTES = 256 * 1024;

const IGNORED_UNTRACKED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'target',
  '.venv',
  'venv',
]);

/**
 * Returns true if a repo-relative Git path is a secret/sensitive file whose content
 * must never be previewed, hashed into virtual trees, or treated as an untracked diff.
 */
export function isSecretFilePath(relPath) {
  const norm = normalizeGitPath(relPath);
  const parts = norm.split('/');
  if (parts.includes('.git')) return true;
  const base = posix.basename(norm).toLowerCase();
  if (
    base === '.env'
    || base.startsWith('.env.')
    || base.endsWith('.env')
    || base === '.dev.vars'
    || base.startsWith('.dev.vars.')
    || base === '.npmrc'
    || base === '.pypirc'
    || base.endsWith('.pem')
    || base.endsWith('.key')
    || base.endsWith('.p12')
    || base.endsWith('.pfx')
    || base === 'id_rsa'
    || base === 'id_ed25519'
    || base === 'id_ecdsa'
  ) {
    return true;
  }
  return false;
}

export function isIgnoredHeavyDir(relPath) {
  const parts = normalizeGitPath(relPath).split('/');
  return parts.some((part) => IGNORED_UNTRACKED_DIRS.has(part));
}

function sanitizePreviewLine(line) {
  // Strip ANSI escape codes and ASCII control characters
  return String(line || '')
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

function finalizePreview(lines) {
  if (!lines || lines.length === 0) return '';
  const sliced = lines.slice(0, MAX_PREVIEW_LINES).map(sanitizePreviewLine);
  let text = sliced.join('\n');
  if (text.length > MAX_PREVIEW_CHARS) {
    text = `${text.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
  }
  return text;
}

const C_ESCAPE_BYTES = Object.freeze({
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  '"': 0x22,
  '\\': 0x5c,
});

function findClosingCQuote(str, openIdx) {
  let i = openIdx + 1;
  while (i < str.length) {
    if (str[i] === '\\') {
      i += 2;
      continue;
    }
    if (str[i] === '"') return i;
    i += 1;
  }
  return -1;
}

/**
 * Decode a Git diff header path, supporting full Git C-style quoting
 * (\a, \b, \f, \n, \r, \t, \v, \", \\, and UTF-8 octal \ooo byte sequences)
 * as well as unquoted paths with Git's trailing-tab space delimiter.
 */
export function unquoteGitPath(rawPath) {
  const str = String(rawPath || '').replace(/\r$/, '');
  if (str.startsWith('"')) {
    const closeIdx = findClosingCQuote(str, 0);
    if (closeIdx > 0) {
      const inner = str.slice(1, closeIdx);
      const bytes = [];
      let i = 0;
      while (i < inner.length) {
        if (inner[i] === '\\' && i + 1 < inner.length) {
          const octMatch = inner.slice(i + 1, i + 4).match(/^[0-7]{3}$/);
          if (octMatch) {
            bytes.push(Number.parseInt(octMatch[0], 8));
            i += 4;
            continue;
          }
          const esc = inner[i + 1];
          if (Object.prototype.hasOwnProperty.call(C_ESCAPE_BYTES, esc)) {
            bytes.push(C_ESCAPE_BYTES[esc]);
            i += 2;
            continue;
          }
          for (const b of Buffer.from(esc, 'utf8')) bytes.push(b);
          i += 2;
          continue;
        }
        const cp = inner.codePointAt(i);
        const ch = String.fromCodePoint(cp);
        for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
        i += ch.length;
      }
      return Buffer.from(bytes).toString('utf8');
    }
  }
  // Unquoted `--- a/...` / `+++ b/...` lines append a single trailing TAB when paths have spaces
  return str.endsWith('\t') ? str.slice(0, -1) : str;
}

function extractDiffTargetPath(diffHeaderLine) {
  // Format: diff --git a/<path> b/<path> (either or both tokens may be C-quoted)
  const rest = diffHeaderLine.slice('diff --git '.length);
  let tokenB = null;

  if (rest.startsWith('"')) {
    const closeA = findClosingCQuote(rest, 0);
    if (closeA > 0 && rest[closeA + 1] === ' ') {
      tokenB = rest.slice(closeA + 2);
    }
  } else {
    const quotedB = rest.lastIndexOf(' "b/');
    if (quotedB > 0) {
      tokenB = rest.slice(quotedB + 1);
    } else {
      const bMarker = rest.lastIndexOf(' b/');
      if (bMarker > 0) {
        tokenB = rest.slice(bMarker + 1);
      }
    }
  }

  if (!tokenB) return null;
  const decoded = unquoteGitPath(tokenB);
  const stripped = decoded.startsWith('b/') ? decoded.slice(2) : decoded;
  return normalizeGitPath(stripped);
}

/**
 * Parse unified diff `-U0` output into per-file structured hunks.
 */
export function parseUnifiedDiffU0(diffText, source) {
  const files = new Map();
  if (!diffText) return files;

  const lines = String(diffText).replace(/\r\n/g, '\n').split('\n');
  let currentPath = null;
  let currentEntry = null;
  let currentHunk = null;
  let currentPreviewLines = [];
  let pendingOldPath = null;

  const flushHunk = () => {
    if (currentHunk && currentEntry) {
      currentHunk.preview = isSecretFilePath(currentEntry.path)
        ? ''
        : finalizePreview(currentPreviewLines);
      currentEntry.hunks.push(currentHunk);
    }
    currentHunk = null;
    currentPreviewLines = [];
  };

  const ensureEntry = (filePath) => {
    const norm = normalizeGitPath(filePath);
    if (!files.has(norm)) {
      files.set(norm, {
        path: norm,
        binary: false,
        deleted: false,
        added: false,
        diffTruncated: false,
        sources: new Set([source]),
        hunks: [],
      });
    } else {
      files.get(norm).sources.add(source);
    }
    return files.get(norm);
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushHunk();
      currentPath = extractDiffTargetPath(line);
      currentEntry = null;
      pendingOldPath = null;
      continue;
    }

    if (line.startsWith('--- ')) {
      const oldSpec = unquoteGitPath(line.slice(4));
      if (oldSpec === '/dev/null') {
        pendingOldPath = null;
      } else {
        pendingOldPath = normalizeGitPath(oldSpec.startsWith('a/') ? oldSpec.slice(2) : oldSpec);
      }
      continue;
    }

    if (line.startsWith('+++ ')) {
      const newSpec = unquoteGitPath(line.slice(4));
      if (newSpec === '/dev/null') {
        const target = pendingOldPath || currentPath;
        if (target) {
          currentPath = target;
          currentEntry = ensureEntry(target);
          currentEntry.deleted = true;
        }
      } else {
        const target = normalizeGitPath(newSpec.startsWith('b/') ? newSpec.slice(2) : newSpec);
        currentPath = target;
        currentEntry = ensureEntry(target);
        if (pendingOldPath === null) {
          currentEntry.added = true;
        }
      }
      continue;
    }

    if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
      if (currentPath) {
        currentEntry = ensureEntry(currentPath);
        currentEntry.binary = true;
      }
      continue;
    }

    if (line.startsWith('@@ ')) {
      flushHunk();
      const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!match) continue;
      if (!currentEntry && currentPath) {
        currentEntry = ensureEntry(currentPath);
      }
      if (!currentEntry) continue;

      const oldStart = Number.parseInt(match[1], 10);
      const oldCount = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
      const newStart = Number.parseInt(match[3], 10);
      const newCount = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);

      const oldEnd = oldCount > 0 ? oldStart + oldCount - 1 : oldStart;
      const newEnd = newCount > 0 ? newStart + newCount - 1 : newStart;
      const startLine = Math.max(1, newCount > 0 ? newStart : (newStart || oldStart));
      const endLine = Math.max(startLine, newCount > 0 ? newEnd : startLine);

      currentHunk = {
        oldStart,
        oldCount,
        oldEnd,
        newStart,
        newCount,
        newEnd,
        startLine,
        endLine,
        source,
        preview: '',
      };
      currentPreviewLines = [];
      continue;
    }

    if (currentHunk && (line.startsWith('+') || line.startsWith('-'))) {
      if (currentPreviewLines.length < MAX_PREVIEW_LINES) {
        currentPreviewLines.push(line);
      }
    }
  }

  flushHunk();
  return files;
}

/**
 * Parse `git status --porcelain=v1 -z` entries cleanly.
 */
export function parsePorcelainStatusZ(stdout) {
  const entries = [];
  if (!stdout) return entries;
  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    i += 1;
    if (!token) continue;
    if (token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const filePath = normalizeGitPath(token.slice(3));
    let origPath = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = tokens[i] ? normalizeGitPath(tokens[i]) : null;
      i += 1;
    }
    entries.push({ x, y, path: filePath, origPath });
  }
  return entries;
}

async function inspectUntrackedFile(worktreePath, relPath) {
  const absPath = join(worktreePath, relPath);
  let st;
  try {
    st = await lstat(absPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) {
    let target = '';
    try {
      target = await readlink(absPath);
    } catch {
      target = '';
    }
    return {
      path: relPath,
      binary: false,
      added: true,
      deleted: false,
      diffTruncated: false,
      sources: new Set(['untracked']),
      hunks: [{
        oldStart: 0,
        oldCount: 0,
        oldEnd: 0,
        newStart: 1,
        newCount: 1,
        newEnd: 1,
        startLine: 1,
        endLine: 1,
        source: 'untracked',
        preview: target ? finalizePreview([`+symlink -> ${target}`]) : '',
      }],
    };
  }
  if (!st.isFile()) return null;

  if (st.size > MAX_UNTRACKED_PREVIEW_BYTES) {
    return {
      path: relPath,
      binary: true,
      added: true,
      deleted: false,
      sources: new Set(['untracked']),
      hunks: [{
        oldStart: 0,
        oldCount: 0,
        oldEnd: 0,
        newStart: 1,
        newCount: 1,
        newEnd: 1,
        startLine: 1,
        endLine: 1,
        source: 'untracked',
        preview: '',
      }],
    };
  }

  let sampleBuf;
  try {
    const handle = await open(absPath, 'r');
    try {
      const probeLen = Math.min(st.size, 8192);
      sampleBuf = Buffer.alloc(probeLen);
      if (probeLen > 0) {
        await handle.read(sampleBuf, 0, probeLen, 0);
      }
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }

  if (sampleBuf.includes(0)) {
    return {
      path: relPath,
      binary: true,
      added: true,
      deleted: false,
      sources: new Set(['untracked']),
      hunks: [{
        oldStart: 0,
        oldCount: 0,
        oldEnd: 0,
        newStart: 1,
        newCount: 1,
        newEnd: 1,
        startLine: 1,
        endLine: 1,
        source: 'untracked',
        preview: '',
      }],
    };
  }

  let content = '';
  try {
    content = await readFile(absPath, 'utf8');
  } catch {
    return null;
  }

  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const lineCount = Math.max(1, lines.length);
  const preview = finalizePreview(lines.slice(0, MAX_PREVIEW_LINES).map((l) => `+${l}`));

  return {
    path: relPath,
    binary: false,
    added: true,
    deleted: false,
    sources: new Set(['untracked']),
    hunks: [{
      oldStart: 0,
      oldCount: 0,
      oldEnd: 0,
      newStart: 1,
      newCount: lineCount,
      newEnd: lineCount,
      startLine: 1,
      endLine: lineCount,
      source: 'untracked',
      preview,
    }],
  };
}

function mergeFileMaps(target, incoming) {
  for (const [filePath, entry] of incoming.entries()) {
    if (!target.has(filePath)) {
      target.set(filePath, {
        path: filePath,
        binary: entry.binary,
        added: entry.added,
        deleted: entry.deleted,
        diffTruncated: Boolean(entry.diffTruncated),
        sources: new Set(entry.sources),
        hunks: [...entry.hunks],
      });
    } else {
      const existing = target.get(filePath);
      existing.binary = existing.binary || entry.binary;
      existing.added = existing.added || entry.added;
      existing.deleted = existing.deleted || entry.deleted;
      existing.diffTruncated = existing.diffTruncated || Boolean(entry.diffTruncated);
      for (const s of entry.sources) existing.sources.add(s);
      existing.hunks.push(...entry.hunks);
    }
  }
}

async function collectDiffSource({
  cwd,
  diffArgs,
  nameOnlyArgs,
  source,
  worktreeLabel,
  options,
}) {
  const maxDiffBytes = Number.isInteger(options.maxDiffBytes) && options.maxDiffBytes > 0
    ? options.maxDiffBytes
    : DEFAULT_DIFF_MAX_BYTES;

  const res = await execGitBounded(diffArgs, {
    cwd,
    maxBytes: maxDiffBytes,
    timeout: options.timeout,
    signal: options.signal,
  });

  if (!res.truncated) {
    return {
      files: parseUnifiedDiffU0(res.stdout, source),
      diffTruncated: false,
      warning: null,
    };
  }

  // Fallback to `--name-only -z` so huge diffs (>16MB) never crash the scan
  // and still preserve file-level FILE_COLLISION detection across worktrees.
  const nameRes = await execGit(nameOnlyArgs, {
    cwd,
    timeout: options.timeout,
    signal: options.signal,
  });
  const fallbackFiles = new Map();
  const names = nameRes.stdout.split('\0').filter(Boolean).map(normalizeGitPath);
  for (const filePath of names) {
    if (isSecretFilePath(filePath)) continue;
    fallbackFiles.set(filePath, {
      path: filePath,
      binary: false,
      deleted: false,
      added: false,
      diffTruncated: true,
      sources: new Set([source]),
      hunks: [],
    });
  }

  const capLabel = maxDiffBytes >= 1024 * 1024
    ? `${Math.round(maxDiffBytes / (1024 * 1024))}MB`
    : `${maxDiffBytes}B`;
  return {
    files: fallbackFiles,
    diffTruncated: true,
    warning: `${source} diff exceeded ${capLabel} output cap for ${worktreeLabel}; fell back to file-level collision tracking (${fallbackFiles.size} ${fallbackFiles.size === 1 ? 'file' : 'files'}).`,
  };
}

async function computeMergeBase(cwd, refA, refB, options) {
  if (!refA || !refB || refA === refB) return refA || null;
  const res = await execGit(['merge-base', refA, refB], {
    cwd,
    allowExitCodes: [0, 1, 128],
    timeout: options.timeout,
    signal: options.signal,
  });
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

/**
 * Scan one active worktree for committed (vs merge-base), staged, unstaged, and untracked hunks.
 */
export async function scanWorktreeHunks(worktree, context = {}, options = {}) {
  const maxDirtyFiles = Number.isInteger(options.maxDirtyFiles) && options.maxDirtyFiles > 0
    ? options.maxDirtyFiles
    : DEFAULT_MAX_DIRTY_FILES;

  const filesMap = new Map();
  let dirtyListTruncated = false;
  let diffTruncated = false;
  const warnings = [];

  // 1. Inspect working tree status (normal mode first so huge untracked dirs don't stall)
  const statusNormalRes = await execGit(['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z'], {
    cwd: worktree.path,
    timeout: options.timeout,
    signal: options.signal,
  });
  const normalEntries = parsePorcelainStatusZ(statusNormalRes.stdout);

  const trackedDirtyEntries = [];
  const untrackedCandidateEntries = [];
  for (const entry of normalEntries) {
    if (entry.x === '?' && entry.y === '?') {
      untrackedCandidateEntries.push(entry);
    } else if (entry.x !== '!' && entry.y !== '!') {
      trackedDirtyEntries.push(entry);
    }
  }

  // Expand untracked files via ls-files (excluding heavy ignored dirs and secret files)
  let untrackedPaths = [];
  if (untrackedCandidateEntries.length > 0) {
    const lsRes = await execGit(['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'], {
      cwd: worktree.path,
      timeout: options.timeout,
      signal: options.signal,
    });
    const rawUntracked = lsRes.stdout.split('\0').filter(Boolean).map(normalizeGitPath);
    untrackedPaths = rawUntracked.filter((p) => !isIgnoredHeavyDir(p) && !isSecretFilePath(p));
  }

  const dirtyPaths = [];
  for (const entry of trackedDirtyEntries) {
    dirtyPaths.push({
      path: entry.path,
      origPath: entry.origPath || null,
      x: entry.x,
      y: entry.y,
      staged: entry.x !== ' ' && entry.x !== '?',
      unstaged: entry.y !== ' ' && entry.y !== '?',
      untracked: false,
      deleted: entry.x === 'D' || entry.y === 'D',
      renamed: entry.x === 'R' || entry.y === 'R',
      copied: entry.x === 'C' || entry.y === 'C',
      typechanged: entry.x === 'T' || entry.y === 'T',
    });
  }
  for (const relPath of untrackedPaths) {
    dirtyPaths.push({
      path: relPath,
      origPath: null,
      x: '?',
      y: '?',
      staged: false,
      unstaged: false,
      untracked: true,
      deleted: false,
      renamed: false,
      copied: false,
      typechanged: false,
    });
  }

  const totalDirtyCount = dirtyPaths.length;
  if (totalDirtyCount > maxDirtyFiles) {
    dirtyListTruncated = true;
    warnings.push(
      `Dirty file count (${totalDirtyCount}) exceeded limit (${maxDirtyFiles}); skipped detailed working-tree diff for ${worktree.label}.`,
    );
  }

  // 2. Committed changes relative to merge-base
  let mergeBase = null;
  const baseRef = context.baseRef || null;
  if (baseRef && worktree.head) {
    mergeBase = await computeMergeBase(worktree.path, baseRef, worktree.head, options);
    if (mergeBase && mergeBase !== worktree.head) {
      const committed = await collectDiffSource({
        cwd: worktree.path,
        diffArgs: ['-c', 'core.quotepath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', mergeBase, worktree.head],
        nameOnlyArgs: ['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--no-renames', mergeBase, worktree.head],
        source: 'committed',
        worktreeLabel: worktree.label,
        options,
      });
      mergeFileMaps(filesMap, committed.files);
      if (committed.diffTruncated) {
        diffTruncated = true;
        if (committed.warning) warnings.push(committed.warning);
      }
    }
  }

  // 3. Staged + Unstaged + Untracked (guarded by dirty-file circuit breaker and diff byte cap)
  if (!dirtyListTruncated) {
    const hasStaged = trackedDirtyEntries.some((e) => e.x !== ' ');
    const hasUnstaged = trackedDirtyEntries.some((e) => e.y !== ' ');

    if (hasStaged) {
      const staged = await collectDiffSource({
        cwd: worktree.path,
        diffArgs: ['-c', 'core.quotepath=false', 'diff', '--cached', '-U0', '--no-color', '--no-ext-diff', '--no-renames'],
        nameOnlyArgs: ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '-z', '--no-renames'],
        source: 'staged',
        worktreeLabel: worktree.label,
        options,
      });
      mergeFileMaps(filesMap, staged.files);
      if (staged.diffTruncated) {
        diffTruncated = true;
        if (staged.warning) warnings.push(staged.warning);
      }
    }

    if (hasUnstaged) {
      const unstaged = await collectDiffSource({
        cwd: worktree.path,
        diffArgs: ['-c', 'core.quotepath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames'],
        nameOnlyArgs: ['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--no-renames'],
        source: 'unstaged',
        worktreeLabel: worktree.label,
        options,
      });
      mergeFileMaps(filesMap, unstaged.files);
      if (unstaged.diffTruncated) {
        diffTruncated = true;
        if (unstaged.warning) warnings.push(unstaged.warning);
      }
    }

    for (const relPath of untrackedPaths) {
      const entry = await inspectUntrackedFile(worktree.path, relPath);
      if (entry) {
        mergeFileMaps(filesMap, new Map([[relPath, entry]]));
      }
    }
  }

  // Normalize file entries for serialization
  const files = Array.from(filesMap.values())
    .filter((entry) => !isSecretFilePath(entry.path))
    .map((entry) => {
      const sortedHunks = entry.hunks.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
      const sources = Array.from(entry.sources).sort();
      return {
        path: entry.path,
        binary: entry.binary,
        added: entry.added,
        deleted: entry.deleted,
        diffTruncated: Boolean(entry.diffTruncated),
        sources,
        changeKind: classifyChangeKind(sources),
        hunks: sortedHunks,
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  const truncated = dirtyListTruncated || diffTruncated;
  const truncationReason = warnings.length > 0 ? warnings.join(' ') : null;

  return {
    worktreeId: worktree.id,
    worktreeLabel: worktree.label,
    worktreePath: worktree.path,
    branch: worktree.branch,
    head: worktree.head,
    mergeBase,
    dirtyFileCount: totalDirtyCount,
    dirtyPaths: dirtyListTruncated ? dirtyPaths.slice(0, maxDirtyFiles) : dirtyPaths,
    hasUncommittedChanges: totalDirtyCount > 0,
    truncated,
    dirtyListTruncated,
    diffTruncated,
    truncationReason,
    scanError: null,
    warnings,
    files,
  };
}

export function classifyChangeKind(sources) {
  const set = new Set(sources);
  const hasUncommitted = set.has('staged') || set.has('unstaged');
  const hasCommitted = set.has('committed');
  const hasUntracked = set.has('untracked');

  if (hasUncommitted && hasCommitted) return 'committed+uncommitted';
  if (hasUncommitted) return 'uncommitted';
  if (hasUntracked && !hasCommitted) return 'untracked';
  if (hasCommitted) return 'committed';
  return 'uncommitted';
}

/**
 * Scan all active worktrees, computing an appropriate base ref for main worktree
 * if main has committed changes diverging from other active worktrees.
 */
export async function scanAllWorktreeHunks(activeWorktrees, defaultBase, options = {}) {
  const concurrency = Math.max(1, Number(options.concurrency) || 4);

  // If the main worktree has moved ahead of another active worktree's branch point,
  // find the oldest merge-base between main and non-main active worktrees so main's
  // diverging commits are also visible to collision analysis.
  let mainCompareBase = defaultBase?.ref || defaultBase?.oid || null;
  const mainWt = activeWorktrees.find((wt) => wt.isMain);
  const others = activeWorktrees.filter((wt) => !wt.isMain && wt.head);
  if (mainWt && mainWt.head && others.length > 0) {
    const bases = [];
    for (const other of others) {
      const mb = await computeMergeBase(mainWt.path, mainWt.head, other.head, options);
      if (mb && mb !== mainWt.head) {
        bases.push(mb);
      }
    }
    if (bases.length === 1) {
      mainCompareBase = bases[0];
    } else if (bases.length > 1) {
      let common = bases[0];
      for (let i = 1; i < bases.length; i += 1) {
        const nextCommon = await computeMergeBase(mainWt.path, common, bases[i], options);
        if (nextCommon) common = nextCommon;
      }
      mainCompareBase = common;
    }
  }

  const results = new Array(activeWorktrees.length);
  let cursor = 0;

  async function worker() {
    while (cursor < activeWorktrees.length) {
      const idx = cursor;
      cursor += 1;
      const wt = activeWorktrees[idx];
      const baseRef = wt.isMain ? mainCompareBase : (defaultBase?.ref || defaultBase?.oid || null);
      try {
        results[idx] = await scanWorktreeHunks(wt, { baseRef }, options);
      } catch (err) {
        if (options.signal?.aborted || err?.name === 'AbortError') {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        const warning = `Failed to scan worktree ${wt.label} (${wt.path}): ${message}`;
        results[idx] = {
          worktreeId: wt.id,
          worktreeLabel: wt.label,
          worktreePath: wt.path,
          branch: wt.branch,
          head: wt.head,
          mergeBase: null,
          dirtyFileCount: 0,
          dirtyPaths: [],
          hasUncommittedChanges: false,
          truncated: true,
          dirtyListTruncated: true,
          diffTruncated: false,
          truncationReason: warning,
          scanError: message,
          warnings: [warning],
          files: [],
        };
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, activeWorktrees.length) }, () => worker());
  await Promise.all(workers);
  return results;
}
