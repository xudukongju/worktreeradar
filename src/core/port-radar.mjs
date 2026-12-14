import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { resolveContainedPathNoSymlinks } from './git.mjs';

export const DEFAULT_PORT_PROBE_TIMEOUT_MS = 1500;
const MAX_CONFIG_PARSE_BYTES = 256 * 1024;
const MAX_PROBE_BUFFER_BYTES = 2 * 1024 * 1024;

/**
 * Strict key whitelist for extracting pure integer ports from `.env*` / `.dev.vars`.
 * SECURITY CONTRACT: Any key outside this whitelist is immediately ignored and its
 * value is NEVER inspected, retained, or emitted. Any non-integer value is also dropped.
 */
export const ENV_PORT_KEY_WHITELIST = Object.freeze([
  'PORT',
  'DEV_PORT',
  'VITE_PORT',
  'APP_PORT',
  'SERVER_PORT',
  'NEXT_PUBLIC_PORT',
  'API_PORT',
  'WEB_PORT',
  'WRANGLER_PORT',
]);

const ENV_PORT_KEY_SET = new Set(ENV_PORT_KEY_WHITELIST);

const ENV_PORT_FILES = Object.freeze([
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.dev.vars',
]);

const WRANGLER_FILES = Object.freeze([
  'wrangler.toml',
  'wrangler.jsonc',
  'wrangler.json',
]);

const JS_CONFIG_FILES = Object.freeze([
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.cjs',
  'next.config.js',
  'next.config.mjs',
  'next.config.ts',
  'next.config.cjs',
  'astro.config.js',
  'astro.config.mjs',
  'astro.config.ts',
  'astro.config.cjs',
]);

const COMPOSE_FILES = Object.freeze([
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
]);

export function parseValidPortNumber(raw) {
  const str = String(raw ?? '').trim();
  if (!/^[1-9]\d{0,4}$/.test(str)) return null;
  const num = Number.parseInt(str, 10);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return num;
}

function stripTomlLineComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\'') inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '\'') {
      inSingle = true;
      continue;
    }
    if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function updateTomlInlineDepth(segment, currentDepth) {
  let depth = currentDepth;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\'') inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '\'') {
      inSingle = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
  }
  return depth;
}

