#!/usr/bin/env node
/**
 * Zero-dependency deterministic VS Code / Cursor extension bundler and OPC .vsix packager.
 * - Bundles src/core/*.mjs + vscode-extension/src/extension.mjs into CommonJS vscode-extension/dist/extension.js
 * - Packages a spec-compliant OPC archive at dist/worktreeradar-<version>.vsix
 * - Deterministic timestamps and sorted ZIP entries across macOS, Linux, and Windows
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { deflateRawSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const EXT_ROOT = join(ROOT, 'vscode-extension');
const BUILTIN_SET = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
]);

const BUNDLE_MODULES = [
  'src/core/git.mjs',
  'src/core/discover.mjs',
  'src/core/diff-hunks.mjs',
  'src/core/collision.mjs',
  'src/core/merge-preview.mjs',
  'src/core/env-parity.mjs',
  'src/core/worktree-health.mjs',
  'src/core/config-parity.mjs',
  'src/core/port-radar.mjs',
  'src/core/report.mjs',
  'src/core/scanner.mjs',
  'vscode-extension/src/extension.mjs',
];

function toRepoModuleId(fromRelPath, specifier) {
  if (!specifier.startsWith('.')) {
    return specifier;
  }
  const fromDir = posix.dirname(fromRelPath.replace(/\\/g, '/'));
  return posix.normalize(posix.join(fromDir, specifier));
}

function transformSpecifierClause(clause) {
  return clause
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const asMatch = part.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
      return asMatch ? `${asMatch[1]}: ${asMatch[2]}` : part;
    })
    .join(', ');
}

/**
 * Transform one project ESM module into CommonJS factory body.
 * Tracks exported bindings cleanly and rewrites relative imports to module IDs.
 */
