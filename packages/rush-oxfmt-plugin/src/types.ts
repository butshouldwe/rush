/**
 * Exit codes. `0` and `2` follow the family contract (success, usage or
 * configuration error); the others belong to this plugin and are documented
 * in the README.
 */
export const ExitCode = {
  /** Nothing to do, or every file in scope is formatted (or now formatted). */
  Ok: 0,
  /** `oxfmt-check` only: at least one file in scope is not formatted. */
  Unformatted: 1,
  /** Usage or configuration error: bad flags, no base ref, oxfmt not installed. */
  Usage: 2,
  /** oxfmt ran but could not process a file (syntax error, bad oxfmt config). */
  FormatterError: 3,
} as const;
export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

/** `write` formats files in place; `check` reports without touching anything. */
export type Mode = 'write' | 'check';

/**
 * Which files a run covers.
 * - `all`: every tracked file plus untracked files git does not ignore.
 * - `staged`: files with staged additions or modifications (the index content).
 * - `changed`: files that differ between the working tree and the merge base
 *   of `HEAD` and a base ref.
 */
export type Scope = 'all' | 'staged' | 'changed';

/** The scope a run with no scope flag gets. `none` refuses such a run (exit 2). */
export type DefaultScope = Scope | 'none';

/** Every `defaultScope` value, in the order the README lists them. */
export const DEFAULT_SCOPES: readonly DefaultScope[] = ['all', 'staged', 'changed', 'none'];

/** Options read from `common/config/rush-plugins/rush-oxfmt-plugin.json`. */
export interface PluginOptions {
  /** Default base ref for `--changed` when `--base` is not given. */
  baseRef?: string;
  /**
   * Skip files Rush generates or rewrites itself (change files, Rush config,
   * installer scripts, `common/temp`, pnpm lockfiles, the plugin files cached
   * in an autoinstaller). Default `true`.
   */
  excludeRushManaged?: boolean;
  /** Extra repo-relative globs to skip (`*` within a segment, `**` across segments). */
  exclude?: string[];
  /** Path to an oxfmt config file, relative to the repo root. Passed as `--config`. */
  config?: string;
  /**
   * The scope of a run that names none (no `--all`, `--staged`, `--changed`,
   * `--base` or `--fetch`). Default `all`. A repo whose callers ran a bare
   * staged-only command before it adopted these names sets `staged`, so a caller
   * it missed (a git hook installed from an older commit, a script, a habit)
   * keeps formatting the staged files instead of every file. `none` refuses
   * such a run.
   */
  defaultScope?: DefaultScope;
}

/** The Rush-managed paths skipped unless `excludeRushManaged` is `false`. */
export const RUSH_MANAGED_GLOBS: readonly string[] = [
  'common/changes/**',
  'common/config/**',
  'common/scripts/**',
  'common/temp/**',
  '**/pnpm-lock.yaml',
  // Each autoinstaller's plugin store. `rush update` empties it and copies every plugin's
  // rush-plugin-manifest.json and command-line.json into it byte for byte, so the files keep
  // the plugin author's formatting, and formatting them here lasts only until the next update.
  'common/autoinstallers/*/rush-plugins/**',
];

export interface ProcessResult {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
  error?: Error;
}

/**
 * The process seam. Every child process (git and oxfmt) goes through one of
 * these, as an argument array, so tests can drive the orchestration without
 * real processes.
 */
export type ProcessRunner = (
  bin: string,
  args: readonly string[],
  options: { cwd: string; input?: Buffer },
) => ProcessResult;

/** Where output goes. The Rush plugin binds these to Rush's terminal. */
export interface Io {
  out(line: string): void;
  err(line: string): void;
}

export class OxfmtPluginError extends Error {
  readonly exitCode: ExitCode;
  constructor(message: string, exitCode: ExitCode = ExitCode.Usage) {
    super(message);
    this.name = 'OxfmtPluginError';
    this.exitCode = exitCode;
  }
}
