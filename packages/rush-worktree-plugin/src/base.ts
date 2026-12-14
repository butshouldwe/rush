import fs from 'node:fs';
import path from 'node:path';
import {
  GIT_RETRY_ATTEMPTS,
  GIT_RETRY_DELAY_MS,
  isLockContention,
  resolveCommitOid,
  sleepMs,
} from './gitWorktree.js';
import type { BaseOptions } from './pluginOptions.js';
import type { ProcessRunner } from './stages.js';

/**
 * Which ref a new branch starts from (create), or which ref a branch must be
 * contained in before it is deleted (remove):
 *  - `auto`: the upstream remote's default branch, fetched first. The remote
 *    is the source checkout's current upstream remote, else `origin`, else
 *    the only remote. With no remote at all, the source checkout's HEAD.
 *  - `head`: the source checkout's HEAD, never fetched (the 0.3 behaviour).
 *  - `ref`: an explicit ref. A remote-tracking ref (`origin/main`, or a bare
 *    remote name for its default branch) is fetched first; anything else is
 *    resolved from the local object database.
 */
export type BaseSpec = { kind: 'auto' } | { kind: 'head' } | { kind: 'ref'; ref: string };

export interface BasePolicy {
  /** Fetch remote-tracking refs before resolving them. */
  fetch: boolean;
  /** Skip the fetch when FETCH_HEAD shows this exact branch tip was fetched
   * within this window. 0 always fetches. */
  maxAgeMs: number;
  /** Kill a fetch that runs longer than this and fall back to the last-known
   * remote-tracking ref. */
  timeoutMs: number;
}

export const DEFAULT_BASE_POLICY: Readonly<BasePolicy> = Object.freeze({
  fetch: true,
  maxAgeMs: 600_000,
  timeoutMs: 10_000,
});

export type FetchOutcome = 'fetched' | 'fresh' | 'offline' | 'failed' | 'none';

export interface ResolvedBase {
  /** The ref as recorded and reported: `origin/main`, `HEAD`, or the ref given. */
  ref: string;
  oid: string;
  remote?: string;
  branch?: string;
  /** `none` means the ref is local and fetching never applied. */
  fetch: FetchOutcome;
  warning?: string;
  detail: string;
}

export type BaseResolution =
  | { ok: true; base: ResolvedBase }
  /** `usage`: the caller named a ref that does not exist (exit 2), as opposed
   * to a remote or repository problem (exit 1). */
  | { ok: false; detail: string; usage?: boolean };

export function parseBaseSpec(raw: string): BaseSpec {
  return raw === 'HEAD' ? { kind: 'head' } : { kind: 'ref', ref: raw };
}

function seconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(1))} s`;
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.trim().slice(0, 200) ?? '';
}

function resolveHead(repoRoot: string, exec: ProcessRunner, note?: string): BaseResolution {
  const head = resolveCommitOid(repoRoot, 'HEAD', exec, 'source HEAD');
  if (!head.ok) {
    return {
      ok: false,
      detail: `${repoRoot} has no commits (unborn HEAD) — commit once before creating worktrees`,
    };
  }
  return {
    ok: true,
    base: {
      ref: 'HEAD',
      oid: head.oid,
      fetch: 'none',
      detail: `HEAD @ ${head.oid}${note ? ` (${note})` : ''}`,
    },
  };
}

function listRemotes(
  repoRoot: string,
  exec: ProcessRunner,
): { ok: true; remotes: string[] } | { ok: false; detail: string } {
  const r = exec('git', ['remote'], repoRoot);
  if (r.error) return { ok: false, detail: r.error.message };
  if (r.status !== 0) return { ok: false, detail: firstLine(r.stderr) || 'git remote failed' };
  return {
    ok: true,
    remotes: r.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  };
}

/** The remote `auto` uses: the current branch's upstream remote, else
 * `origin`, else the only remote. */
function chooseRemote(repoRoot: string, remotes: string[], exec: ProcessRunner) {
  const head = exec('git', ['symbolic-ref', '-q', '--short', 'HEAD'], repoRoot);
  const current = head.status === 0 ? head.stdout.trim() : '';
  if (current) {
    const configured = exec('git', ['config', '--get', `branch.${current}.remote`], repoRoot);
    const upstream = configured.status === 0 ? configured.stdout.trim() : '';
    if (remotes.includes(upstream)) return upstream;
  }
  if (remotes.includes('origin')) return 'origin';
  return remotes.length === 1 ? remotes[0] : undefined;
}

function peekOid(repoRoot: string, ref: string, exec: ProcessRunner): string | undefined {
  const r = exec('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repoRoot);
  const oid = r.status === 0 ? r.stdout.trim() : '';
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) ? oid : undefined;
}

/** `remote/branch` (or `refs/remotes/remote/branch`) against the configured
 * remotes, longest remote name first. Only used for refs git cannot resolve
 * yet, i.e. remote branches that were never fetched. */
function splitRemoteRef(
  name: string,
  remotes: string[],
): { remote: string; branch: string } | undefined {
  const bare = name.startsWith('refs/remotes/') ? name.slice('refs/remotes/'.length) : name;
  const remote = remotes
    .filter((r) => bare.startsWith(`${r}/`) && bare.length > r.length + 1)
    .toSorted((a, b) => b.length - a.length)[0];
  return remote === undefined ? undefined : { remote, branch: bare.slice(remote.length + 1) };
}

type RefClass =
  | { kind: 'remote-default'; remote: string }
  | { kind: 'tracking'; remote: string; branch: string }
  | { kind: 'local' };

function classifyRef(
  repoRoot: string,
  ref: string,
  remotes: string[],
  exec: ProcessRunner,
): RefClass {
  if (remotes.includes(ref)) return { kind: 'remote-default', remote: ref };
  // Let git resolve the name with its own precedence rules, so a local
  // branch that shadows `origin/x` is treated as the local branch it is.
  const r = exec(
    'git',
    ['rev-parse', '--verify', '--quiet', '--symbolic-full-name', '--end-of-options', ref],
    repoRoot,
  );
  if (r.status === 0) {
    const full = r.stdout.trim();
    if (!full.startsWith('refs/remotes/')) return { kind: 'local' };
    const split = splitRemoteRef(full, remotes);
    return split === undefined ? { kind: 'local' } : { kind: 'tracking', ...split };
  }
  const split = splitRemoteRef(ref, remotes);
  return split === undefined ? { kind: 'local' } : { kind: 'tracking', ...split };
}

/** When FETCH_HEAD shows `branch` was fetched at `oid` within `maxAgeMs`,
 * the age of that fetch; otherwise undefined. FETCH_HEAD records every fetch,
 * so its age alone would trust a fetch of some other branch. */
function fetchedRecently(
  repoRoot: string,
  branch: string,
  oid: string,
  maxAgeMs: number,
  now: number,
  exec: ProcessRunner,
): number | undefined {
  if (maxAgeMs <= 0) return undefined;
  const located = exec('git', ['rev-parse', '--git-path', 'FETCH_HEAD'], repoRoot);
  if (located.status !== 0) return undefined;
  const file = path.resolve(repoRoot, located.stdout.trim());
  let stat: fs.Stats;
  let text: string;
  try {
    stat = fs.statSync(file);
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const age = Math.max(0, now - stat.mtimeMs);
  if (age > maxAgeMs) return undefined;
  const recorded = text.split('\n').some((line) => {
    const [lineOid, , description] = line.split('\t');
    return lineOid === oid && description?.startsWith(`branch '${branch}' of `) === true;
  });
  return recorded ? age : undefined;
}

/** `git fetch <remote> refs/heads/<branch>:refs/remotes/<remote>/<branch>`:
 * fetches one branch into its remote-tracking ref. Never prompts for
 * credentials; bounded by the policy timeout; retried on lock contention from
 * a parallel fetch of the same ref. */
function fetchBranch(
  repoRoot: string,
  remote: string,
  branch: string,
  timeoutMs: number,
  exec: ProcessRunner,
): { ok: true } | { ok: false; reason: string } {
  const args = [
    'fetch',
    '--quiet',
    remote,
    `refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
  ];
  const options = { timeoutMs, env: { GIT_TERMINAL_PROMPT: '0' } };
  let r = exec('git', args, repoRoot, options);
  for (let attempt = 1; attempt < GIT_RETRY_ATTEMPTS; attempt += 1) {
    if (r.status === 0 || r.error || !isLockContention(r.stderr)) break;
    sleepMs(GIT_RETRY_DELAY_MS * attempt);
    r = exec('git', args, repoRoot, options);
  }
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      reason: code === 'ETIMEDOUT' ? `timed out after ${seconds(timeoutMs)}` : r.error.message,
    };
  }
  if (r.status !== 0) {
    return { ok: false, reason: firstLine(r.stderr || r.stdout) || `git fetch exited ${r.status}` };
  }
  return { ok: true };
}

