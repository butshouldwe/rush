import { spawn } from 'node:child_process';
import path from 'node:path';
import {
  ExitCode,
  HookRunnerError,
  type ChildRunner,
  type ChildRunOptions,
  type ChildRunResult,
} from './types.js';

const TERM_GRACE_MS = 2_000;
const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

export interface TokenContext {
  readonly hookName: string;
  readonly repoRoot: string;
  readonly baseRef?: string;
  readonly mergeBase?: string;
  readonly getStagedFiles: () => readonly string[];
  readonly getChangedFiles: () => readonly string[];
  readonly matchedStagedFiles: readonly string[];
  readonly matchedChangedFiles: readonly string[];
}

export function stepReferencesStaged(args: readonly string[] | undefined): boolean {
  if (!args) return false;
  return args.some((arg) => arg.includes('{stagedFiles}') || arg.includes('{matchedStagedFiles}'));
}

export function stepReferencesChanged(args: readonly string[] | undefined): boolean {
  if (!args) return false;
  return args.some(
    (arg) =>
      arg.includes('{changedFiles}') ||
      arg.includes('{matchedChangedFiles}') ||
      arg.includes('{baseRef}') ||
      arg.includes('{mergeBase}'),
  );
}

export function expandScalarTokens(value: string, ctx: TokenContext): string {
  return value
    .replaceAll('{hookName}', ctx.hookName)
    .replaceAll('{repoRoot}', ctx.repoRoot)
    .replaceAll('{baseRef}', ctx.baseRef ?? '')
    .replaceAll('{mergeBase}', ctx.mergeBase ?? '');
}

/**
 * Expand argument tokens directly into an argument vector:
 * - Exact list tokens (`{stagedFiles}`, `{changedFiles}`, `{matchedStagedFiles}`,
 *   `{matchedChangedFiles}`) splice each path as its own argv entry, preserving
 *   spaces, quotes, and special characters cleanly.
 * - Scalar tokens (`{repoRoot}`, `{baseRef}`, `{mergeBase}`, `{hookName}`) expand
 *   inline inside string arguments.
 */
export function expandCommandArgs(args: readonly string[], ctx: TokenContext): string[] {
  const expanded: string[] = [];
  for (const arg of args) {
    if (arg === '{stagedFiles}') {
      expanded.push(...ctx.getStagedFiles());
    } else if (arg === '{changedFiles}') {
      expanded.push(...ctx.getChangedFiles());
    } else if (arg === '{matchedStagedFiles}') {
      expanded.push(...ctx.matchedStagedFiles);
    } else if (arg === '{matchedChangedFiles}') {
      expanded.push(...ctx.matchedChangedFiles);
    } else {
      expanded.push(expandScalarTokens(arg, ctx));
    }
  }
  return expanded;
}

/** Resolve a step's `cwd` inside `repoRoot`, refusing path traversal outside `repoRoot`. */
export function resolveStepCwd(
  repoRoot: string,
  stepCwd: string | undefined,
  stepId: string,
): string {
  if (stepCwd === undefined) return repoRoot;
  if (path.isAbsolute(stepCwd)) {
    throw new HookRunnerError(
      `step "${stepId}": cwd must be relative to the repository root, got "${stepCwd}".`,
      ExitCode.Usage,
    );
  }
  const root = path.resolve(repoRoot);
  const resolved = path.resolve(root, stepCwd);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new HookRunnerError(
      `step "${stepId}": cwd "${stepCwd}" escapes the repository root.`,
      ExitCode.Usage,
    );
  }
  return resolved;
}

/**
 * Bounded asynchronous shell-free child process runner.
 * Off Windows, starts the child in its own process group (`detached: true`) so
 * a deadline expiry sends `SIGTERM` (then `SIGKILL` after grace) to the whole
 * process group rather than stranding grandchildren.
 */
export const defaultChildRunner: ChildRunner = (
  bin: string,
  args: readonly string[],
  options: ChildRunOptions,
): Promise<ChildRunResult> =>
  new Promise((resolve) => {
    const useProcessGroup = process.platform !== 'win32';
    const child = spawn(bin, [...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: useProcessGroup,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const killGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        if (useProcessGroup) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // Process already exited.
      }
    };

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), TERM_GRACE_MS);
      killTimer.unref();
    }, options.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < MAX_CAPTURE_BYTES) {
        const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - stdoutBytes);
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < MAX_CAPTURE_BYTES) {
        const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - stderrBytes);
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      }
    });

    const finish = (status: number | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolve({
        status,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        ...(error ? { error } : {}),
      });
    };

    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code));
  });
