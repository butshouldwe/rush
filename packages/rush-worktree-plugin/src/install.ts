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
  /** Present when the install failed. */
  failure?: InstallFailure;
}

export interface RushInstallRun {
  outcome: StageOutcome;
  engine: RushEngine;
  report: InstallReport;
}

/** The end of the log, as text. */
function readTail(file: string): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, CLASSIFY_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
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
 * proved it, what to do, and the log. */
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
  let r: ReturnType<ProcessRunner>;
  try {
    r = exec(engine.bin, args, checkout, {
      ...(engine.env === undefined ? {} : { env: engine.env }),
      timeoutMs: policy.timeoutSeconds * 1000,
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
  if (r.status === 0 && r.error === undefined) {
    return {
      outcome: {
        detail: `${
          to.length > 0 ? `rush install ok (filtered: ${to.join(', ')})` : 'rush install ok'
        } · engine: ${engine.detail}`,
        ok: true,
      },
      engine,
      report,
    };
  }
  if (r.error !== undefined && code !== 'ETIMEDOUT') {
    return {
      outcome: { detail: `${r.error.message} · log: ${log} · engine: ${engine.detail}`, ok: false },
      engine,
      report,
    };
  }
  const failure = classifyInstallFailure(readTail(log), {
    timedOut: code === 'ETIMEDOUT',
    timeoutSeconds: policy.timeoutSeconds,
    hints: policy.hints,
  });
  report.failure = failure;
  return {
    outcome: {
      detail: `${formatInstallFailure(failure)} · log: ${log} · engine: ${engine.detail}`,
      ok: false,
    },
    engine,
    report,
  };
}
