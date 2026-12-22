export const ExitCode = {
  Ok: 0,
  StepFailed: 1,
  Usage: 2,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

export const HOOK_MODES = ['fail-fast', 'collect-all'] as const;

export type HookMode = (typeof HOOK_MODES)[number];

export const STEP_KINDS = ['globalPlugin', 'module', 'command'] as const;

export type StepKind = (typeof STEP_KINDS)[number];

export class HookRunnerError extends Error {
  readonly exitCode: ExitCode;

  constructor(message: string, exitCode: ExitCode = ExitCode.Usage) {
    super(message);
    this.name = 'HookRunnerError';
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

export interface ChildRunOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface ChildRunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly error?: Error;
}

export type ChildRunner = (
  bin: string,
  args: readonly string[],
  options: ChildRunOptions,
) => Promise<ChildRunResult>;

export interface Io {
  out(line: string): void;
  err(line: string): void;
}

export type PluginParameterValue = boolean | string | number | readonly string[];

export interface BaseStepDefinition {
  readonly id: string;
  readonly description?: string;
  readonly skipEnv?: string;
  readonly whenStagedGlobs?: readonly string[];
  readonly whenChangedGlobs?: readonly string[];
  readonly excludeGlobs?: readonly string[];
  /** Re-query git staged/changed files after this step finishes (for example after an auto-formatter re-stages files). */
  readonly refreshGitAfter?: boolean;
}

export interface GlobalPluginStepDefinition extends BaseStepDefinition {
  readonly kind: 'globalPlugin';
  readonly commandName: string;
  readonly pluginName?: string;
  readonly parameters?: Readonly<Record<string, PluginParameterValue>>;
}

export interface ModuleStepDefinition extends BaseStepDefinition {
  readonly kind: 'module';
  readonly module: string;
  readonly exportName?: string;
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface CommandStepDefinition extends BaseStepDefinition {
  readonly kind: 'command';
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export type StepDefinition =
  | GlobalPluginStepDefinition
  | ModuleStepDefinition
  | CommandStepDefinition;

export interface ParallelGroupDefinition {
  readonly name: string;
  readonly parallel: readonly StepDefinition[];
  readonly maxConcurrency?: number;
}

export type StageEntry = StepDefinition | ParallelGroupDefinition;

export interface HookDefinition {
  readonly description?: string;
  readonly mode?: HookMode;
  readonly baseRef?: string;
  readonly fetch?: boolean;
  readonly skipEnv?: string;
  readonly stages: readonly StageEntry[];
}

export interface PluginOptions {
  baseRef?: string;
  skipEnv?: string;
  hooks?: Record<string, HookDefinition>;
}

export interface RushConfigurationLike {
  readonly rushJsonFolder: string;
  readonly commonRushConfigFolder?: string;
  readonly rushPluginOptionsFolder?: string;
  readonly repositoryDefaultFullyQualifiedRemoteBranch?: string;
  readonly projects?: readonly unknown[];
}

export interface HookModuleStepContext {
  readonly stepId: string;
  readonly hookName: string;
  readonly repoRoot: string;
  readonly rushConfiguration: RushConfigurationLike;
  readonly stagedFiles: readonly string[];
  readonly changedFiles: readonly string[];
  readonly matchedStagedFiles: readonly string[];
  readonly matchedChangedFiles: readonly string[];
  readonly baseRef?: string;
  readonly mergeBase?: string;
  readonly options?: Readonly<Record<string, unknown>>;
  readonly io: Io;
}

export type HookModuleStepResult =
  | void
  | number
  | {
      readonly ok: boolean;
      readonly exitCode?: number;
      readonly detail?: string;
    };

export type HookModuleHandler = (
  context: HookModuleStepContext,
) => HookModuleStepResult | Promise<HookModuleStepResult>;

export interface SiblingDispatchResult {
  readonly exitCode: number;
  readonly detail: string;
  readonly output: string;
}

export interface SiblingPluginDispatcher {
  dispatch(input: {
    readonly commandName: string;
    readonly pluginName?: string;
    readonly parameters: Readonly<Record<string, PluginParameterValue>>;
  }): Promise<SiblingDispatchResult>;
}

export type StepStatus = 'passed' | 'failed' | 'skipped' | 'cancelled' | 'dry-run';

export type StepSkipReason = 'env' | 'no-matching-files' | 'fail-fast' | 'hook-skipped';

export interface StepReport {
  readonly id: string;
  readonly kind: StepKind;
  readonly stageName: string;
  readonly parallel: boolean;
  readonly status: StepStatus;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly detail: string;
  readonly skipReason?: StepSkipReason;
  readonly matchedStagedCount?: number;
  readonly matchedChangedCount?: number;
  readonly timedOut?: boolean;
  readonly output?: string;
}

export interface HookGitSummary {
  readonly queriedStaged: boolean;
  readonly stagedFileCount: number;
  readonly queriedChanged: boolean;
  readonly changedFileCount: number;
  readonly baseRef?: string;
  readonly mergeBase?: string;
  readonly fetched?: {
    readonly remote: string;
    readonly branch: string;
    readonly ref: string;
    readonly error?: string;
  };
}

export interface HookRunCounts {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly cancelled: number;
  readonly dryRun: number;
}

export interface HookRunReport {
  readonly hook: string;
  readonly mode: HookMode;
  readonly dryRun: boolean;
  readonly ok: boolean;
  readonly skippedByEnv?: string;
  readonly totalDurationMs: number;
  readonly git: HookGitSummary;
  readonly counts: HookRunCounts;
  readonly steps: readonly StepReport[];
}

export interface ResultEnvelope {
  readonly status: 'success' | 'failure';
  readonly exitCode: number;
  readonly data: HookRunReport | null;
  readonly error?: string;
}