/** True when `branch` is a valid branch name, so it can be spliced into a
 * refspec as one ref. The single check every base goes through before a fetch
 * (the options file, `--base`, `--merged-into` and the recorded base all
 * resolve here). */
function isBranchName(repoRoot: string, branch: string, exec: ProcessRunner): boolean {
  if (branch.length === 0 || branch.startsWith('-')) return false;
  return exec('git', ['check-ref-format', `refs/heads/${branch}`], repoRoot).status === 0;
}

function resolveTracking(
  repoRoot: string,
  remote: string,
  branch: string,
  policy: BasePolicy,
  exec: ProcessRunner,
  now: number,
): BaseResolution {
  if (!isBranchName(repoRoot, branch, exec)) {
    return {
      ok: false,
      usage: true,
      detail: `base "${remote}/${branch}" is not a ref name: the branch part is not a valid branch name`,
    };
  }
  const trackingRef = `refs/remotes/${remote}/${branch}`;
  const ref = `${remote}/${branch}`;
  const known = { ref, remote, branch };
  const before = peekOid(repoRoot, trackingRef, exec);

  if (!policy.fetch) {
    if (before === undefined) {
      return {
        ok: false,
        detail: `${ref} has never been fetched and fetching is off (--offline): fetch it, or pass --base HEAD`,
      };
    }
    return {
      ok: true,
      base: {
        ...known,
        oid: before,
        fetch: 'offline',
        detail: `${ref} @ ${before} (offline: last-known ref, not fetched)`,
      },
    };
  }

  if (before !== undefined) {
    const age = fetchedRecently(repoRoot, branch, before, policy.maxAgeMs, now, exec);
    if (age !== undefined) {
      return {
        ok: true,
        base: {
          ...known,
          oid: before,
          fetch: 'fresh',
          detail: `${ref} @ ${before} (fetch skipped: fetched ${seconds(age)} ago, within ${seconds(policy.maxAgeMs)})`,
        },
      };
    }
  }

  const started = Date.now();
  const fetched = fetchBranch(repoRoot, remote, branch, policy.timeoutMs, exec);
  if (!fetched.ok) {
    if (before === undefined) {
      return {
        ok: false,
        detail: `could not fetch ${ref} (${fetched.reason}) and there is no local copy of it: check the remote, or pass --base HEAD`,
      };
    }
    const warning = `fetch failed (${fetched.reason}); using the last-known ${ref}`;
    return {
      ok: true,
      base: {
        ...known,
        oid: before,
        fetch: 'failed',
        warning,
        detail: `${ref} @ ${before} · warning: ${warning}`,
      },
    };
  }
  const after = peekOid(repoRoot, trackingRef, exec);
  if (after === undefined) {
    return {
      ok: false,
      detail: `fetched ${remote} ${branch}, but ${trackingRef} was not updated: ${remote}'s fetch refspec does not map it`,
    };
  }
  return {
    ok: true,
    base: {
      ...known,
      oid: after,
      fetch: 'fetched',
      detail: `${ref} @ ${after} (fetched in ${Date.now() - started} ms)`,
    },
  };
}

