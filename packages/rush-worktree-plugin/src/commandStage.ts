import fs from 'node:fs';
import path from 'node:path';
import type { ProcessRunner, StageOutcome } from './stages.js';

/** Lines of the log quoted in the stage detail when the command fails. */
const TAIL_LINES = 5;
/** Bytes read back from the end of the log to find those lines. */
const TAIL_BYTES = 64 * 1024;

/** What a command stage ran, for the JSON report. */
export interface CommandReport {
  /** The program and its arguments, as the options file gives them. */
  command: string[];
  /** The command's complete output. */
  log: string;
  /** Its exit status. Absent when it did not start, or was stopped. */
  status?: number;
}

/** One run of a command the options file names. */
export interface CommandRun {
  /** The stage, as a message about its log names it: `post-create`. */
  stage: string;
  /** The program, then its arguments. */
  command: readonly string[];
  /** Where it runs. A relative program path resolves against it. */
  cwd: string;
  /** The log file, started over on every run. */
  log: string;
  timeoutSeconds: number;
  /** The options key the timeout message names: `postCreate.timeoutSeconds`. */
  timeoutKey: string;
  /** Variables layered over the current environment for this command only. */
  env?: Record<string, string>;
  /** The last clause of a failure's detail: what is left, and what to do. */
  afterFailure: string;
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
 * Run a command from the options file: the first element is the program, the
 * rest its arguments, each passed to it exactly as given. No shell starts it,
 * so no shell syntax applies; a script runs through its interpreter
 * (`["node", "scripts/setup.mjs"]`). A program given as a relative path
 * resolves against `cwd`, a bare name through PATH. The output goes to `log`
 * (mode 0600, started over on every run), and a command still running after
 * `timeoutSeconds` is stopped together with every process it started.
 */
export function runCommandStage(
  run: CommandRun,
  exec: ProcessRunner,
): { outcome: StageOutcome; report: CommandReport } {
  const { command, log } = run;
  const report: CommandReport = { command: [...command], log };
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
        detail: `cannot write the ${run.stage} log ${log}: ${err instanceof Error ? err.message : String(err)}`,
        ok: false,
      },
      report,
    };
  }
  let r: ReturnType<ProcessRunner>;
  try {
    r = exec(command[0]!, command.slice(1), run.cwd, {
      timeoutMs: run.timeoutSeconds * 1000,
      outputFd: fd,
      ...(run.env === undefined ? {} : { env: run.env }),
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
    why = `${shown} was still running after ${run.timeoutSeconds} s (${run.timeoutKey}) and was stopped`;
  } else if (r.error !== undefined) {
    why = `${shown} did not start: ${r.error.message}`;
  } else {
    if (r.status !== null) report.status = r.status;
    why = `${shown} exited ${r.status ?? 'on a signal'}`;
  }
  const tail = lastLines(log);
  return {
    outcome: {
      detail: `${why}${tail.length > 0 ? ` · last output: ${tail.join(' ⏎ ')}` : ''} · log: ${log} · ${run.afterFailure}`,
      ok: false,
    },
    report,
  };
}
