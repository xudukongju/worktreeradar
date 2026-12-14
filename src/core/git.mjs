import { execFile, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const DEFAULT_GIT_TIMEOUT_MS = 10_000;
/**
 * Maximum stdout/stderr buffer for standard buffered `execGit` calls
 * (status, rev-parse, merge-tree, worktree list). Independent from
 * `DEFAULT_DIFF_MAX_BYTES` and `MAX_VIRTUAL_BLOB_BYTES`.
 */
export const DEFAULT_GIT_MAX_BUFFER = 16 * 1024 * 1024;
/**
 * Maximum stdout bytes read from a single streaming `git diff -U0` invocation
 * before cleanly terminating and falling back to `--name-only -z` file-level
 * collision tracking. Independent from `MAX_VIRTUAL_BLOB_BYTES`.
 */
export const DEFAULT_DIFF_MAX_BYTES = 16 * 1024 * 1024;
export const MIN_MERGE_TREE_MAJOR = 2;
export const MIN_MERGE_TREE_MINOR = 38;

export function extractGitSubcommand(args = []) {
  const list = Array.isArray(args) ? args : [];
  let i = 0;
  while (i < list.length) {
    const token = String(list[i] ?? '');
    if (token === '--no-optional-locks' || token === '--bare' || token === '--no-pager') {
      i += 1;
      continue;
    }
    if (token === '-c' || token === '-C' || token === '--git-dir' || token === '--work-tree' || token === '--namespace') {
      i += 2;
      continue;
    }
    if (token.startsWith('--git-dir=') || token.startsWith('--work-tree=')) {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) {
      i += 1;
      continue;
    }
    return token;
  }
  return list[0] ? String(list[0]) : 'git';
}

export class GitCommandError extends Error {
  constructor(message, { args, cwd, exitCode, signal, stdout, stderr, timedOut, code } = {}) {
    super(message);
    this.name = 'GitCommandError';
    this.args = args ?? [];
    this.cwd = cwd ?? '';
    this.exitCode = exitCode ?? null;
    this.signal = signal ?? null;
    this.stdout = stdout ?? '';
    this.stderr = stderr ?? '';
    this.timedOut = Boolean(timedOut);
    this.code = code ?? null;
  }
}

export function buildGitEnv(extraEnv) {
  return {
    ...process.env,
    LC_ALL: 'C',
    LANG: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    ...(extraEnv || {}),
  };
}

export function canonicalPath(targetPath) {
  const abs = resolve(targetPath);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/**
 * Normalize a path that already came from Git (which always uses '/' separators on every OS).
 * Strips a leading './' without corrupting literal backslash characters on POSIX filesystems.
 */
export function normalizeGitPath(filePath) {
  return String(filePath || '').replace(/^\.\//, '');
}

/**
 * Convert an OS-relative filesystem path (e.g. from `path.relative`) to Git's POSIX path form.
 * Only translates '\' to '/' when the host path separator is '\' (Windows), preserving literal
 * backslashes in POSIX filenames.
 */
export function toPosixPath(filePath, platformSep = sep) {
  const raw = String(filePath || '');
  const converted = platformSep === '\\' ? raw.replace(/\\/g, '/') : raw;
  return converted.replace(/^\.\//, '');
}

/**
 * Execute git safely via execFile with shell: false and --no-optional-locks.
 * Never interpolates shell strings.
 */
export function execGit(args, options = {}) {
  const {
    cwd = process.cwd(),
    env,
    timeout = DEFAULT_GIT_TIMEOUT_MS,
    maxBuffer = DEFAULT_GIT_MAX_BUFFER,
    allowExitCodes = [0],
    signal,
    noOptionalLocks = true,
    encoding = 'utf8',
  } = options;

  const fullArgs = noOptionalLocks ? ['--no-optional-locks', ...args] : [...args];
  const mergedEnv = buildGitEnv(env);

  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      fullArgs,
      {
        cwd,
        env: mergedEnv,
        shell: false,
        timeout,
        maxBuffer,
        windowsHide: true,
        encoding,
        signal,
      },
      (error, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : (stdout ? stdout.toString('utf8') : '');
        const errStr = typeof stderr === 'string' ? stderr : (stderr ? stderr.toString('utf8') : '');

        if (!error) {
          resolvePromise({ exitCode: 0, stdout: outStr, stderr: errStr });
          return;
        }

        const exitCode = typeof error.code === 'number' ? error.code : null;
        if (exitCode !== null && allowExitCodes.includes(exitCode)) {
          resolvePromise({ exitCode, stdout: outStr, stderr: errStr });
          return;
        }

        const timedOut = Boolean(error.killed && error.signal === 'SIGTERM' && !signal?.aborted);
        const subcmd = extractGitSubcommand(args);
        const reason = error.code === 'ENOENT'
          ? 'git executable not found in PATH'
          : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
            ? `output exceeded ${Math.round(maxBuffer / (1024 * 1024))}MB buffer limit (${error.code})`
            : timedOut
              ? `timed out after ${timeout}ms`
              : errStr.trim() || error.message;

        rejectPromise(
          new GitCommandError(`git ${subcmd} failed: ${reason}`, {
            args: fullArgs,
            cwd,
            exitCode,
            signal: error.signal || null,
            stdout: outStr,
            stderr: errStr,
            timedOut,
            code: typeof error.code === 'string' ? error.code : null,
          }),
        );
      },
    );
  });
}

/**
 * Execute git via spawn with shell: false and a hard byte cap on stdout.
 * When stdout exceeds `maxBytes`, cleanly terminates git and resolves with `{ truncated: true }`
 * instead of throwing an unhandled maxBuffer crash.
 */
export function execGitBounded(args, options = {}) {
  const {
    cwd = process.cwd(),
    env,
    timeout = DEFAULT_GIT_TIMEOUT_MS,
    maxBytes = DEFAULT_DIFF_MAX_BYTES,
    allowExitCodes = [0],
    signal,
    noOptionalLocks = true,
  } = options;

  const fullArgs = noOptionalLocks ? ['--no-optional-locks', ...args] : [...args];
  const mergedEnv = buildGitEnv(env);
  const subcmd = extractGitSubcommand(args);

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', fullArgs, {
      cwd,
      env: mergedEnv,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const maxStderrBytes = 256 * 1024;
    let settled = false;
    let timedOut = false;
    let truncated = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const finish = (res) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(res);
    };

    const timer = timeout > 0
      ? setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, timeout)
      : null;

    const onAbort = () => {
      child.kill('SIGTERM');
      const err = new Error('WorktreeRadar scan aborted');
      err.name = 'AbortError';
      fail(err);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBytes) {
        truncated = true;
        stdoutChunks.length = 0;
        child.kill('SIGTERM');
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= maxStderrBytes) return;
      stderrBytes += chunk.length;
      stderrChunks.push(chunk);
    });

    child.on('error', (error) => {
      const reason = error.code === 'ENOENT'
        ? 'git executable not found in PATH'
        : error.message;
      fail(
        new GitCommandError(`git ${subcmd} failed: ${reason}`, {
          args: fullArgs,
          cwd,
          exitCode: null,
          code: typeof error.code === 'string' ? error.code : null,
        }),
      );
    });

    child.on('close', (code, termSignal) => {
      if (settled) return;
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (truncated) {
        finish({
          exitCode: code,
          stdout: '',
          stderr,
          truncated: true,
          bytesRead: stdoutBytes,
        });
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      if (code !== null && allowExitCodes.includes(code)) {
        finish({
          exitCode: code,
          stdout,
          stderr,
          truncated: false,
          bytesRead: stdoutBytes,
        });
        return;
      }
      fail(
        new GitCommandError(
          `git ${subcmd} failed: ${timedOut ? `timed out after ${timeout}ms` : (stderr.trim() || `exit code ${code}`)}`,
          {
            args: fullArgs,
            cwd,
            exitCode: code,
            signal: termSignal,
            stdout,
            stderr,
            timedOut,
          },
        ),
      );
    });
  });
}