function resolveRemoteDefault(
  repoRoot: string,
  remote: string,
  policy: BasePolicy,
  exec: ProcessRunner,
  now: number,
): BaseResolution {
  const prefix = `refs/remotes/${remote}/`;
  const r = exec('git', ['symbolic-ref', '-q', `${prefix}HEAD`], repoRoot);
  const target = r.status === 0 ? r.stdout.trim() : '';
  if (!target.startsWith(prefix) || target.length === prefix.length) {
    return {
      ok: false,
      detail: `cannot tell which branch is ${remote}'s default (${prefix}HEAD is not set): run "git remote set-head ${remote} --auto", or name the base explicitly (--base ${remote}/<branch>, or "base.ref" in the options file)`,
    };
  }
  return resolveTracking(repoRoot, remote, target.slice(prefix.length), policy, exec, now);
}

/** Resolve a base (or proof target) to one commit, fetching first where the
 * policy allows. Never falls back silently to the local HEAD: that happens
 * only for `head`, or for `auto` in a repository with no remote, and the
 * detail says so. */
export function resolveBase(
  repoRoot: string,
  spec: BaseSpec,
  policy: BasePolicy,
  exec: ProcessRunner,
  { subject = 'base', now = Date.now() }: { subject?: string; now?: number } = {},
): BaseResolution {
  if (spec.kind === 'head') return resolveHead(repoRoot, exec);
  if (spec.kind === 'ref' && (spec.ref.length === 0 || spec.ref.startsWith('-'))) {
    return { ok: false, usage: true, detail: `${subject} "${spec.ref}" is not a ref name` };
  }

  const listed = listRemotes(repoRoot, exec);
  if (!listed.ok) return { ok: false, detail: listed.detail };
  const { remotes } = listed;

  if (spec.kind === 'auto') {
    if (remotes.length === 0) {
      return resolveHead(
        repoRoot,
        exec,
        'no git remote is configured; based on the source checkout HEAD',
      );
    }
    const remote = chooseRemote(repoRoot, remotes, exec);
    if (remote === undefined) {
      return {
        ok: false,
        detail: `several remotes (${remotes.join(', ')}) and none is origin or the current branch's upstream: name the base explicitly (--base <remote>/<branch>, or "base.ref" in the options file)`,
      };
    }
    return resolveRemoteDefault(repoRoot, remote, policy, exec, now);
  }

  const classified = classifyRef(repoRoot, spec.ref, remotes, exec);
  if (classified.kind === 'remote-default') {
    return resolveRemoteDefault(repoRoot, classified.remote, policy, exec, now);
  }
  if (classified.kind === 'tracking') {
    return resolveTracking(repoRoot, classified.remote, classified.branch, policy, exec, now);
  }
  const local = resolveCommitOid(repoRoot, spec.ref, exec, subject);
  if (!local.ok) return { ok: false, usage: local.error === undefined, detail: local.detail };
  return {
    ok: true,
    base: {
      ref: spec.ref,
      oid: local.oid,
      fetch: 'none',
      detail: `${spec.ref} @ ${local.oid} (local ref)`,
    },
  };
}

/** The runtime policy for one run: the options file's `base` block, with
 * `--offline` turning fetching off. */
export function basePolicyFrom(options: BaseOptions, offline = false): BasePolicy {
  return {
    fetch: options.fetch && !offline,
    maxAgeMs: options.fetchMaxAgeSeconds * 1000,
    timeoutMs: options.fetchTimeoutSeconds * 1000,
  };
}

/** Git config keys, under `branch.<name>.`, that record what a worktree's
 * branch was based on, so remove (and rebase or list tooling) share one
 * answer: the ref as given, and the commit it resolved to at creation. */
