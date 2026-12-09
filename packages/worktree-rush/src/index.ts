export {
  createWorktree,
  formatReport,
  type CreateOptions,
  type CreateResult,
  type Stage,
  type ProcessRunner,
} from './worktree.js';
export {
  removeWorktree,
  formatRemoveReport,
  type RemoveOptions,
  type RemovalProof,
  type RemoveResult,
} from './remove.js';
export {
  seedClaudeProjectEntry,
  pruneClaudeProjectEntry,
  copySettingsLocal,
  defaultClaudeJsonPath,
  SEEDABLE_KEYS,
  type SeedableKey,
  type SeedResult,
  type PruneResult,
  type CopyResult,
} from './claudeState.js';
export { worktreePathFor, worktreesRootFor, validateBranchName } from './gitWorktree.js';
export {
  loadPluginOptions,
  parsePluginOptions,
  PLUGIN_OPTIONS_FILE,
  LAYOUTS,
  type Layout,
  type PluginOptions,
  type ClaudeBootstrapOptions,
} from './pluginOptions.js';
export { findRepoRoot, type RepoRoot } from './rushRepo.js';