function stripJsonCommentsAndTrailingCommas(text) {
  let out = '';
  let inString = false;
  let quote = '';
  let i = 0;
  const str = String(text || '');

  while (i < str.length) {
    const ch = str[i];
    const next = str[i + 1];

    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < str.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        inString = false;
        quote = '';
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === '\'' || ch === '`') {
      inString = true;
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < str.length && str[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < str.length && !(str[i] === '*' && str[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.replace(/,\s*([}\]])/g, '$1');
}

/**
 * Parse `[dev] port = <n>` from `wrangler.toml` or `dev.port` from `wrangler.jsonc` / `wrangler.json`.
 */
export function parseWranglerPorts(text, fileName = 'wrangler.toml') {
  const results = [];
  const raw = String(text || '');

  if (fileName.endsWith('.json') || fileName.endsWith('.jsonc')) {
    try {
      const cleaned = stripJsonCommentsAndTrailingCommas(raw);
      const parsed = JSON.parse(cleaned);
      const rootPort = parseValidPortNumber(parsed?.dev?.port);
      if (rootPort !== null) {
        results.push({ port: rootPort, source: fileName, sourceDetail: 'dev.port' });
      }
      if (parsed?.env && typeof parsed.env === 'object') {
        for (const [envName, envObj] of Object.entries(parsed.env)) {
          const envPort = parseValidPortNumber(envObj?.dev?.port);
          if (envPort !== null) {
            results.push({ port: envPort, source: fileName, sourceDetail: `env.${envName}.dev.port` });
          }
        }
      }
      return results;
    } catch {
      // Fallback regex on dev block for lenient jsonc
      const devBlock = raw.match(/"dev"\s*:\s*\{([^}]*)\}/);
      if (devBlock) {
        const portMatch = devBlock[1].match(/"port"\s*:\s*(\d{1,5})\b/);
        const p = portMatch ? parseValidPortNumber(portMatch[1]) : null;
        if (p !== null) {
          results.push({ port: p, source: fileName, sourceDetail: 'dev.port' });
        }
      }
      return results;
    }
  }

  // TOML line-by-line state machine (supports [dev], [env.<name>.dev], dotted keys, single/multiline inline tables)
  let currentSection = '';
  let inInlineDevTable = false;
  let inlineDevDepth = 0;
  let inlineDevDetail = 'dev.port';
  let inlineDevBuffer = '';

  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    const noComment = stripTomlLineComment(line).trim();
    if (!noComment) continue;

    if (inInlineDevTable) {
      inlineDevBuffer += `\n${noComment}`;
      inlineDevDepth = updateTomlInlineDepth(noComment, inlineDevDepth);
      if (inlineDevDepth <= 0) {
        const inlinePort = inlineDevBuffer.match(/\bport\s*=\s*(\d{1,5})\b/);
        if (inlinePort) {
          const port = parseValidPortNumber(inlinePort[1]);
          if (port !== null) {
            results.push({ port, source: fileName, sourceDetail: inlineDevDetail });
          }
        }
        inInlineDevTable = false;
        inlineDevDepth = 0;
        inlineDevBuffer = '';
      }
      continue;
    }

    const sectionMatch = noComment.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim();
      continue;
    }

    if (currentSection === 'dev' || /^env\.[^.]+\.dev$/.test(currentSection)) {
      const kv = noComment.match(/^port\s*=\s*(\d{1,5})\b/);
      if (kv) {
        const port = parseValidPortNumber(kv[1]);
        if (port !== null) {
          results.push({ port, source: fileName, sourceDetail: `${currentSection}.port` });
        }
      }
      continue;
    }

    // Dotted key forms: `dev.port = 8787` (root or inside [env.<name>]) or `env.<name>.dev.port = 8788`
    if (currentSection === '' || /^env\.[^.]+$/.test(currentSection)) {
      const dottedDev = noComment.match(/^dev\.port\s*=\s*(\d{1,5})\b/);
      if (dottedDev) {
        const port = parseValidPortNumber(dottedDev[1]);
        if (port !== null) {
          const detail = currentSection ? `${currentSection}.dev.port` : 'dev.port';
          results.push({ port, source: fileName, sourceDetail: detail });
        }
        continue;
      }

      if (currentSection === '') {
        const dottedEnvDev = noComment.match(/^(env\.[^.\s]+\.dev)\.port\s*=\s*(\d{1,5})\b/);
        if (dottedEnvDev) {
          const port = parseValidPortNumber(dottedEnvDev[2]);
          if (port !== null) {
            results.push({ port, source: fileName, sourceDetail: `${dottedEnvDev[1]}.port` });
          }
          continue;
        }
      }

      const inlineHead = noComment.match(/^dev\s*=\s*(\{.*)$/);
      if (inlineHead) {
        const detail = currentSection ? `${currentSection}.dev.port` : 'dev.port';
        const body = inlineHead[1];
        const depth = updateTomlInlineDepth(body, 0);
        if (depth <= 0) {
          const inlinePort = body.match(/\bport\s*=\s*(\d{1,5})\b/);
          if (inlinePort) {
            const port = parseValidPortNumber(inlinePort[1]);
            if (port !== null) {
              results.push({ port, source: fileName, sourceDetail: detail });
            }
          }
        } else {
          inInlineDevTable = true;
          inlineDevDepth = depth;
          inlineDevDetail = detail;
          inlineDevBuffer = body;
        }
      }
    }
  }

  return results;
}

/**
 * Parse dev-server ports declared in `package.json` scripts (`--port`, `-p`, `PORT=`).
 */