export function transformEsmModuleToCjs(source, relPath) {
  const normalized = source.replace(/\r\n/g, '\n');
  const exportedBindings = [];

  // 1. Rewrite multi-line and single-line `import ... from '...';` statements
  let code = normalized.replace(
    /^[ \t]*import\s+(\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*|\{[\s\S]*?\}|[A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"]([^'"]+)['"]\s*;?[ \t]*$/gm,
    (_, binding, specifier) => {
      const resolvedId = toRepoModuleId(relPath, specifier);
      const trimmed = binding.trim();
      if (trimmed.startsWith('*')) {
        const nsName = trimmed.replace(/^\*\s+as\s+/, '').trim();
        return `const ${nsName} = __wr_require(${JSON.stringify(resolvedId)});`;
      }
      if (trimmed.startsWith('{')) {
        const inner = transformSpecifierClause(trimmed.slice(1, -1));
        return `const { ${inner} } = __wr_require(${JSON.stringify(resolvedId)});`;
      }
      return `const ${trimmed} = __wr_require(${JSON.stringify(resolvedId)});`;
    },
  );

  // 2. Rewrite `export async function name` / `export function name` / `export class name` / `export const|let|var name`
  code = code.replace(
    /^([ \t]*)export\s+(async\s+function|function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gm,
    (_, indent, keyword, name) => {
      exportedBindings.push({ local: name, exported: name });
      return `${indent}${keyword} ${name}`;
    },
  );

  // 3. Rewrite `export { a, b as c };`
  code = code.replace(
    /^[ \t]*export\s*\{([\s\S]*?)\}\s*;?[ \t]*$/gm,
    (_, inner) => {
      const items = inner
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      for (const item of items) {
        const asMatch = item.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
        if (asMatch) {
          exportedBindings.push({ local: asMatch[1], exported: asMatch[2] });
        } else {
          exportedBindings.push({ local: item, exported: item });
        }
      }
      return '';
    },
  );

  const exportLines = exportedBindings.map(
    ({ local, exported }) => `exports.${exported} = ${local};`,
  );

  return `${code}\n${exportLines.join('\n')}\n`;
}

export function buildExtensionBundle() {
  const pkg = JSON.parse(readFileSync(join(EXT_ROOT, 'package.json'), 'utf8'));
  const moduleEntries = [];
  const externalRequires = new Set();

  for (const relPath of BUNDLE_MODULES) {
    const absPath = join(ROOT, relPath);
    const src = readFileSync(absPath, 'utf8');
    const cjsBody = transformEsmModuleToCjs(src, relPath);

    // Inspect all __wr_require(...) targets to verify zero unexpected external deps
    const reqMatches = cjsBody.matchAll(/__wr_require\((["'])([^"']+)\1\)/g);
    for (const m of reqMatches) {
      const target = m[2];
      if (!BUNDLE_MODULES.includes(target)) {
        externalRequires.add(target);
      }
    }

    const indented = cjsBody
      .split('\n')
      .map((line) => (line.length > 0 ? `    ${line}` : ''))
      .join('\n');

    moduleEntries.push(
      `  ${JSON.stringify(relPath)}: function (exports, __wr_require, module) {\n${indented}\n  }`,
    );
  }

  for (const ext of externalRequires) {
    if (ext !== 'vscode' && !BUILTIN_SET.has(ext)) {
      throw new Error(`Disallowed external dependency in extension bundle: "${ext}"`);
    }
  }

  const bundle = [
    `/* WorktreeRadar VS Code / Cursor Extension v${pkg.version} */`,
    `/* Deterministic zero-dependency CommonJS bundle built by scripts/build-vsix.mjs */`,
    `'use strict';`,
    ``,
    `const __wr_modules = {`,
    moduleEntries.join(',\n'),
    `};`,
    ``,
    `const __wr_cache = Object.create(null);`,
    `function __wr_require(id) {`,
    `  if (Object.prototype.hasOwnProperty.call(__wr_cache, id)) {`,
    `    return __wr_cache[id].exports;`,
    `  }`,
    `  if (Object.prototype.hasOwnProperty.call(__wr_modules, id)) {`,
    `    const mod = { exports: {} };`,
    `    __wr_cache[id] = mod;`,
    `    __wr_modules[id](mod.exports, __wr_require, mod);`,
    `    return mod.exports;`,
    `  }`,
    `  return require(id);`,
    `}`,
    ``,
    `module.exports = __wr_require("vscode-extension/src/extension.mjs");`,
    ``,
  ].join('\n');

  // Verify generated CommonJS syntax immediately
  new vm.Script(bundle, { filename: 'extension.js' });

  const distDir = join(EXT_ROOT, 'dist');
  mkdirSync(distDir, { recursive: true });
  const outPath = join(distDir, 'extension.js');
  writeFileSync(outPath, bundle, 'utf8');
  return { outPath, bytes: Buffer.byteLength(bundle, 'utf8'), externalRequires: Array.from(externalRequires) };
}

// --- Deterministic OPC ZIP packager for .vsix ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildContentTypesXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="vsixmanifest" ContentType="text/xml"/>
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="js" ContentType="application/javascript"/>
  <Default Extension="md" ContentType="text/markdown"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="svg" ContentType="image/svg+xml"/>
  <Default Extension="txt" ContentType="text/plain"/>
  <Override PartName="/extension/LICENSE" ContentType="text/plain"/>
</Types>
`;
}

function buildVsixManifestXml(pkg) {
  const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url || '');
  const cleanRepoUrl = repoUrl.replace(/\.git$/, '');
  const tags = (pkg.keywords || []).join(',');
  const categories = (pkg.categories || []).join(',');

  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escapeXml(pkg.name)}" Version="${escapeXml(pkg.version)}" Publisher="${escapeXml(pkg.publisher)}"/>
    <DisplayName>${escapeXml(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${escapeXml(pkg.description)}</Description>
    <Tags>${escapeXml(tags)}</Tags>
    <Categories>${escapeXml(categories)}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(pkg.engines.vscode)}"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value=""/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace"/>
      <Property Id="Microsoft.VisualStudio.Services.Branding.Color" Value="${escapeXml(pkg.galleryBanner?.color || '#0F172A')}"/>
      <Property Id="Microsoft.VisualStudio.Services.Branding.Theme" Value="${escapeXml(pkg.galleryBanner?.theme || 'dark')}"/>
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${escapeXml(cleanRepoUrl)}"/>
      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="${escapeXml(cleanRepoUrl)}"/>
      <Property Id="Microsoft.VisualStudio.Services.Links.Support" Value="${escapeXml(pkg.bugs?.url || cleanRepoUrl)}"/>
      <Property Id="Microsoft.VisualStudio.Services.Links.Learn" Value="${escapeXml(pkg.homepage || cleanRepoUrl)}"/>
    </Properties>
    <License>extension/LICENSE</License>
    <Icon>extension/${escapeXml(pkg.icon)}</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/${escapeXml(pkg.icon)}" Addressable="true"/>
  </Assets>
</PackageManifest>
`;
}

export function createDeterministicZipFromEntries(entries, outZipPath) {
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Deterministic DOS timestamp: 2026-12-10 00:00:00
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (12 << 5) | 10;

  for (const entry of sorted) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const compressed = deflateRawSync(data, { level: 9 });
    const useDeflate = compressed.length < data.length;
    const payload = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(data);
    const nameBuf = Buffer.from(entry.name, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0x81a40000, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  mkdirSync(dirname(outZipPath), { recursive: true });
  const zipBuf = Buffer.concat([...localParts, centralBuf, eocd]);
  writeFileSync(outZipPath, zipBuf);
  return { outZipPath, bytes: zipBuf.length, entryNames: sorted.map((e) => e.name) };
}

export function buildVsix() {
  const bundleInfo = buildExtensionBundle();
  const pkg = JSON.parse(readFileSync(join(EXT_ROOT, 'package.json'), 'utf8'));

  const requiredFiles = [
    { zipName: 'extension/package.json', absPath: join(EXT_ROOT, 'package.json') },
    { zipName: 'extension/dist/extension.js', absPath: join(EXT_ROOT, 'dist', 'extension.js') },
    { zipName: 'extension/media/icon.png', absPath: join(EXT_ROOT, 'media', 'icon.png') },
    { zipName: 'extension/media/icon.svg', absPath: join(EXT_ROOT, 'media', 'icon.svg') },
    { zipName: 'extension/media/activity-icon.svg', absPath: join(EXT_ROOT, 'media', 'activity-icon.svg') },
    { zipName: 'extension/README.md', absPath: join(ROOT, 'README.md') },
    { zipName: 'extension/LICENSE', absPath: join(ROOT, 'LICENSE') },
    { zipName: 'extension/CHANGELOG.md', absPath: join(ROOT, 'CHANGELOG.md') },
  ];

  const entries = [
    { name: '[Content_Types].xml', data: buildContentTypesXml() },
    { name: 'extension.vsixmanifest', data: buildVsixManifestXml(pkg) },
  ];

  for (const item of requiredFiles) {
    if (!existsSync(item.absPath)) {
      throw new Error(`Missing required VSIX asset: ${relative(ROOT, item.absPath)}`);
    }
    entries.push({ name: item.zipName, data: readFileSync(item.absPath) });
  }

  const outZipPath = join(ROOT, 'dist', `${pkg.name}-${pkg.version}.vsix`);
  const zipInfo = createDeterministicZipFromEntries(entries, outZipPath);

  return {
    bundleInfo,
    zipInfo,
    version: pkg.version,
    sizeBytes: statSync(outZipPath).size,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildVsix();
  console.log(`Bundled vscode-extension/dist/extension.js (${result.bundleInfo.bytes} bytes)`);
  console.log(`Built ${relative(ROOT, result.zipInfo.outZipPath)} (${result.sizeBytes} bytes, ${result.zipInfo.entryNames.length} entries)`);
  for (const name of result.zipInfo.entryNames) {
    console.log(`  - ${name}`);
  }
}
