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
  normalizeGitPath,
  parseGitVersion,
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
  WORKTREERADAR_VERSION,
  createLatestWinsScanner,
  scanRepository,
} from './core/scanner.mjs';

export {
  escapeHtml,
  renderHtmlReport,
} from './core/report.mjs';
