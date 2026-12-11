import fs from 'node:fs';
import path from 'node:path';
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

export interface RushInstallRun {
  outcome: StageOutcome;
  engine: RushEngine;
}

/** `rush install --bypass-policy [--to <project>...]` in `checkout`.
 * An engine already installed for this Rush version and this Node is reused
 * in place; only without one does install-run-rush.js install it into the
 * checkout with npm. process.execPath, not `node`: the running binary is the
 * one Node the caller chose, while a PATH lookup can hit a version-manager
 * shim that has vanished mid-session. */
export function runRushInstall(
  checkout: string,
  sourceRoot: string,
  to: readonly string[],
  invokingRush: InvokingRush | undefined,
  exec: ProcessRunner,
): RushInstallRun {
  const filters = to.flatMap((project) => ['--to', project]);
  const engine = resolveRushEngine({
    worktreePath: checkout,
    sourceRoot,
    ...(invokingRush === undefined ? {} : { invokingRush }),
  });
  const r = exec(
    engine.bin,
    [...engine.prefixArgs, 'install', '--bypass-policy', ...filters],
    checkout,
    engine.env === undefined ? undefined : { env: engine.env },
  );
  if (r.error) return { outcome: { detail: String(r.error.message), ok: false }, engine };
  if (r.status !== 0) {
    const tail = (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ').slice(0, 400);
    return { outcome: { detail: `${tail} · engine: ${engine.detail}`, ok: false }, engine };
  }
  return {
    outcome: {
      detail: `${
        to.length > 0 ? `rush install ok (filtered: ${to.join(', ')})` : 'rush install ok'
      } · engine: ${engine.detail}`,
      ok: true,
    },
    engine,
  };
}