/**
 * Execute git safely via spawn with shell: false, writing binary/text stdin.
 * Used for isolated `git hash-object -w --stdin` into temporary ODB.
 */
export function execGitWithStdin(args, inputBuffer, options = {}) {
  const {
    cwd = process.cwd(),
    env,
    timeout = DEFAULT_GIT_TIMEOUT_MS,
    allowExitCodes = [0],
    signal,
    noOptionalLocks = true,
  } = options;

  const fullArgs = noOptionalLocks ? ['--no-optional-locks', ...args] : [...args];
  const mergedEnv = buildGitEnv(env);

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', fullArgs, {
      cwd,
      env: mergedEnv,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timedOut = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const timer = timeout > 0
      ? setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, timeout)
      : null;

    const subcmd = extractGitSubcommand(args);

    const onAbort = () => {
      child.kill('SIGTERM');
      const err = new Error('WorktreeRadar scan aborted');
      err.name = 'AbortError';
      fail(err);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    child.on('error', (error) => {
      fail(
        new GitCommandError(`git ${subcmd} failed: ${error.message}`, {
          args: fullArgs,
          cwd,
          exitCode: null,
          code: typeof error.code === 'string' ? error.code : null,
        }),
      );
    });

    child.on('close', (code, termSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code !== null && allowExitCodes.includes(code)) {
        resolvePromise({ exitCode: code, stdout, stderr });
        return;
      }
      fail(
        new GitCommandError(
          `git ${subcmd} failed: ${timedOut ? `timed out after ${timeout}ms` : (stderr.trim() || `exit code ${code}`)}`,
          {
            args: fullArgs,
            cwd,
            exitCode: code,
            signal: termSignal,
            stdout,
            stderr,
            timedOut,
          },
        ),
      );
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when git exits early; handled on close
    });
    if (inputBuffer && inputBuffer.length > 0) {
      child.stdin.end(inputBuffer);
    } else {
      child.stdin.end();
    }
  });
}