export function parsePackageJsonPorts(text, fileName = 'package.json') {
  const results = [];
  let pkg;
  try {
    pkg = JSON.parse(String(text || ''));
  } catch {
    return results;
  }

  if (!pkg || typeof pkg.scripts !== 'object' || pkg.scripts === null) {
    return results;
  }

  for (const [scriptName, cmd] of Object.entries(pkg.scripts)) {
    if (typeof cmd !== 'string' || !cmd.trim()) continue;
    const foundPorts = new Set();

    const longFlagRe = /(?:^|[\s"'])--port(?:=|\s+)["']?(\d{1,5})["']?(?=\s|$|&&|;|\||,)/g;
    for (const m of cmd.matchAll(longFlagRe)) {
      const p = parseValidPortNumber(m[1]);
      if (p !== null) foundPorts.add(p);
    }

    const shortFlagRe = /(?:^|[\s"'])-p(?:=|\s+)["']?(\d{1,5})["']?(?=\s|$|&&|;|\||,)/g;
    for (const m of cmd.matchAll(shortFlagRe)) {
      const p = parseValidPortNumber(m[1]);
      if (p !== null) foundPorts.add(p);
    }

    const envAssignRe = /(?:^|[\s;&|"'])(PORT|DEV_PORT|VITE_PORT|APP_PORT|SERVER_PORT|NEXT_PUBLIC_PORT|API_PORT|WEB_PORT|WRANGLER_PORT)=["']?(\d{1,5})["']?(?=\s|$|&&|;|\||,)/g;
    for (const m of cmd.matchAll(envAssignRe)) {
      const p = parseValidPortNumber(m[2]);
      if (p !== null) foundPorts.add(p);
    }

    for (const port of Array.from(foundPorts).sort((a, b) => a - b)) {
      results.push({
        port,
        source: fileName,
        sourceDetail: `scripts.${scriptName}`,
      });
    }
  }

  return results;
}

function extractNamedObjectBlocks(text, names) {
  const blocks = [];
  const headRe = new RegExp(`\\b(${names.join('|')})\\s*:\\s*\\{`, 'g');
  for (const match of text.matchAll(headRe)) {
    const name = match[1];
    const openBraceIdx = match.index + match[0].length - 1;
    let depth = 0;
    let inStr = false;
    let quote = '';
    let topLevelBody = '';

    for (let i = openBraceIdx; i < text.length; i += 1) {
      const ch = text[i];
      if (inStr) {
        if (depth === 1) topLevelBody += ch;
        if (ch === '\\' && i + 1 < text.length) {
          i += 1;
          if (depth === 1) topLevelBody += text[i];
          continue;
        }
        if (ch === quote) {
          inStr = false;
          quote = '';
        }
        continue;
      }
      if (ch === '"' || ch === '\'' || ch === '`') {
        inStr = true;
        quote = ch;
        if (depth === 1) topLevelBody += ch;
        continue;
      }
      if (ch === '{') {
        depth += 1;
        continue;
      }
      if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          blocks.push({ name, topLevelBody });
          break;
        }
        continue;
      }
      if (depth === 1) {
        topLevelBody += ch;
      }
    }
  }
  return blocks;
}

/**
 * Parse `server.port` / `preview.port` / `devServer.port` from Vite / Next / Astro JS/TS configs.
 */
export function parseJsConfigPorts(text, fileName = 'vite.config.ts') {
  const results = [];
  const cleaned = stripJsonCommentsAndTrailingCommas(String(text || ''));
  const blocks = extractNamedObjectBlocks(cleaned, ['server', 'preview', 'devServer']);

  for (const { name: section, topLevelBody } of blocks) {
    const portDirect = topLevelBody.match(/\bport\s*:\s*(\d{1,5})\b/);
    const portFallback = !portDirect
      ? topLevelBody.match(/\bport\s*:[^,\n}]*(?:\|\||\?\?)\s*(\d{1,5})\b/)
      : null;
    const rawNum = portDirect ? portDirect[1] : (portFallback ? portFallback[1] : null);
    const port = rawNum ? parseValidPortNumber(rawNum) : null;
    if (port !== null) {
      results.push({
        port,
        source: fileName,
        sourceDetail: `${section}.port`,
      });
    }
  }

  return results;
}

function resolveComposeEnvDefaults(rawSpec) {
  return String(rawSpec || '').replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]+)\}/g, '$1');
}

function parseComposeHostPortToken(rawToken) {
  const token = resolveComposeEnvDefaults(rawToken).trim();
  const rangeMatch = token.match(/^(\d{1,5})-(\d{1,5})$/);
  if (rangeMatch) {
    const start = parseValidPortNumber(rangeMatch[1]);
    const end = parseValidPortNumber(rangeMatch[2]);
    if (start !== null && end !== null && start <= end) {
      return { port: start, range: `${start}-${end}` };
    }
    return null;
  }
  const single = parseValidPortNumber(token);
  return single !== null ? { port: single, range: null } : null;
}

/**
 * Parse host-mapped ports from `docker-compose.yml` / `compose.yaml`.
 */
