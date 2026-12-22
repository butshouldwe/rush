/**
 * Exit codes. `0` and `2` follow the family contract (success, usage or
 * configuration error); `1` and `3` belong to this plugin and are documented
 * in the README.
 */
export const ExitCode = {
  /** Clean lint run, or manifests already formatted / rewritten cleanly. */
  Ok: 0,
  /** Lint errors found (`manifest-lint`), unformatted manifests (`manifest-format --check`), or `--json-file` publish failed. */
  Violation: 1,
  /** Usage or configuration error: bad flags, invalid options file, unknown `--project`, or existing `--json-file`. */
  Usage: 2,
  /** Invalid JSON syntax, duplicate keys during `manifest-format`, or refused partially staged manifest. */
  ParseError: 3,
} as const;
export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

export type CommandMode = 'lint' | 'format';

/**
 * Which workspace manifests a run covers.
 * - `all`: every workspace project registered in `rush.json`.
 * - `staged`: workspace `package.json` files staged in the git index (escalating to `all` when `rush.json` or the plugin options file is staged).
 * - `changed`: workspace `package.json` files changed since the merge base (escalating to `all` when `rush.json` or the plugin options file changed).
 * - `project`: explicit `--project <pkg>` selection.
 */
export type Scope = 'all' | 'staged' | 'changed' | 'project';

/** Default scope when no scope flag is passed (`none` refuses bare runs with exit 2). */
export type DefaultScope = 'all' | 'staged' | 'changed' | 'none';

export const DEFAULT_SCOPES: readonly DefaultScope[] = ['all', 'staged', 'changed', 'none'];

export const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;
export type DependencySection = (typeof DEPENDENCY_SECTIONS)[number];

export const WORKSPACE_PROTOCOL_FORMS = [
  'workspace:*',
  'workspace:^',
  'workspace:^version',
  'workspace:~',
  'workspace:~version',
  'workspace:version',
] as const;
export type WorkspaceProtocolForm = (typeof WORKSPACE_PROTOCOL_FORMS)[number];

export type PartiallyStagedPolicy = 'index' | 'refuse';
export const PARTIALLY_STAGED_POLICIES: readonly PartiallyStagedPolicy[] = ['index', 'refuse'];

export interface WorkspaceProtocolExemption {
  package?: string;
  dependency?: string;
  section?: DependencySection;
  reason?: string;
}

export interface WorkspaceProtocolRuleConfig {
  enabled?: boolean;
  sections?: DependencySection[];
  allowedForms?: WorkspaceProtocolForm[];
  exemptions?: WorkspaceProtocolExemption[];
}

export interface NoDuplicateKeysRuleConfig {
  enabled?: boolean;
}

export interface ForbiddenFieldObjectRule {
  field: string;
  reason?: string;
  allowPackages?: string[];
}
export type ForbiddenFieldRule = string | ForbiddenFieldObjectRule;

export interface ForbiddenScriptObjectRule {
  script: string;
  reason?: string;
  allowPackages?: string[];
}
export type ForbiddenScriptRule = string | ForbiddenScriptObjectRule;

export interface ForbiddenFieldsRuleConfig {
  enabled?: boolean;
  fields?: ForbiddenFieldRule[];
  scripts?: ForbiddenScriptRule[];
}

export interface BannedDependencyRule {
  name: string;
  reason: string;
  replacement?: string;
  sections?: DependencySection[];
  allowPackages?: string[];
}

export interface BannedDependenciesRuleConfig {
  enabled?: boolean;
  packages?: BannedDependencyRule[];
}

export type MatchingMode = 'present' | 'compatible' | 'same';
export const MATCHING_MODES: readonly MatchingMode[] = ['present', 'compatible', 'same'];

export interface RequireMatchingInConfig {
  section: DependencySection;
  mode?: MatchingMode;
}

export interface DependencyVersionConstraint {
  dependency: string;
  sections?: DependencySection[];
  minVersion?: string;
  exactVersion?: string;
  pinExact?: boolean;
  requireMatchingIn?: RequireMatchingInConfig;
  reason?: string;
  allowPackages?: string[];
}

export interface DependencyVersionsRuleConfig {
  enabled?: boolean;
  constraints?: DependencyVersionConstraint[];
}

export interface PackageNamingPolicy {
  projectFolders?: string[];
  reviewCategories?: string[];
  shouldPublish?: boolean;
  requiredScope?: string | null;
  forbiddenScopes?: string[];
  pattern?: string;
  matchFolderBasename?: boolean;
  reason?: string;
  allowPackages?: string[];
}

export interface PackageNamingRuleConfig {
  enabled?: boolean;
  verifyRushJsonMatch?: boolean;
  policies?: PackageNamingPolicy[];
}

export interface RequiredScriptsPolicy {
  projectFolders?: string[];
  reviewCategories?: string[];
  shouldPublish?: boolean;
  scripts: string[];
  allowEmpty?: boolean;
  reason?: string;
  allowPackages?: string[];
}

export interface RequiredScriptsRuleConfig {
  enabled?: boolean;
  policies?: RequiredScriptsPolicy[];
}

export interface SortOrderRuleConfig {
  enabled?: boolean;
  topLevelOrder?: string[];
  sortObjectKeys?: string[];
}

