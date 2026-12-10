import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProcessRunner } from './stages.js';
import {
  authenticatedAdminDir,
  deregister,
  listRegistrations,
  physicalPath,
  sourceGitDirOf,
} from './worktreeRegistration.js';

/**
 * Removed worktrees are renamed into `<source>/.git/rush-worktree-recycler/`
 * and deleted there by a detached process, the pattern Rush itself uses for
 * stale autoinstaller folders (`common/temp/rush-recycler`). A rename on one
 * volume takes milliseconds whatever the tree holds; deleting an installed
 * tree takes seconds to minutes. Inside `.git` the entries are invisible to
 * `git status`, to the worktree layouts and to most file watchers.
 */
export const RECYCLER_DIR = 'rush-worktree-recycler';

/** A sweep leaves younger entries alone: the delete spawned for them by the
 * run that recycled them may still be running. Deleting twice would be
 * harmless, only wasted I/O. */
export const RECYCLER_SWEEP_MIN_AGE_MS = 10 * 60 * 1000;

/** `<worktree basename>-<epoch ms>-<pid>-<8 hex>`. Only names of this shape
 * are ever deleted, so nothing else put in the folder is touched. */
const ENTRY_NAME = /^.+-(\d{13})-\d+-[0-9a-f]{8}$/;

export function recyclerRootOf(sourceRoot: string): string | undefined {
  const gitDir = sourceGitDirOf(sourceRoot);
  return gitDir === undefined ? undefined : path.join(gitDir, RECYCLER_DIR);
}

function entryNameFor(worktreePath: string, now: number): string {
  return `${path.basename(worktreePath)}-${now}-${process.pid}-${randomBytes(4).toString('hex')}`;
}

/** Deletes `names` inside `recyclerRoot` without blocking the caller. */
export type BackgroundDelete = (recyclerRoot: string, names: string[]) => void;

/** The script the detached process runs. It re-checks everything it is
 * given: the root must be a real directory and each name a single path
 * segment, so a bad argument can never widen the delete. */
const DELETE_SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  'const [root, ...names] = process.argv.slice(1);',
  'const stat = fs.lstatSync(root, { throwIfNoEntry: false });',
  'if (stat && stat.isDirectory()) {',
  '  for (const name of names) {',
  "    if (!name || name === '.' || name === '..' || path.basename(name) !== name) continue;",
  '    try {',
  '      fs.rmSync(path.join(root, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });',
  '    } catch {}',
  '  }',
  '}',
].join('\n');

/** Default `BackgroundDelete`: a detached Node process, by `process.execPath`,
 * in its own process group so the caller's Ctrl-C does not reach it. Its
 * working directory is the recycler's parent, never inside a tree it
 * deletes. */