export function parseDockerComposePorts(text, fileName = 'docker-compose.yml') {
  const results = [];
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');

  let inPortsBlock = false;
  let portsIndent = -1;

  for (const rawLine of lines) {
    const noComment = rawLine.replace(/\s+#.*$/, '').replace(/^#.*$/, '');
    if (!noComment.trim()) continue;

    const indent = noComment.match(/^(\s*)/)[1].length;
    const trimmed = noComment.trim();

    if (/^ports\s*:\s*$/.test(trimmed)) {
      inPortsBlock = true;
      portsIndent = indent;
      continue;
    }

    if (inPortsBlock) {
      if (indent <= portsIndent && !trimmed.startsWith('-')) {
        inPortsBlock = false;
      } else if (indent < portsIndent) {
        inPortsBlock = false;
      }
    }

    if (!inPortsBlock) continue;

    // Long syntax: `published: 3000`, `- published: "${PORT:-3009}"`, or `published: "8000-8010"`
    const pubMatch = trimmed.match(/^(?:-\s*)?published\s*:\s*["']?([^"'\s]+)["']?$/);
    if (pubMatch) {
      const parsed = parseComposeHostPortToken(pubMatch[1]);
      if (parsed !== null) {
        results.push({
          port: parsed.port,
          source: fileName,
          sourceDetail: parsed.range ? `ports.published (${parsed.range})` : 'ports.published',
        });
      }
      continue;
    }

    // Short syntax: `- "3000:3000"`, `- 127.0.0.1:8080:80/tcp`, `- "${PORT:-3009}:3009"`, `- "8000-8010:8000-8010"`
    const shortMatch = trimmed.match(/^-\s*["']?([^"'\s]+)["']?$/);
    if (!shortMatch) continue;
    const resolvedSpec = resolveComposeEnvDefaults(shortMatch[1]).replace(/\/(?:tcp|udp)$/i, '');
    if (!resolvedSpec.includes(':')) continue;

    // Strip container port segment (after last colon)
    const lastColon = resolvedSpec.lastIndexOf(':');
    const hostPart = resolvedSpec.slice(0, lastColon);
    const hostPortToken = hostPart.includes(':')
      ? hostPart.slice(hostPart.lastIndexOf(':') + 1)
      : hostPart;

    const parsed = parseComposeHostPortToken(hostPortToken);
    if (parsed !== null) {
      results.push({
        port: parsed.port,
        source: fileName,
        sourceDetail: parsed.range ? `ports (${parsed.range})` : 'ports',
      });
    }
  }

  return results;
}

/**
 * Parse pure integer port numbers from `.env*` / `.dev.vars` files ONLY for whitelisted keys.
 * SECURITY CONTRACT: Non-whitelisted keys and any non-pure-integer values are discarded
 * immediately; zero environment variable strings or secret values are ever retained or returned.
 */
export function parseEnvPortDeclarations(text, fileName = '.env') {
  const results = [];
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;

    const key = match[1];
    if (!ENV_PORT_KEY_SET.has(key)) continue;

    let rawVal = match[2].trim();
    // Strip trailing inline comment preceded by whitespace
    rawVal = rawVal.replace(/\s+#.*$/, '').trim();
    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2)
      || (rawVal.startsWith('\'') && rawVal.endsWith('\'') && rawVal.length >= 2)
    ) {
      rawVal = rawVal.slice(1, -1).trim();
    }

    const port = parseValidPortNumber(rawVal);
    if (port !== null) {
      results.push({
        port,
        source: fileName,
        sourceDetail: key,
      });
    }
  }

  return results;
}

async function readSmallConfigFile(worktreePath, relFile, canonicalRoot = null) {
  const resolved = await resolveContainedPathNoSymlinks(worktreePath, relFile, canonicalRoot);
  if (!resolved) return null;
  const { absPath, stat: st } = resolved;
  if (!st.isFile() || st.size > MAX_CONFIG_PARSE_BYTES) {
    return null;
  }
  try {
    return await readFile(absPath, 'utf8');
  } catch {
    return null;
  }
}