export interface ManifestRulesConfig {
  workspaceProtocol?: boolean | WorkspaceProtocolRuleConfig;
  noDuplicateKeys?: boolean | NoDuplicateKeysRuleConfig;
  forbiddenFields?: ForbiddenFieldsRuleConfig;
  bannedDependencies?: BannedDependenciesRuleConfig;
  dependencyVersions?: DependencyVersionsRuleConfig;
  packageNaming?: boolean | PackageNamingRuleConfig;
  requiredScripts?: RequiredScriptsRuleConfig;
  sortOrder?: boolean | SortOrderRuleConfig;
}

/** Options read from `common/config/rush-plugins/rush-manifest-lint-plugin.json`. */
export interface PluginOptions {
  $schema?: string;
  /** Default base ref for `--changed` when `--base` is omitted. Falls back to `origin/HEAD`. */
  baseRef?: string;
  /** Scope used when no scope flag is supplied. Defaults to `"all"`. */
  defaultScope?: DefaultScope;
  /**
   * How `manifest-format --staged` handles partially staged `package.json` files:
   * - `"index"` (default): rewrites the staged index blob only (`git hash-object -w` + `git update-index --cacheinfo`), leaving unstaged working-tree edits untouched.
   * - `"refuse"`: exits 3 without modifying index or working tree.
   */
  partiallyStaged?: PartiallyStagedPolicy;
  /** Extra repo-relative globs to skip (e.g. archived subtrees). */
  exclude?: string[];
  /** Declarative manifest validation and canonical sort rules. */
  rules?: ManifestRulesConfig;
}

export type RuleId =
  | 'jsonSyntax'
  | 'workspaceProtocol'
  | 'noDuplicateKeys'
  | 'forbiddenFields'
  | 'bannedDependencies'
  | 'dependencyVersions'
  | 'packageNaming'
  | 'requiredScripts'
  | 'sortOrder';

export interface ManifestViolation {
  rule: RuleId;
  packageName: string;
  manifestPath: string;
  pointer: string;
  line?: number;
  column?: number;
  message: string;
  fixable: boolean;
}

export interface LintReport {
  command: 'manifest-lint';
  scope: Scope;
  escalatedReason?: 'rush.json' | 'plugin-options';
  baseRef?: string;
  mergeBase?: string;
  checkedCount: number;
  violationCount: number;
  parseErrorCount: number;
  violations: ManifestViolation[];
}

export interface FormatFileEntry {
  packageName: string;
  manifestPath: string;
  target: 'worktree' | 'staged' | 'index-only';
}

export interface FormatFailure {
  packageName: string;
  manifestPath: string;
  reason: 'json-syntax' | 'duplicate-keys' | 'partially-staged-refused';
  message: string;
}

export interface FormatReport {
  command: 'manifest-format';
  mode: 'write' | 'check';
  scope: Scope;
  escalatedReason?: 'rush.json' | 'plugin-options';
  baseRef?: string;
  mergeBase?: string;
  checkedCount: number;
  changedCount: number;
  changedFiles: FormatFileEntry[];
  failures: FormatFailure[];
}

export interface WorkspaceProject {
  packageName: string;
  /** Normalized repo-relative folder (`/`-separated, no leading `./` or trailing `/`). */
  projectRelativeFolder: string;
  /** Normalized repo-relative manifest path (`<projectRelativeFolder>/package.json`). */
  manifestPath: string;
  reviewCategory?: string;
  shouldPublish: boolean;
  /** Declared package version from RushConfiguration when loaded, or read lazily when needed. */
  version?: string;
}

/** Structural slice of `RushConfiguration` consumed by the plugin. */
export interface RushConfigurationLike {
  readonly rushJsonFolder: string;
  readonly rushJsonFile?: string;
  readonly rushConfigurationJson?: {
    readonly projects?: ReadonlyArray<{
      readonly packageName: string;
      readonly projectFolder: string;
      readonly reviewCategory?: string;
      readonly shouldPublish?: boolean;
    }>;
  };
  readonly projects?: ReadonlyArray<{
    readonly packageName: string;
    readonly projectFolder: string;
    readonly projectRelativeFolder: string;
    readonly reviewCategory?: string;
    readonly shouldPublish?: boolean;
    readonly packageJson?: {
      readonly version?: string;
    };
  }>;
  readonly projectsByName?: ReadonlyMap<
    string,
    {
      readonly packageName: string;
      readonly projectFolder: string;
      readonly projectRelativeFolder: string;
      readonly reviewCategory?: string;
      readonly shouldPublish?: boolean;
      readonly packageJson?: {
        readonly version?: string;
      };
    }
  >;
}

export interface ProcessResult {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
  error?: Error;
}

export type ProcessRunner = (
  bin: string,
  args: readonly string[],
  options: { cwd: string; input?: Buffer },
) => ProcessResult;

export interface Io {
  out(line: string): void;
  err(line: string): void;
}

export class ManifestPluginError extends Error {
  readonly exitCode: ExitCode;
  constructor(message: string, exitCode: ExitCode = ExitCode.Usage) {
    super(message);
    this.name = 'ManifestPluginError';
    this.exitCode = exitCode;
  }
}
