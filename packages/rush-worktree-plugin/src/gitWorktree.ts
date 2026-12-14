import path from 'node:path';
import { UsageError, type ProcessRunner } from './stages.js';

/** Parallel creates can transiently collide on git's own repo-level locks
 * (packed-refs.lock, config.lock, a remote-tracking ref's lock during
 * fetch). That contention is retriable by definition: the holder finishes in
 * milliseconds. */
export const GIT_RETRY_ATTEMPTS = 3;
export const GIT_RETRY_DELAY_MS = 150;

export function isLockContention(stderr: string): boolean {
  return /\.lock['"]?[:.]?\s|File exists|another git process|cannot lock ref/i.test(stderr);
}

/** The line of git's stderr that says what failed: its first `fatal:` or
 * `error:` line (git prints progress such as "Preparing worktree" first),
 * else its first line. */
export function gitErrorLine(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const failure = lines.find((line) => /^(fatal|error):/.test(line)) ?? lines[0] ?? '';
  return failure.slice(0, 200);
}

export function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export type CommitResolution =
  | { ok: true; oid: string }
  | { ok: false; detail: string; error?: Error };

/** Resolve a local ref to exactly one full commit OID. `^{commit}` rejects
 * blobs/trees while peeling annotated tags; `--end-of-options` prevents a
 * ref-shaped option from changing the command. Git can warn about an
 * ambiguous short ref while still printing an OID, so stderr is part of the
 * validation result rather than incidental output. */
export function resolveCommitOid(
  repoRoot: string,
  ref: string,
  exec: ProcessRunner,
  subject: string = 'start point',
): CommitResolution {
  if (ref.length === 0) {
    return { ok: false, detail: `${subject} must not be empty` };
  }
  const result = exec(
    'git',
    ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
    repoRoot,
  );
  if (result.error) {
    return { ok: false, detail: result.error.message, error: result.error };
  }
  const oid = result.stdout.trim();
  const isFullOid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid);
  if (result.status !== 0 || /ambiguous/i.test(result.stderr) || !isFullOid) {
    return {
      ok: false,
      detail: `${subject} "${ref}" does not resolve to one unambiguous commit`,
    };
  }
  return { ok: true, oid };
}

export type AncestryCheck =
  | { ok: true; isAncestor: boolean }
  | { ok: false; detail: string; error?: Error };

/** Check whether one already-resolved commit is an ancestor of another.
 * Exit 1 is Git's ordinary "no" answer; every other nonzero status is an
 * inspection failure and must not authorize removal. */
export function checkAncestor(
  repoRoot: string,
  ancestorOid: string,
  targetOid: string,
  exec: ProcessRunner,
): AncestryCheck {
  const result = exec('git', ['merge-base', '--is-ancestor', ancestorOid, targetOid], repoRoot);
  if (result.error) {
    return { ok: false, detail: result.error.message, error: result.error };
  }
  if (result.status === 0) return { ok: true, isAncestor: true };
  if (result.status === 1) return { ok: true, isAncestor: false };
  return {
    ok: false,
    detail: (result.stderr || result.stdout).trim() || 'git ancestry check failed',
  };
}

/** Resolve an already-validated commit OID to its full tree OID. Exact tree
 * equality is the conservative squash-merge proof: any conflict resolution,
 * extra file, or later mainline change intentionally makes it fail. */
export function resolveTreeOid(
  repoRoot: string,
  commitOid: string,
  exec: ProcessRunner,
): CommitResolution {
  const result = exec(
    'git',
    ['rev-parse', '--verify', '--end-of-options', `${commitOid}^{tree}`],
    repoRoot,
  );
  if (result.error) {
    return { ok: false, detail: result.error.message, error: result.error };
  }
  const oid = result.stdout.trim();
  const isFullOid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid);
  if (result.status !== 0 || !isFullOid) {
    return {
      ok: false,
      detail: (result.stderr || result.stdout).trim() || `could not resolve tree for ${commitOid}`,
    };
  }
  return { ok: true, oid };
}

/**
 * Where a branch's worktree lives:
 *  - `sibling` (default): OUTSIDE the repo at
 *    `<parent-of-repo>/.worktrees/<repo-name>/<branch>`.
 *  - `in-repo`: inside the checkout at `<repo>/.worktrees/<branch>`.
 */
export function worktreePathFor(
  repoRoot: string,
  branch: string,
  layout: 'sibling' | 'in-repo' = 'sibling',
): string {
  if (layout === 'in-repo') return path.join(repoRoot, '.worktrees', branch);
  const repoName = path.basename(repoRoot);
  const parent = path.dirname(repoRoot);
  return path.join(parent, '.worktrees', repoName, branch);
}

/** The directory every worktree of this layout lives under: the boundary the
 * remove sweep must never cross. */
export function worktreesRootFor(
  repoRoot: string,
  layout: 'sibling' | 'in-repo' = 'sibling',
): string {
  return layout === 'in-repo'
    ? path.join(repoRoot, '.worktrees')
    : path.join(path.dirname(repoRoot), '.worktrees', path.basename(repoRoot));
}

/** Windows-reserved device names are uncreatable/aliased as path segments on
 * win32 (`con`, `nul`, `com1`…); rejected on every platform so a branch made
 * on Linux never produces a worktree a Windows checkout cannot hold. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Branch names become filesystem paths under .worktrees/<repo>/, so anything
 * that would escape that directory is rejected outright. Slashes are allowed
 * (feat/x is idiomatic) — traversal and absolute paths are not.
 */
export function validateBranchName(branch: string): void {
  if (branch.length === 0) throw new UsageError('branch name is empty');
  if (path.isAbsolute(branch)) {
    throw new UsageError(`branch name "${branch}" must not be absolute`);
  }
  const segments = branch.split(/[/\\]/);
  if (
    segments.some(
      (s) =>
        s === '' ||
        s === '.' ||
        s === '..' ||
        s.startsWith('.') ||
        s.endsWith('.') ||
        s.endsWith('.lock') ||
        WINDOWS_RESERVED.test(s) ||
        // oxlint-disable-next-line no-control-regex -- intentional: rejecting control characters is the point of this check (git refnames forbid them).
        /[\x00-\x1f\x7f]/.test(s),
    )
  ) {
    throw new UsageError(
      `branch name "${branch}" contains an empty, traversal, dot-prefixed/suffixed, .lock-suffixed, Windows-reserved, or control-character path segment`,
    );
  }
  // git's own most common refname rejections — plus <>|" (legal in git
  // refnames but unrepresentable as win32 path characters) — checked early
  // for a better error.
  if (/[\s~^:?*[\]@{\\<>|"]|\.\.|\/\/|\.lock$|\/$|^\/|^-/.test(branch) || branch.endsWith('.')) {
    throw new UsageError(`branch name "${branch}" is not a valid git branch name`);
  }
}