export async function collectWorktreePortDeclarations(worktree) {
  const found = [];
  let canonicalRoot = null;
  try {
    canonicalRoot = await realpath(worktree.path);
  } catch {
    return found;
  }

  // 1. package.json
  const pkgText = await readSmallConfigFile(worktree.path, 'package.json', canonicalRoot);
  if (pkgText !== null) {
    found.push(...parsePackageJsonPorts(pkgText, 'package.json'));
  }

  // 2. wrangler.toml / wrangler.jsonc / wrangler.json
  for (const fileName of WRANGLER_FILES) {
    const text = await readSmallConfigFile(worktree.path, fileName, canonicalRoot);
    if (text !== null) {
      found.push(...parseWranglerPorts(text, fileName));
    }
  }

  // 3. vite / next / astro configs
  for (const fileName of JS_CONFIG_FILES) {
    const text = await readSmallConfigFile(worktree.path, fileName, canonicalRoot);
    if (text !== null) {
      found.push(...parseJsConfigPorts(text, fileName));
    }
  }

  // 4. docker-compose / compose
  for (const fileName of COMPOSE_FILES) {
    const text = await readSmallConfigFile(worktree.path, fileName, canonicalRoot);
    if (text !== null) {
      found.push(...parseDockerComposePorts(text, fileName));
    }
  }

  // 5. .env* / .dev.vars (strict pure-port whitelist only — zero secret values)
  for (const fileName of ENV_PORT_FILES) {
    const text = await readSmallConfigFile(worktree.path, fileName, canonicalRoot);
    if (text !== null) {
      found.push(...parseEnvPortDeclarations(text, fileName));
    }
  }

  // Deduplicate within one worktree
  const dedup = new Map();
  for (const item of found) {
    const key = `${item.port}\0${item.source}\0${item.sourceDetail}`;
    if (!dedup.has(key)) {
      dedup.set(key, {
        port: item.port,
        worktreeId: worktree.id,
        worktreeLabel: worktree.label,
        branch: worktree.branch,
        source: item.source,
        sourceDetail: item.sourceDetail,
      });
    }
  }

  return Array.from(dedup.values()).sort(
    (a, b) => a.port - b.port
      || a.source.localeCompare(b.source)
      || a.sourceDetail.localeCompare(b.sourceDetail),
  );
}

// --- Read-only OS listening port parsers ---

/**
 * Parse output of `lsof -nP -iTCP -sTCP:LISTEN -F pcn` (macOS / Linux).
 */
export function parseLsofListenOutput(stdout) {
  const lines = String(stdout || '').replace(/\r\n/g, '\n').split('\n');
  const seen = new Map();
  let currentPid = null;
  let currentProcess = null;

  for (const line of lines) {
    if (!line) continue;
    const prefix = line[0];
    const value = line.slice(1).trim();
    if (prefix === 'p') {
      const pidNum = Number.parseInt(value, 10);
      currentPid = Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null;
      currentProcess = null;
    } else if (prefix === 'c') {
      currentProcess = value || null;
    } else if (prefix === 'n') {
      const portMatch = value.match(/:(\d{2,5})(?:\s|$)/);
      if (!portMatch) continue;
      const port = parseValidPortNumber(portMatch[1]);
      if (port === null) continue;
      const key = `${port}:${currentPid ?? ''}:${currentProcess ?? ''}`;
      if (!seen.has(key)) {
        seen.set(key, {
          port,
          pid: currentPid,
          process: currentProcess,
        });
      }
    }
  }

  return Array.from(seen.values()).sort(
    (a, b) => a.port - b.port || (a.pid || 0) - (b.pid || 0),
  );
}

/**
 * Parse output of `ss -ltnp` (Linux fallback).
 */
export function parseSsListenOutput(stdout) {
  const lines = String(stdout || '').replace(/\r\n/g, '\n').split('\n');
  const seen = new Map();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('LISTEN')) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 4) continue;

    const localAddr = cols[3];
    const portMatch = localAddr.match(/:(\d{2,5})$/);
    if (!portMatch) continue;
    const port = parseValidPortNumber(portMatch[1]);
    if (port === null) continue;

    const procMatch = trimmed.match(/users:\(\("([^"]+)",pid=(\d+)/);
    const processName = procMatch ? procMatch[1] : null;
    const pid = procMatch ? Number.parseInt(procMatch[2], 10) : null;

    const key = `${port}:${pid ?? ''}:${processName ?? ''}`;
    if (!seen.has(key)) {
      seen.set(key, {
        port,
        pid: Number.isInteger(pid) ? pid : null,
        process: processName,
      });
    }
  }

  return Array.from(seen.values()).sort(
    (a, b) => a.port - b.port || (a.pid || 0) - (b.pid || 0),
  );
}

/**
 * Parse output of `netstat -ano -p TCP` (Windows).
 */
