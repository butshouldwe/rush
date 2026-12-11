import { spawnSync } from 'node:child_process';
import { runTreeBounded, TERM_GRACE_MS, type TreeRunResult } from './processTree.js';

/** Usage/validation errors exit 2 (family contract); everything else is a
 * runtime failure (1). Same sentinel pattern as the sibling plugins. */
export class UsageError extends Error {}

/** Per-call process settings. Both are optional, so a runner that ignores
 * them (most test doubles) stays valid. */
export interface RunOptions {
  /** Stop the process, together with every process it started, after this
   * many milliseconds: SIGTERM first, so git can release its lock files, then
   * SIGKILL for what is left {@link TERM_GRACE_MS} later. The result then
   * carries an `ETIMEDOUT` error. On Windows only the process itself is
   * killed. */
  timeoutMs?: number;
  /** Variables layered over the current environment for this call only. */
  env?: Record<string, string>;
  /** Send the process's stdout and stderr, interleaved as written, to this
   * open file descriptor instead of capturing them. The result's `stdout`
   * and `stderr` are then empty. A runner that ignores this option and
   * returns captured output instead stays valid: callers that pass it read
   * both. */
  outputFd?: number;
}

/** Injectable process runner (defaults to spawnSync); unit tests drive the
 * orchestration without spawning git or rush. Same seam pattern as the
 * sibling plugins. */
export type ProcessRunner = (
  bin: string,
  args: string[],
  cwd: string,
  options?: RunOptions,
) => { status: number | null; stdout: string; stderr: string; error?: Error };

/** Quote one argument for the Windows shell-mode spawn path. Policy is
 * identical to sbom-rush's windowsQuote (not imported: zero-workspace-imports
 * contract; parity is pinned by sbom-rush tests): wrap in double
 * quotes and double each embedded `"`. Inside a balanced quoted string
 * cmd.exe treats `&`, `|`, `<`, `>`, `^` and spaces as literal. Limits: cmd.exe
 * still expands `%VAR%` (and `!VAR!` under delayed expansion) inside quotes,
 * so this is not a complete defense; untrusted values must be validated
 * upstream (see toSelector.ts). Not exercised on native Windows by our tests. */
export function windowsQuote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

const MAX_BUFFER = 64 * 1024 * 1024;

function fromTreeRun(result: TreeRunResult): ReturnType<ProcessRunner> {
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.errorCode === undefined
      ? {}
      : {
          error: Object.assign(new Error(result.errorMessage ?? result.errorCode), {
            code: result.errorCode,
          }),
        }),
  };
}

export function runProcess(
  bin: string,
  args: string[],
  cwd: string,
  options: RunOptions = {},
): ReturnType<ProcessRunner> {
  // spawnSync's timeout signals the process alone; a timed-out `git fetch`
  // can then leave its remote helper or ssh running. Off Windows, a run with
  // a deadline goes through runTreeBounded, which stops the whole tree.
  if (options.timeoutMs !== undefined && process.platform !== 'win32') {
    const bounded = runTreeBounded({
      bin,
      args,
      cwd,
      env: { ...process.env, ...options.env },
      timeoutMs: options.timeoutMs,
      graceMs: TERM_GRACE_MS,
      maxBuffer: MAX_BUFFER,
      ...(options.outputFd === undefined ? {} : { outputFd: options.outputFd }),
    });
    if (bounded !== undefined) return fromTreeRun(bounded);
  }
  // On Windows, `rush` (and other npm bins) are .cmd shims that Node refuses
  // to spawn without a shell (EINVAL, since the .bat/.cmd hardening). git and
  // node are real executables and never need this. Args are pre-quoted
  // because shell-mode join does no escaping of its own.
  // process.execPath is the running node, so it is exempt too.
  const useShell =
    process.platform === 'win32' && bin !== 'git' && bin !== 'node' && bin !== process.execPath;
  const common = {
    cwd,
    encoding: 'utf8' as const,
    maxBuffer: MAX_BUFFER,
    ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
    ...(options.env === undefined ? {} : { env: { ...process.env, ...options.env } }),
    ...(options.outputFd === undefined
      ? {}
      : { stdio: ['ignore', options.outputFd, options.outputFd] as ['ignore', number, number] }),
  };
  const result = useShell
    ? spawnSync(windowsQuote(bin), args.map(windowsQuote), { ...common, shell: true })
    : spawnSync(bin, args, common);
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
}

export interface Stage {
  name: string;
  ms: number;
  detail: string;
  ok: boolean;
  /** Present only when the stage died on an unexpected throw — the stack
   * makes a genuine bug distinguishable from a domain failure in --json
   * output without polluting the human report. */
  stack?: string;
}

export interface StageOutcome {
  detail: string;
  ok: boolean;
}

/** Timed stage runner shared by create and remove. Throws inside a stage
 * become a failed stage with the error message as detail (stack preserved on
 * the Stage for --json consumers) — the report stays the product even when a
 * step dies. */
export function makeStageRunner(stages: Stage[]) {
  return (name: string, fn: () => StageOutcome): boolean => {
    const start = process.hrtime.bigint();
    let outcome: StageOutcome;
    let stack: string | undefined;
    try {
      outcome = fn();
    } catch (err) {
      outcome = { detail: err instanceof Error ? err.message : String(err), ok: false };
      if (err instanceof Error && err.stack) stack = err.stack;
    }
    stages.push({
      name,
      ms: Number(process.hrtime.bigint() - start) / 1e6,
      ...outcome,
      ...(stack === undefined ? {} : { stack }),
    });
    return outcome.ok;
  };
}

export interface StageReport {
  branch: string;
  stages: Stage[];
  ok: boolean;
}

export function formatStageReport(
  headline: string,
  result: StageReport,
  notes: readonly string[] = [],
): string {
  const lines = [
    `${result.ok ? '✓' : '✗'} ${headline}`,
    ...notes.map((note) => `  ${note}`),
    ...result.stages.map(
      (s) =>
        `  ${s.ok ? '✓' : '✗'} ${s.name.padEnd(24)} ${String(Math.round(s.ms)).padStart(7)}ms  ${s.detail}`,
    ),
    `  total ${Math.round(result.stages.reduce((n, s) => n + s.ms, 0))}ms`,
  ];
  return `${lines.join('\n')}\n`;
}
