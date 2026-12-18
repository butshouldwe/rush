import fs from 'node:fs';
import path from 'node:path';
import {
  classifyInstallFailure,
  formatInstallFailure,
  type InstallFailure,
  type InstallHints,
} from './installFailure.js';
import { DEFAULT_INSTALL_TIMEOUT_SECONDS } from './pluginOptions.js';
import { resolveRushEngine, type InvokingRush, type RushEngine } from './rushEngine.js';
import type { ProcessRunner, StageOutcome } from './stages.js';

/** Share the source checkout's pnpm store and build cache with the worktree.
 * Both live under common/temp (never tracked), so symlinks are safe and make
 * installs hardlink from a warm store and builds restore from a warm cache.
 *
 * Resilience contract: sharing is an optimization, never a gate. Any failure
 * (Windows symlink privileges, races with a parallel create, exotic
 * filesystems) downgrades to a legible warning and the install simply runs
 * cold. On win32 a directory junction — which needs no privilege — is tried
 * before giving up. An EEXIST from a parallel create is success: someone
 * linked it first. lstat (not exists) classifies the target, so a dangling
 * link is repaired and real pre-existing content is reported truthfully as
 * NOT shared rather than as "already linked". */
export function linkSharedState(sourceRoot: string, worktreePath: string): StageOutcome {
  const linked: string[] = [];
  const already: string[] = [];
  const notShared: string[] = [];
  const warnings: string[] = [];
  for (const rel of [
    path.join('common', 'temp', 'pnpm-store'),
    path.join('common', 'temp', 'build-cache'),
  ]) {
    const source = path.join(sourceRoot, rel);
    const target = path.join(worktreePath, rel);
    try {
      fs.mkdirSync(source, { recursive: true });
      const existing = fs.lstatSync(target, { throwIfNoEntry: false });
      if (existing?.isSymbolicLink()) {
        if (fs.existsSync(target)) {
          already.push(rel);
          continue;
        }
        fs.rmSync(target); // dangling link (source moved/removed) — relink
      } else if (existing) {
        notShared.push(rel); // real content (e.g. an earlier cold install) — never clobber
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        fs.symlinkSync(source, target, 'dir');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          already.push(rel); // a parallel create linked it first — same outcome
          continue;
        }
        if (process.platform === 'win32') {
          fs.symlinkSync(source, target, 'junction');
        } else {
          throw err;
        }
      }
      linked.push(rel);
    } catch (err) {
      warnings.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const parts: string[] = [];
  if (linked.length > 0) parts.push(`linked ${linked.join(', ')}`);
  if (
    already.length > 0 &&
    linked.length === 0 &&
    notShared.length === 0 &&
    warnings.length === 0
  ) {
    parts.push('already linked');
  }
  if (notShared.length > 0) {
    parts.push(`pre-existing content, NOT shared: ${notShared.join(', ')}`);
  }
  if (warnings.length > 0) {
    parts.push(`sharing unavailable (${warnings.join('; ')}) — installs will run cold`);
  }
  return { detail: parts.join(' · ') || 'already linked', ok: true };
}

/** A store-fault retry runs only with at least 1/RETRY_MIN_SHARE of
 * install.timeoutSeconds left. */
const RETRY_MIN_SHARE = 4;

/** Where an install's complete output goes, relative to the checkout:
 * under common/temp, which Rush repositories ignore. */
export const INSTALL_LOG = path.join('common', 'temp', 'rush-worktree-plugin', 'install.log');

/** Most of a log read back to classify a failure: the end of it, where Rush
 * and pnpm print the error. */
const CLASSIFY_TAIL_BYTES = 4 * 1024 * 1024;

export interface InstallPolicy {
  /** Stop the install, with every process it started, after this long. */
  timeoutSeconds: number;
  hints: InstallHints;
  /** Add to the log instead of starting it over: a later install of the same
   * create (after a hydrated copy was dropped) keeps the first one's output. */
  appendLog?: boolean;
}

export const DEFAULT_INSTALL_POLICY: InstallPolicy = Object.freeze({
  timeoutSeconds: DEFAULT_INSTALL_TIMEOUT_SECONDS,
  hints: Object.freeze({}),
}) as InstallPolicy;

/** What one install left behind, for the JSON report. */
export interface InstallReport {
  /** The complete output of the last install, or of every install of this
   * create when one was retried. */
  log: string;
  /** Present when the install failed: why, read from the output of its last
   * run alone. */
  failure?: InstallFailure;
  /** Present when a store fault made the install run a second time. */
  retry?: InstallRetry;
}

/** The second run of an install whose first run failed with a store fault
 * (see {@link runRushInstall}). */
export interface InstallRetry {
  /** Why the first run failed: always class `store`. */
  after: InstallFailure;
  /** The second run completed. When it did not, the report's `failure` says
   * why, read from that run's output alone. */
  ok: boolean;
}

export interface RushInstallRun {
  outcome: StageOutcome;
  engine: RushEngine;
  report: InstallReport;
}

/** The end of the log from byte `from` on, as text: the output of one run. */
function readTail(file: string, from: number): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.min(size, Math.max(from, size - CLASSIFY_TAIL_BYTES));
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** How one run of the install ended. */
interface InstallRun {
  ok: boolean;
  /** Why it failed, read from what this run wrote to the log. Absent when it
   * completed, or when the runner reported an error of its own. */
  failure?: InstallFailure;
  /** For a failed run, what the stage detail says: the classified failure,
   * or the runner's own message. */
  why?: string;
}

interface InstallCommand {
  exec: ProcessRunner;
  engine: RushEngine;
  args: string[];
  checkout: string;
  /** The log, and the descriptor it is open on. */
  log: string;
  fd: number;
}

/** Run the install once, its output added to the open log, and classify a
 * failure from this run's output alone: a second run's failure is named for
 * what it is, never for what the first run printed. */
function runOnce(command: InstallCommand, timeoutMs: number, policy: InstallPolicy): InstallRun {
  const { exec, engine, args, checkout, log, fd } = command;
  const from = fs.fstatSync(fd).size;
  const r = exec(engine.bin, args, checkout, {
    ...(engine.env === undefined ? {} : { env: engine.env }),
    timeoutMs,
    outputFd: fd,
  });
  // A runner that captured the output instead of writing it to the log
  // (the option is advisory) still gets it into the log.
  if (r.stdout) fs.writeSync(fd, r.stdout.endsWith('\n') ? r.stdout : `${r.stdout}\n`);
  if (r.stderr) fs.writeSync(fd, r.stderr.endsWith('\n') ? r.stderr : `${r.stderr}\n`);
  if (r.status === 0 && r.error === undefined) return { ok: true };
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (r.error !== undefined && code !== 'ETIMEDOUT') return { ok: false, why: r.error.message };
  const failure = classifyInstallFailure(readTail(log, from), {
    timedOut: code === 'ETIMEDOUT',
    timeoutSeconds: policy.timeoutSeconds,
    hints: policy.hints,
  });
  return { ok: false, failure, why: formatInstallFailure(failure) };
}

/** `rush install --bypass-policy [--to <project>...]` in `checkout`.
 * An engine already installed for this Rush version and this Node is reused
 * in place; only without one does install-run-rush.js install it into the
 * checkout with npm. process.execPath, not `node`: the running binary is the
 * one Node the caller chose, while a PATH lookup can hit a version-manager
 * shim that has vanished mid-session.
 *
 * The output goes to {@link INSTALL_LOG} as it is written, mode 0600: pnpm
 * lists the auth settings it found after a 401 or 403, with the first
 * characters of each token. A failure is classified from that log (see
 * installFailure.ts), and the stage detail names the class, the line that
 * proved it, what to do, and the log.
 *
 * A `store` failure (pnpm could not link a package out of its store) runs
 * the same command once more, with the same environment; no other class is
 * retried. The second run changes no setting: whether or not the repository
 * turns on pnpm's global virtual store, the worktree ends up installed the
 * way the repository configures it, so its next `rush install` finds the
 * layout it expects. Both runs share one deadline, install.timeoutSeconds
 * from the start of the first, so the retry never makes an install wait
 * longer than that; a second run cut off there is a `timeout`. Each run's
 * failure is read from its own output, and the report keeps the first run's
 * failure under `retry.after`. */
export function runRushInstall(
  checkout: string,
  sourceRoot: string,
  to: readonly string[],
  invokingRush: InvokingRush | undefined,
  exec: ProcessRunner,
  policy: InstallPolicy = DEFAULT_INSTALL_POLICY,
  /** The checkout the command ran from, when it is a linked worktree of
   * `sourceRoot` (see resolveRushEngine). */
  runningRoot?: string,
): RushInstallRun {
  const filters = to.flatMap((project) => ['--to', project]);
  const engine = resolveRushEngine({
    worktreePath: checkout,
    sourceRoot,
    ...(runningRoot === undefined ? {} : { runningRoot }),
    ...(invokingRush === undefined ? {} : { invokingRush }),
  });
  const args = [...engine.prefixArgs, 'install', '--bypass-policy', ...filters];
  const log = path.join(checkout, INSTALL_LOG);
  const report: InstallReport = { log };
  let fd: number | undefined;
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fd = fs.openSync(log, policy.appendLog === true ? 'a' : 'w', 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(
      fd,
      `# ${new Date().toISOString()} rush-worktree-plugin: ${[engine.bin, ...args].join(' ')}\n# in ${checkout} · engine: ${engine.detail}\n`,
    );
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd);
    return {
      outcome: {
        detail: `cannot write the install log ${log}: ${err instanceof Error ? err.message : String(err)}`,
        ok: false,
      },
      engine,
      report,
    };
  }
  // A rush.cmd with no node entry point beside it is not started at all (see
  // rushEngine.ts): the log records why, and nothing is spawned.
  if (engine.unavailable !== undefined) {
    try {
      fs.writeSync(fd, `# not started: ${engine.unavailable}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return {
      outcome: { detail: `${engine.unavailable} · log: ${log}`, ok: false },
      engine,
      report,
    };
  }
  const command: InstallCommand = { exec, engine, args, checkout, log, fd };
  const timeoutMs = policy.timeoutSeconds * 1000;
  let first: InstallRun;
  let second: InstallRun | undefined;
  let left = 0;
  try {
    const deadline = Date.now() + timeoutMs;
    first = runOnce(command, timeoutMs, policy);
    // A store fault is a fault of this install, not of the repository, so
    // the install runs once more, unchanged, in what is left of the same
    // deadline: install.timeoutSeconds bounds both runs together. A run
    // started with less than a quarter of it left would most likely be cut
    // off, and report a timeout where the store fault was the news.
    left = deadline - Date.now();
    if (first.failure?.class === 'store' && left >= timeoutMs / RETRY_MIN_SHARE) {
      fs.writeSync(
        fd,
        `# ${new Date().toISOString()} rush-worktree-plugin: store fault; running the install a second time, with ${Math.ceil(left / 1000)} s left of install.timeoutSeconds\n`,
      );
      second = runOnce(command, left, policy);
    }
  } finally {
    fs.closeSync(fd);
  }
  const where = `log: ${log} · engine: ${engine.detail}`;
  const ok = to.length > 0 ? `rush install ok (filtered: ${to.join(', ')})` : 'rush install ok';
  if (second === undefined) {
    if (first.ok) {
      return { outcome: { detail: `${ok} · engine: ${engine.detail}`, ok: true }, engine, report };
    }
    if (first.failure !== undefined) report.failure = first.failure;
    const skipped =
      first.failure?.class !== 'store'
        ? ''
        : left <= 0
          ? ` · not run again: install.timeoutSeconds (${policy.timeoutSeconds} s) was used up`
          : ` · not run again: ${Math.floor(left / 1000)} s of install.timeoutSeconds (${policy.timeoutSeconds} s) was left, less than the quarter a second run needs`;
    return { outcome: { detail: `${first.why}${skipped} · ${where}`, ok: false }, engine, report };
  }
  const after = first.failure!;
  report.retry = { after, ok: second.ok };
  const retried = `a second run, after a store fault in the first (${after.evidence})`;
  if (second.ok) {
    return { outcome: { detail: `${ok} on ${retried} · ${where}`, ok: true }, engine, report };
  }
  if (second.failure !== undefined) report.failure = second.failure;
  return {
    outcome: { detail: `${second.why} · that was ${retried} · ${where}`, ok: false },
    engine,
    report,
  };
}
