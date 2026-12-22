export { run, type RunContext } from './cliMain.js';
export {
  createWorktree,
  formatReport,
  type CreateOptions,
  type CreateResult,
  type CreatedBase,
  type DetachedCheckout,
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
  proveContainedAsync,
  createProofCache,
  createAsyncProofCache,
  TREE_HISTORY_DEPTH,
  type AsyncProofCache,
  type ContainmentProof,
  type ProofCache,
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
  refreshTemplate,
  removeTemplate,
  templateStatus,
  templatePathsOf,
  formatTemplateReport,
  formatTemplateStatus,
  TEMPLATE_DIR,
  type Hydration,
  type TemplateOptions,
  type TemplatePaths,
  type TemplateResult,
  type TemplateStamp,
  type TemplateStatus,
} from './template.js';
export {
  loadPluginOptions,
  parsePluginOptions,
  PLUGIN_OPTIONS_FILE,
  LAYOUTS,
  REFRESH_MODES,
  SHARE_PLATFORMS,
  type Layout,
  type HydrateOptions,
  type RefreshMode,
  type PluginOptions,
  type BaseOptions,
  type ClaudeBootstrapOptions,
  type InstallOptions,
  type PlatformShareTarget,
  type ShareOptions,
  type SharePlatform,
  type ShareTargetInput,
} from './pluginOptions.js';
export { describeOptionsSource, type OptionsSource } from './optionsSource.js';
export { findRepoRoot, type RepoRoot } from './rushRepo.js';
export {
  INSTALL_LOG,
  type InstallReport,
  type InstallRetry,
  type SharedFolder,
  type SharedFolderAction,
} from './install.js';
export {
  classifyInstallFailure,
  formatInstallFailure,
  INSTALL_FAILURE_CLASSES,
  type InstallFailure,
  type InstallFailureClass,
  type InstallHints,
} from './installFailure.js';
export {
  listWorktrees,
  listWorktreesAsync,
  DEFAULT_LIST_CONCURRENCY,
  formatListReport,
  parseWorktreeList,
  type ListOptions,
  type ListResult,
  type ListedWorktree,
  type RemovalVerdict,
  type WorktreeRegistration,
} from './list.js';