export const BASE_CONFIG_KEY = 'worktreeBase';
export const BASE_OID_CONFIG_KEY = 'worktreeBaseOid';

function configKey(branch: string, key: string): string {
  return `branch.${branch}.${key}`;
}

function gitConfig(
  repoRoot: string,
  args: string[],
  exec: ProcessRunner,
): ReturnType<ProcessRunner> {
  const full = ['config', '--local', ...args];
  let r = exec('git', full, repoRoot);
  for (let attempt = 1; attempt < GIT_RETRY_ATTEMPTS; attempt += 1) {
    if (r.status === 0 || r.error || !isLockContention(r.stderr)) break;
    sleepMs(GIT_RETRY_DELAY_MS * attempt);
    r = exec('git', full, repoRoot);
  }
  return r;
}

/** A base worth proving removal against later: HEAD or a branch, local or
 * remote-tracking. A commit ID or an expression such as `main~3` names a
 * fixed point that later merges never reach. */
function isMovingRef(repoRoot: string, ref: string, exec: ProcessRunner): boolean {
  if (ref === 'HEAD') return true;
  const r = exec(
    'git',
    ['rev-parse', '--verify', '--quiet', '--symbolic-full-name', '--end-of-options', ref],
    repoRoot,
  );
  const full = r.status === 0 ? r.stdout.trim() : '';
  return full.startsWith('refs/heads/') || full.startsWith('refs/remotes/');
}

/** Record the base in git config. The ref is recorded only when it moves
 * (HEAD or a branch), since remove proves containment against it; the commit
 * it resolved to is always recorded. */
export function recordBase(
  repoRoot: string,
  branch: string,
  base: { ref: string; oid: string },
  exec: ProcessRunner,
): { ok: true } | { ok: false; detail: string } {
  const entries: Array<readonly [string, string]> = [[BASE_OID_CONFIG_KEY, base.oid]];
  if (isMovingRef(repoRoot, base.ref, exec)) entries.unshift([BASE_CONFIG_KEY, base.ref]);
  for (const [key, value] of entries) {
    const r = gitConfig(repoRoot, [configKey(branch, key), value], exec);
    if (r.error) return { ok: false, detail: r.error.message };
    if (r.status !== 0)
      return { ok: false, detail: firstLine(r.stderr) || `git config exited ${r.status}` };
  }
  return { ok: true };
}

export function readRecordedBase(
  repoRoot: string,
  branch: string,
  exec: ProcessRunner,
): string | undefined {
  const r = exec(
    'git',
    ['config', '--local', '--get', configKey(branch, BASE_CONFIG_KEY)],
    repoRoot,
  );
  const value = r.status === 0 ? r.stdout.trim() : '';
  return value.length > 0 ? value : undefined;
}

/** True when either key is recorded for the branch: a base given as a fixed
 * commit records only `worktreeBaseOid`. */
export function hasRecordedBase(repoRoot: string, branch: string, exec: ProcessRunner): boolean {
  return [BASE_CONFIG_KEY, BASE_OID_CONFIG_KEY].some((key) => {
    const r = exec('git', ['config', '--local', '--get', configKey(branch, key)], repoRoot);
    return r.status === 0 && r.stdout.trim().length > 0;
  });
}

/** Remove only the keys this plugin wrote; the rest of the branch's config
 * section belongs to the user. Exit 5 means the key was already absent. */
export function forgetBase(
  repoRoot: string,
  branch: string,
  exec: ProcessRunner,
): { ok: true; removed: boolean } | { ok: false; detail: string } {
  let removed = false;
  for (const key of [BASE_CONFIG_KEY, BASE_OID_CONFIG_KEY]) {
    const r = gitConfig(repoRoot, ['--unset-all', configKey(branch, key)], exec);
    if (r.error) return { ok: false, detail: r.error.message };
    if (r.status === 0) removed = true;
    else if (r.status !== 5) {
      return { ok: false, detail: firstLine(r.stderr) || `git config exited ${r.status}` };
    }
  }
  return { ok: true, removed };
}
