import fs from 'node:fs';
import path from 'node:path';
import type { ProcessRunner, StageOutcome } from './stages.js';

/** Where the post-create command's output goes, relative to the worktree:
 * under common/temp, which Rush repositories ignore. */
export const POST_CREATE_LOG = path.join(
  'common',
  'temp',
  'rush-worktree-plugin',
  'post-create.log',
);

/** Lines of the log quoted in the stage detail when the command fails. */
const TAIL_LINES = 5;
/** Bytes read back from the end of the log to find those lines. */
const TAIL_BYTES = 64 * 1024;

/** What the post-create stage ran, for the JSON report. */
export interface PostCreateReport {
  /** The program and its arguments, as the options file gives them. */
  command: string[];
  /** The command's complete output. */
  log: string;
  /** Its exit status. Absent when it did not start, or was stopped. */
  status?: number;
}

function lastLines(file: string): string[] {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return buffer
      .toString('utf8')
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0 && !line.startsWith('# '))
      .slice(-TAIL_LINES);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Run the options file's `postCreate.command` in the new worktree: the first
 * element is the program, the rest its arguments, each passed to it exactly
 * as given. No shell starts it, so no shell syntax applies; a script runs
 * through its interpreter (`["node", "scripts/setup.mjs"]`). A program given
 * as a relative path resolves against the worktree, a bare name through PATH.
 * The output goes to {@link POST_CREATE_LOG} (mode 0600, started over on
 * every run), and a command still running after `timeoutSeconds` is stopped
 * together with every process it started.
 */
export function runPostCreate(
  worktreePath: string,
  command: readonly string[],
  timeoutSeconds: number,
  exec: ProcessRunner,
): { outcome: StageOutcome; report: PostCreateReport } {
  const log = path.join(worktreePath, POST_CREATE_LOG);
  const report: PostCreateReport = { command: [...command], log };
  const shown = command.map((part) => JSON.stringify(part)).join(' ');
  let fd: number | undefined;
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fd = fs.openSync(log, 'w', 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, `# ${new Date().toISOString()} rush-worktree-plugin: ${shown}\n`);
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd);
    return {
      outcome: {
        detail: `cannot write the post-create log ${log}: ${err instanceof Error ? err.message : String(err)}`,
        ok: false,
      },
      report,
    };
  }
  let r: ReturnType<ProcessRunner>;
  try {
    r = exec(command[0]!, command.slice(1), worktreePath, {
      timeoutMs: timeoutSeconds * 1000,
      outputFd: fd,
    });
    // A runner that captured the output instead of writing it to the log
    // (the option is advisory) still gets it into the log.
    if (r.stdout) fs.writeSync(fd, r.stdout.endsWith('\n') ? r.stdout : `${r.stdout}\n`);
    if (r.stderr) fs.writeSync(fd, r.stderr.endsWith('\n') ? r.stderr : `${r.stderr}\n`);
  } finally {
    fs.closeSync(fd);
  }
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (r.error === undefined && r.status === 0) {
    report.status = 0;
    return { outcome: { detail: `${shown} exited 0 · log: ${log}`, ok: true }, report };
  }
  let why: string;
  if (code === 'ETIMEDOUT') {
    why = `${shown} was still running after ${timeoutSeconds} s (postCreate.timeoutSeconds) and was stopped`;
  } else if (r.error !== undefined) {
    why = `${shown} did not start: ${r.error.message}`;
  } else {
    if (r.status !== null) report.status = r.status;
    why = `${shown} exited ${r.status ?? 'on a signal'}`;
  }
  const tail = lastLines(log);
  return {
    outcome: {
      detail: `${why}${tail.length > 0 ? ` · last output: ${tail.join(' ⏎ ')}` : ''} · log: ${log} · the worktree is kept; fix the command and re-run create, which converges and runs it again`,
      ok: false,
    },
    report,
  };
}
