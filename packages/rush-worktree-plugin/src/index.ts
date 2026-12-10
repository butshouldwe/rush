export { run, type RunContext } from './cliMain.js';
export {
  createWorktree,
  formatReport,
  type CreateOptions,
  type CreateResult,
  type CreatedBase,
  type Stage,
  type ProcessRunner,
} from './worktree.js';
export {
  removeWorktree,
  formatRemoveReport,
  type RemoveOptions,
  type MergeTarget,
  type RemovalProof,
  type RemoveResult,
} from './remove.js';
export {
  resolveBase,
  parseBaseSpec,
  BASE_CONFIG_KEY,
  BASE_OID_CONFIG_KEY,
  type BaseSpec,
  type BasePolicy,
  type BaseResolution,
  type FetchOutcome,
  type ResolvedBase,
} from './base.js';
export {
  proveContained,
  TREE_HISTORY_DEPTH,
  type ContainmentProof,
  type ProofTier,
} from './proof.js';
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
  type BaseOptions,
  type ClaudeBootstrapOptions,
} from './pluginOptions.js';
export { findRepoRoot, type RepoRoot } from './rushRepo.js';