export const spawnBackgroundDelete: BackgroundDelete = (recyclerRoot, names) => {
  if (names.length === 0) return;
  const child = spawn(process.execPath, ['-e', DELETE_SCRIPT, recyclerRoot, ...names], {
    cwd: path.dirname(recyclerRoot),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {
    // the entries stay; the next create or remove sweeps them
  });
  child.unref();
};

export type Recycle =
  | { ok: true; entry: string; recyclerRoot: string; name: string }
  /** Nothing changed: remove the worktree in place instead. */
  | { ok: false; detail: string; movedTo?: undefined }
  /** The tree was moved but is still registered at `movedTo`: remove it
   * there in place, so git deletes tree and registration together. */
  | { ok: false; detail: string; movedTo: string };

/**
 * Move a worktree into the recycler and deregister it, leaving its files for
 * a background delete. `git worktree move` does the rename, so git's own
 * refusals apply unchanged: a locked worktree, one containing submodules, and
 * a destination on another volume (EXDEV) all fail here before anything
 * changes. The registration is then deleted through its authenticated
 * `gitdir` backlink, which now names the recycler entry. No repo-wide prune
 * runs, so no other worktree's registration is touched.
 *
 * The caller has already checked the tree is clean (unless forced) and that
 * its HEAD is the one the removal proof covered.
 */
export function recycleWorktree(
  sourceRoot: string,
  worktreePath: string,
  exec: ProcessRunner,
  now: number = Date.now(),
): Recycle {
  const recyclerRoot = recyclerRootOf(sourceRoot);
  if (recyclerRoot === undefined) {
    return { ok: false, detail: 'the source checkout has no .git directory' };
  }
  const adminDir = authenticatedAdminDir(sourceRoot, worktreePath);
  if (adminDir === undefined) {
    return { ok: false, detail: 'its registration did not authenticate' };
  }
  try {
    fs.mkdirSync(recyclerRoot, { recursive: true });
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
  const rootStat = fs.lstatSync(recyclerRoot, { throwIfNoEntry: false });
  if (rootStat?.isDirectory() !== true) {
    return { ok: false, detail: `${recyclerRoot} is not a directory` };
  }
  const name = entryNameFor(worktreePath, now);
  const entry = path.join(recyclerRoot, name);
  const moved = exec('git', ['worktree', 'move', worktreePath, entry], sourceRoot);
  if (moved.error) return { ok: false, detail: moved.error.message };
  if (moved.status !== 0) {
    const reason = (moved.stderr || moved.stdout).trim().split('\n')[0] ?? '';
    if (!fs.existsSync(worktreePath) && fs.existsSync(entry)) {
      return { ok: false, detail: reason || 'git worktree move failed', movedTo: entry };
    }
    return { ok: false, detail: reason || 'git worktree move failed' };
  }
  // The same administrative directory must now name the recycler entry.
  if (authenticatedAdminDir(sourceRoot, entry) !== adminDir) {
    return { ok: false, detail: 'the moved registration did not authenticate', movedTo: entry };
  }
  const deregistered = deregister(
    { adminDir, worktreeRoot: entry, locked: false, stale: false },
    { expectedWorktreeRoot: entry },
  );
  if (!deregistered.ok) return { ok: false, detail: deregistered.detail, movedTo: entry };
  return { ok: true, entry, recyclerRoot, name };
}

export interface Sweep {
  recyclerRoot: string;
  /** Entries old enough to delete, and no longer registered. */
  names: string[];
  /** Registrations inside the recycler that were deleted: a run that stopped
   * between moving a tree and deregistering it. */
  deregistered: number;
}

/**
 * Find recycler entries a previous run left behind (its background delete
 * was killed, or the machine went down) that are older than `minAgeMs`.
 * Writes only to registrations that point into the recycler, which only
 * this plugin creates; it deletes no files itself.
 */
export function sweepRecycler(
  sourceRoot: string,
  now: number = Date.now(),
  minAgeMs: number = RECYCLER_SWEEP_MIN_AGE_MS,
): Sweep | undefined {
  const recyclerRoot = recyclerRootOf(sourceRoot);
  if (recyclerRoot === undefined) return undefined;
  if (fs.lstatSync(recyclerRoot, { throwIfNoEntry: false })?.isDirectory() !== true) {
    return undefined;
  }
  const old = new Set<string>();
  for (const name of fs.readdirSync(recyclerRoot)) {
    const match = ENTRY_NAME.exec(name);
    if (match && now - Number(match[1]) >= minAgeMs) old.add(name);
  }
  if (old.size === 0) return { recyclerRoot, names: [], deregistered: 0 };

  const physicalRoot = physicalPath(recyclerRoot);
  let deregistered = 0;
  const stillRegistered = new Set<string>();
  for (const registration of listRegistrations(sourceRoot)) {
    const root = physicalPath(registration.worktreeRoot);
    if (path.dirname(root) !== physicalRoot) continue;
    const name = path.basename(root);
    if (!old.has(name)) continue;
    const result = deregister(registration, { expectedWorktreeRoot: registration.worktreeRoot });
    if (result.ok) deregistered += 1;
    else stillRegistered.add(name);
  }
  return {
    recyclerRoot,
    names: [...old].filter((name) => !stillRegistered.has(name)),
    deregistered,
  };
}

/** Registrations that would make `git worktree add <worktreePath> [branch]`
 * refuse, or keep a branch checked out in git's eyes: the target path's own,
 * and, for `branchRef`, one that still holds that branch. Only unlocked ones
 * whose tree is gone (git's own prune rule) or sits in this plugin's
 * recycler are deleted. Every other registration, stale or not, is left
 * alone: this replaces a repo-wide `git worktree prune`. */
export function deregisterBlocking(
  sourceRoot: string,
  worktreePath: string,
  branchRef: string | undefined,
  exec: ProcessRunner,
): { removed: string[]; kept: string[] } {
  const removed: string[] = [];
  const kept: string[] = [];
  const target = physicalPath(worktreePath);
  const recyclerRoot = recyclerRootOf(sourceRoot);
  const physicalRecycler = recyclerRoot === undefined ? undefined : physicalPath(recyclerRoot);
  const recycled = (root: string): boolean => path.dirname(root) === physicalRecycler;
  const registrations = listRegistrations(sourceRoot).filter(
    (r) => r.stale || recycled(physicalPath(r.worktreeRoot)),
  );
  if (registrations.length === 0) return { removed, kept };

  // Which branch a registration holds is git's to say: with the reftable
  // backend a worktree's HEAD file is a placeholder.
  let holdsBranch = new Set<string>();
  if (branchRef !== undefined) {
    const listed = exec('git', ['worktree', 'list', '--porcelain'], sourceRoot);
    if (!listed.error && listed.status === 0)
      holdsBranch = worktreesHolding(listed.stdout, branchRef);
  }
  for (const registration of registrations) {
    const root = physicalPath(registration.worktreeRoot);
    if (root !== target && !holdsBranch.has(root)) continue;
    if (registration.locked) {
      kept.push(`${registration.worktreeRoot} (locked)`);
      continue;
    }
    const result = deregister(
      registration,
      recycled(root) ? { expectedWorktreeRoot: registration.worktreeRoot } : {},
    );
    if (result.ok) removed.push(registration.worktreeRoot);
    else kept.push(`${registration.worktreeRoot} (${result.detail})`);
  }
  return { removed, kept };
}

/** Working trees (by physical path) that `git worktree list --porcelain`
 * shows holding `branchRef`. */
function worktreesHolding(porcelain: string, branchRef: string): Set<string> {
  const holders = new Set<string>();
  for (const record of porcelain.replaceAll('\r\n', '\n').split('\n\n')) {
    const lines = record.split('\n');
    const worktree = lines.find((line) => line.startsWith('worktree '));
    if (worktree === undefined) continue;
    if (lines.includes(`branch ${branchRef}`)) {
      holders.add(physicalPath(worktree.slice('worktree '.length)));
    }
  }
  return holders;
}