export function parseNetstatWindowsOutput(stdout) {
  const lines = String(stdout || '').replace(/\r\n/g, '\n').split('\n');
  const seen = new Map();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!/^TCP\s+/i.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 5) continue;

    const state = cols[3].toUpperCase();
    if (state !== 'LISTENING') continue;

    const localAddr = cols[1];
    const portMatch = localAddr.match(/:(\d{2,5})$/);
    if (!portMatch) continue;
    const port = parseValidPortNumber(portMatch[1]);
    if (port === null) continue;

    const pidNum = Number.parseInt(cols[4], 10);
    const pid = Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null;
    const key = `${port}:${pid ?? ''}`;
    if (!seen.has(key)) {
      seen.set(key, {
        port,
        pid,
        process: null,
      });
    }
  }

  return Array.from(seen.values()).sort(
    (a, b) => a.port - b.port || (a.pid || 0) - (b.pid || 0),
  );
}

function runReadOnlyCommand(cmd, args, { timeout, signal }) {
  return new Promise((resolvePromise) => {
    execFile(
      cmd,
      args,
      {
        shell: false,
        timeout,
        maxBuffer: MAX_PROBE_BUFFER_BYTES,
        windowsHide: true,
        encoding: 'utf8',
        signal,
      },
      (error, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : (stdout ? stdout.toString('utf8') : '');
        const errStr = typeof stderr === 'string' ? stderr : (stderr ? stderr.toString('utf8') : '');
        if (!error) {
          resolvePromise({ ok: true, exitCode: 0, stdout: outStr, stderr: errStr, code: null });
          return;
        }
        resolvePromise({
          ok: false,
          exitCode: typeof error.code === 'number' ? error.code : null,
          stdout: outStr,
          stderr: errStr,
          code: typeof error.code === 'string' ? error.code : null,
          message: error.message,
        });
      },
    );
  });
}

/**
 * Probe local TCP listening sockets in strictly read-only mode with a short timeout (<= 1500ms).
 * Never kills processes and never throws — degrades gracefully to `{ status: 'unavailable' }`.
 */
export async function probeActiveListeners(options = {}) {
  const timeout = Number.isInteger(options.timeout) && options.timeout > 0
    ? Math.min(options.timeout, DEFAULT_PORT_PROBE_TIMEOUT_MS)
    : DEFAULT_PORT_PROBE_TIMEOUT_MS;
  const platform = options.platform || process.platform;

  if (typeof options.listenerProbe === 'function') {
    try {
      const injected = await options.listenerProbe({ timeout, signal: options.signal, platform });
      const rawListeners = Array.isArray(injected?.listeners) ? injected.listeners : [];
      const normalized = rawListeners
        .map((item) => {
          const port = parseValidPortNumber(item?.port);
          if (port === null) return null;
          return {
            port,
            pid: Number.isInteger(item?.pid) ? item.pid : null,
            process: typeof item?.process === 'string' && item.process ? item.process : null,
          };
        })
        .filter(Boolean);
      return {
        status: injected?.status || 'ok',
        tool: injected?.tool || 'custom',
        reason: injected?.reason || null,
        listeners: normalized,
      };
    } catch (err) {
      return {
        status: 'unavailable',
        tool: 'custom',
        reason: err instanceof Error ? err.message : String(err),
        listeners: [],
      };
    }
  }

  if (platform === 'win32') {
    const res = await runReadOnlyCommand('netstat', ['-ano', '-p', 'TCP'], { timeout, signal: options.signal });
    if (res.ok) {
      return {
        status: 'ok',
        tool: 'netstat',
        reason: null,
        listeners: parseNetstatWindowsOutput(res.stdout),
      };
    }
    return {
      status: 'unavailable',
      tool: 'netstat',
      reason: res.code === 'ENOENT' ? 'netstat not found in PATH' : (res.stderr.trim() || res.message || 'netstat failed'),
      listeners: [],
    };
  }

  // macOS & Linux primary: lsof
  const lsofRes = await runReadOnlyCommand(
    'lsof',
    ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'],
    { timeout, signal: options.signal },
  );
  if (lsofRes.ok) {
    return {
      status: 'ok',
      tool: 'lsof',
      reason: null,
      listeners: parseLsofListenOutput(lsofRes.stdout),
    };
  }
  // lsof exits 1 with empty stderr when zero sockets match the filter
  if (lsofRes.exitCode === 1 && !lsofRes.stderr.trim()) {
    return {
      status: 'ok',
      tool: 'lsof',
      reason: null,
      listeners: [],
    };
  }

  // Linux fallback: ss -ltnp
  if (platform === 'linux') {
    const ssRes = await runReadOnlyCommand('ss', ['-ltnp'], { timeout, signal: options.signal });
    if (ssRes.ok) {
      return {
        status: 'ok',
        tool: 'ss',
        reason: null,
        listeners: parseSsListenOutput(ssRes.stdout),
      };
    }
    return {
      status: 'unavailable',
      tool: 'ss',
      reason: ssRes.code === 'ENOENT'
        ? 'neither lsof nor ss is available in PATH'
        : (ssRes.stderr.trim() || ssRes.message || 'ss failed'),
      listeners: [],
    };
  }

  return {
    status: 'unavailable',
    tool: 'lsof',
    reason: lsofRes.code === 'ENOENT'
      ? 'lsof not found in PATH'
      : (lsofRes.stderr.trim() || lsofRes.message || 'lsof failed'),
    listeners: [],
  };
}

