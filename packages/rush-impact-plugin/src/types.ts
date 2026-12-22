export const ExitCode = {
  Ok: 0,
  RuntimeError: 1,
  Usage: 2,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

export const CLOSURE_MODES = ['direct', 'dependents', 'dependencies', 'both'] as const;

export type ClosureMode = (typeof CLOSURE_MODES)[number];

/** Default repo-wide root triggers when `rootTriggers` is omitted from the options file. */
export const DEFAULT_ROOT_TRIGGERS: readonly string[] = [
  'rush.json',
  'pnpm-lock.yaml',
  '.npmrc',
  'common/config/rush/**',
  'common/config/subspaces/**',
];

/** Known Failure with a typed exit code. */
export class ImpactPluginError extends Error {
  readonly exitCode: ExitCode;

  constructor(message: string, exitCode: ExitCode = ExitCode.Usage) {
    super(message);
    this.name = 'ImpactPluginError';
    this.exitCode = exitCode;
  }
}

export interface ProcessResult {
  readonly status: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly error?: Error;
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

/** Options read from `common/config/rush-plugins/rush-impact-plugin.json`. */
export interface PluginOptions {
  baseRef?: string;
  defaultClosure?: ClosureMode;
  rootTriggers?: string[];
  ignoreGlobs?: string[];
}

/** Minimal slice of Rush's `RushConfigurationProject` read in memory. */
export interface ProjectNodeInput {
  readonly packageName: string;
  readonly projectFolder: string;
  readonly projectRelativeFolder: string;
  readonly dependencyProjects?: Iterable<{ readonly packageName: string }>;
  readonly consumingProjects?: Iterable<{ readonly packageName: string }>;
  readonly tags?: Iterable<string>;
  readonly packageJson?: {
    readonly scripts?: Readonly<Record<string, string | undefined>>;
  };
}

/** Minimal slice of Rush's `RushConfiguration` read in memory. */
export interface RushConfigurationInput {
  readonly rushJsonFolder: string;
  readonly commonRushConfigFolder?: string;
  readonly repositoryDefaultFullyQualifiedRemoteBranch?: string;
  readonly projects: readonly ProjectNodeInput[];
}

/** Inheritance edge discovered from `<projectFolder>/config/rig.json`. */
export interface RigEdge {
  readonly consumerPackageName: string;
  readonly rigPackageName: string;
  readonly rigProfile: string;
}

/** Parsed deploy scenario from `common/config/rush/deploy.json` or `deploy-*.json`. */
export interface DeployScenarioSpec {
  readonly name: string;
  readonly configRelativePath: string;
  readonly deploymentProjectNames: readonly string[];
  readonly additionalProjectNames: readonly string[];
}

export interface ImpactedProject {
  readonly packageName: string;
  readonly projectFolder: string;
  readonly direct: boolean;
  readonly changedFileCount: number;
}

export interface ImpactedDeployScenario {
  readonly name: string;
  readonly configRelativePath: string;
  readonly deploymentProjectNames: readonly string[];
  readonly matchedProjectNames: readonly string[];
  readonly configChanged: boolean;
}

export interface ImpactScopeSummary {
  readonly kind: 'staged' | 'working-tree' | 'committed';
  readonly base?: string;
  readonly mergeBase?: string;
  readonly fetched?: {
    readonly remote: string;
    readonly branch: string;
    readonly ref: string;
    readonly error?: string;
  };
}

export interface ImpactFiltersSummary {
  readonly scripts: readonly string[];
  readonly tags: readonly string[];
  readonly categories: readonly string[];
}

export interface ImpactReport {
  readonly scope: ImpactScopeSummary;
  readonly closure: ClosureMode;
  readonly filters: ImpactFiltersSummary;
  readonly changedFileCount: number;
  readonly ignoredFileCount: number;
  readonly unattributedFiles: readonly string[];
  readonly rootTriggered: boolean;
  readonly rootTriggerFiles: readonly string[];
  readonly rigEdges: readonly RigEdge[];
  readonly directProjects: readonly string[];
  readonly impactedProjects: readonly ImpactedProject[];
  readonly packageNames: readonly string[];
  readonly projectFolders: readonly string[];
  readonly deployScenarios?: readonly ImpactedDeployScenario[];
}

export interface ResultEnvelope {
  readonly status: 'success' | 'failure';
  readonly exitCode: number;
  readonly data: ImpactReport | null;
  readonly error?: string;
}

export interface GithubOutputValues {
  readonly projects: string;
  readonly project_folders: string;
  readonly project_count: string;
  readonly has_impact: 'true' | 'false';
  readonly root_triggered: 'true' | 'false';
  readonly matrix: string;
  readonly deploy_scenarios?: string;
  readonly deploy_matrix?: string;
  readonly has_deploy_impact?: 'true' | 'false';
}