export function parseGitVersion(versionText) {
  const raw = String(versionText || '').trim();
  const match = raw.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) {
    return {
      raw,
      major: 0,
      minor: 0,
      patch: 0,
      supportsMergeTreeWriteTree: false,
    };
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = match[3] ? Number.parseInt(match[3], 10) : 0;
  return {
    raw,
    major,
    minor,
    patch,
    supportsMergeTreeWriteTree: isMergeTreeSupported({ major, minor }),
  };
}

export function isMergeTreeSupported(version) {
  if (!version || typeof version.major !== 'number' || typeof version.minor !== 'number') {
    return false;
  }
  if (version.major > MIN_MERGE_TREE_MAJOR) return true;
  return version.major === MIN_MERGE_TREE_MAJOR && version.minor >= MIN_MERGE_TREE_MINOR;
}

export async function getGitVersion(cwd = process.cwd(), options = {}) {
  if (options.gitVersionOverride) {
    return parseGitVersion(options.gitVersionOverride);
  }
  const { stdout } = await execGit(['--version'], {
    cwd,
    timeout: options.timeout,
    signal: options.signal,
    noOptionalLocks: false,
  });
  return parseGitVersion(stdout);
}

export async function getGitCommonDir(cwd, options = {}) {
  const { stdout } = await execGit(['rev-parse', '--git-common-dir'], {
    cwd,
    timeout: options.timeout,
    signal: options.signal,
  });
  const raw = stdout.trim();
  return canonicalPath(resolve(cwd, raw));
}

export async function getGitTopLevel(cwd, options = {}) {
  const { stdout } = await execGit(['rev-parse', '--show-toplevel'], {
    cwd,
    timeout: options.timeout,
    signal: options.signal,
  });
  return canonicalPath(stdout.trim());
}

/**
 * Check whether `canonicalTarget` is strictly contained within `canonicalRoot`
 * (neither equal to root nor escaping via `..` or cross-drive absolute paths).
 */
export function isStrictlyInsideRoot(canonicalRoot, canonicalTarget) {
  if (!canonicalRoot || !canonicalTarget) return false;
  const rel = relative(canonicalRoot, canonicalTarget);
  if (!rel || isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
    return false;
  }
  return true;
}

/**
 * Resolve a relative path under `rootDir` while defending against both intermediate
 * and leaf symlinks escaping the worktree root:
 * 1. Rejects empty, NUL-containing, absolute, `.` or `..` segments.
 * 2. Runs `lstat` on EVERY path segment from `rootDir` down to the target, rejecting
 *    any symbolic link (intermediate directory or leaf) and requiring intermediate
 *    segments to be real directories.
 * 3. Verifies `realpath(target)` remains strictly inside `canonicalRoot`.
 *
 * Returns `{ absPath, realPath, stat }` or `null` if missing, symlinked, or out of bounds.
 */
export async function resolveContainedPathNoSymlinks(rootDir, relPath, canonicalRoot = null) {
  if (!rootDir || typeof relPath !== 'string') return null;
  const trimmed = relPath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  if (isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
    return null;
  }
  const segments = trimmed.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').split('/');
  if (segments.length === 0 || segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }

  let rootReal = canonicalRoot;
  if (!rootReal) {
    try {
      rootReal = await realpath(rootDir);
    } catch {
      return null;
    }
  }

  let cursor = rootDir;
  let finalStat = null;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = join(cursor, segments[i]);
    let st;
    try {
      st = await lstat(cursor);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) {
      return null;
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      return null;
    }
    finalStat = st;
  }

  let targetReal;
  try {
    targetReal = await realpath(cursor);
  } catch {
    return null;
  }
  if (!isStrictlyInsideRoot(rootReal, targetReal)) {
    return null;
  }

  return {
    absPath: cursor,
    realPath: targetReal,
    stat: finalStat,
  };
}