/**
 * Scan declared local dev-server ports across all active worktrees and cross-check
 * against currently listening local TCP ports in strictly read-only mode.
 */
export async function scanPortRadar(activeWorktrees = [], options = {}) {
  const perWt = await Promise.all(
    activeWorktrees.map((wt) => collectWorktreePortDeclarations(wt)),
  );
  const declarations = perWt.flat().sort(
    (a, b) => a.port - b.port
      || a.worktreeLabel.localeCompare(b.worktreeLabel)
      || a.source.localeCompare(b.source),
  );

  // Group declarations by port -> worktreeId
  const byPort = new Map();
  for (const decl of declarations) {
    if (!byPort.has(decl.port)) {
      byPort.set(decl.port, new Map());
    }
    const wtMap = byPort.get(decl.port);
    if (!wtMap.has(decl.worktreeId)) {
      wtMap.set(decl.worktreeId, {
        worktreeId: decl.worktreeId,
        worktreeLabel: decl.worktreeLabel,
        branch: decl.branch,
        sources: [],
      });
    }
    const sourceLabel = `${decl.source} (${decl.sourceDetail})`;
    const entry = wtMap.get(decl.worktreeId);
    if (!entry.sources.includes(sourceLabel)) {
      entry.sources.push(sourceLabel);
    }
  }

  let probeResult;
  if (options.probeListeners === false) {
    probeResult = {
      status: 'disabled',
      tool: null,
      reason: 'Listener probing disabled',
      listeners: [],
    };
  } else if (byPort.size === 0 && typeof options.listenerProbe !== 'function') {
    probeResult = {
      status: 'skipped',
      tool: null,
      reason: 'No dev-server ports declared across active worktrees',
      listeners: [],
    };
  } else {
    probeResult = await probeActiveListeners(options);
  }

  // Filter OS listeners strictly to ports declared by active worktrees
  const listenersByPort = new Map();
  const activeListeners = [];
  for (const listener of probeResult.listeners) {
    if (!byPort.has(listener.port)) continue;
    const declaredBy = Array.from(byPort.get(listener.port).values())
      .map((w) => w.worktreeLabel)
      .sort((a, b) => a.localeCompare(b));
    if (!listenersByPort.has(listener.port)) {
      listenersByPort.set(listener.port, []);
    }
    listenersByPort.get(listener.port).push({
      port: listener.port,
      pid: listener.pid,
      process: listener.process,
    });
    activeListeners.push({
      port: listener.port,
      pid: listener.pid,
      process: listener.process,
      declaredBy,
    });
  }

  const conflicts = [];
  for (const [port, wtMap] of byPort.entries()) {
    if (wtMap.size < 2) continue;
    const worktrees = Array.from(wtMap.values()).sort((a, b) => a.worktreeLabel.localeCompare(b.worktreeLabel));
    const matchedListeners = listenersByPort.get(port) || [];
    conflicts.push({
      port,
      worktreeCount: worktrees.length,
      worktrees,
      inUse: matchedListeners.length > 0,
      listeners: matchedListeners,
    });
  }

  conflicts.sort((a, b) => a.port - b.port);
  activeListeners.sort((a, b) => a.port - b.port || (a.pid || 0) - (b.pid || 0));

  return {
    probe: {
      status: probeResult.status,
      tool: probeResult.tool,
      reason: probeResult.reason,
    },
    declarations,
    conflicts,
    activeListeners,
    stats: {
      declarationCount: declarations.length,
      uniquePortCount: byPort.size,
      conflictCount: conflicts.length,
      inUsePortCount: listenersByPort.size,
    },
  };
}
