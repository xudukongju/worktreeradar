export {
  DEFAULT_DIFF_MAX_BYTES,
  DEFAULT_GIT_MAX_BUFFER,
  DEFAULT_GIT_TIMEOUT_MS,
  GitCommandError,
  canonicalPath,
  execGit,
  execGitBounded,
  extractGitSubcommand,
  getGitCommonDir,
  getGitTopLevel,
  getGitVersion,
  isMergeTreeSupported,
  isStrictlyInsideRoot,
  normalizeGitPath,
  parseGitVersion,
  resolveContainedPathNoSymlinks,
  toPosixPath,
} from './core/git.mjs';

export {
  detectDefaultBase,
  discoverWorktrees,
  parseWorktreePorcelain,
} from './core/discover.mjs';

export {
  DEFAULT_MAX_DIRTY_FILES,
  classifyChangeKind,
  isSecretFilePath,
  parsePorcelainStatusZ,
  parseUnifiedDiffU0,
  scanAllWorktreeHunks,
  scanWorktreeHunks,
  unquoteGitPath,
} from './core/diff-hunks.mjs';

export {
  DEFAULT_PROXIMITY_LINES,
  SEVERITY,
  analyzeCollisions,
  intervalDistance,
} from './core/collision.mjs';

export {
  MAX_VIRTUAL_BLOB_BYTES,
  computeMergeOrder,
  parseMergeTreeZOutput,
  predictMergeMatrix,
} from './core/merge-preview.mjs';

export {
  DEFAULT_ENV_FILES,
  checkEnvParity,
  extractEnvKeyNames,
} from './core/env-parity.mjs';

export {
  DEFAULT_AGENT_WORKTREE_DIRS,
  checkWorktreeHealth,
  parseGitPointerFile,
  sanitizeAgentWorktreeDirs,
} from './core/worktree-health.mjs';

export {
  DEFAULT_CONFIG_DIR_TARGETS,
  DEFAULT_CONFIG_FILE_TARGETS,
  DEFAULT_CONFIG_TARGETS,
  DEFAULT_MAX_CONFIG_FILE_BYTES,
  DEFAULT_MAX_CONFIG_FILES,
  checkConfigParity,
  createEmptyConfigParity,
  sanitizeConfigTargets,
} from './core/config-parity.mjs';

export {
  DEFAULT_PORT_PROBE_TIMEOUT_MS,
  ENV_PORT_KEY_WHITELIST,
  collectWorktreePortDeclarations,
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
  scanPortRadar,
} from './core/port-radar.mjs';

export {
  WORKTREERADAR_VERSION,
  createLatestWinsScanner,
  scanRepository,
} from './core/scanner.mjs';

export {
  escapeHtml,
  renderHtmlReport,
} from './core/report.mjs';
