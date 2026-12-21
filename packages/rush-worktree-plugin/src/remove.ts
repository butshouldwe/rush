import fs from 'node:fs';
import path from 'node:path';
import {
  BASE_CONFIG_KEY,
  basePolicyFrom,
  forgetBase,
  parseBaseSpec,
  readRecordedBase,
  resolveBase,
  type BaseResolution,
  type BaseSpec,
  type ResolvedBase,
} from './base.js';
import { pruneClaudeProjectEntry, type PruneResult } from './claudeState.js';
import {
  countOffBranchCommits,
  worktreeOwnTips,
  resolveCommitOid,
  validateBranchName,
  worktreePathFor,
  worktreesRootFor,
} from './gitWorktree.js';
import { loadPluginOptions, type Layout, type PluginOptions } from './pluginOptions.js';
import { proveContained, type ProofCache, type ProofTier } from './proof.js';
import {
  deregisterBlocking,
  recycleWorktree,
  spawnBackgroundDelete,
  sweepRecycler,
  type BackgroundDelete,
} from './recycler.js';
import { describeOptionsSource, optionsSourceLines, type OptionsSource } from './optionsSource.js';
import { mainRootOf } from './rushRepo.js';
import {
  formatStageReport,
  makeStageRunner,
  runProcess,
  UsageError,
  type ProcessRunner,
  type Stage,
  type StageOutcome,
} from './stages.js';
import { canonicalSource } from './worktree.js';
import { isAuthenticatedLinkedWorktree, lockOf } from './worktreeRegistration.js';

/** How a removal was authorized: a merge proof tier for a branch;
 * `reachable` for a detached worktree whose HEAD, HEAD reflog and
 * per-worktree refs reach only commits on a local or remote-tracking branch,
 * so removing it leaves no commit behind; `forced`;
 * or `not-needed` when there was nothing left to prove. */
export type RemovalProof = ProofTier | 'reachable' | 'forced' | 'not-needed';

/** A merge target resolved to its commit, or why it could not be. */
type TargetCommit = { ok: true; oid: string } | { ok: false; detail: string };

/** The ref a branch is proven against before it is deleted. */
export interface MergeTarget extends ResolvedBase {
  /** `merged-into`: the flag. `recorded-base`: the base recorded at create
   * (`branch.<name>.worktreeBase`). `options-file`: `base.ref`. `default`:
   * the upstream remote's default branch, fetched first. */
  selectedBy: 'merged-into' | 'recorded-base' | 'options-file' | 'default';
}

/** Opaque authorization produced by the read-only preflight. Destructive
 * stages receive this token, never an unchecked CLI ref. */
interface RemovalAuthorization {
  proof: RemovalProof;
  branchOid?: string;
  resolvedTargetOid?: string;
  worktreeBranch?: string;
  worktreeHeadOid?: string;
  worktreePresent: boolean;
}

type WorktreeHeadInspection =
  | { ok: true; branch?: string; oid: string }
  | { ok: false; detail: string };

function inspectWorktreeHead(worktreePath: string, exec: ProcessRunner): WorktreeHeadInspection {
  const symbolic = exec('git', ['symbolic-ref', '-q', 'HEAD'], worktreePath);
  if (symbolic.error) return { detail: symbolic.error.message, ok: false };
  const branch = symbolic.stdout.trim();
  if (
    !(
      (symbolic.status === 0 && /^refs\/heads\/[^\r\n]+$/.test(branch)) ||
      (symbolic.status === 1 && branch.length === 0)
    )
  ) {
    return {
      detail: (symbolic.stderr || symbolic.stdout).trim() || 'could not inspect worktree HEAD',
      ok: false,
    };
  }

  const head = resolveCommitOid(worktreePath, 'HEAD', exec, 'worktree HEAD');
  if (!head.ok) return { detail: head.detail, ok: false };
  return { ...(branch.length === 0 ? {} : { branch }), oid: head.oid, ok: true };
}

/**
 * The read-only preflight for a detached worktree, removed by name. It has no
 * branch to prove merged, so the rule is that removing it leaves nothing
 * behind: the tree is clean, and every commit its HEAD, its HEAD reflog and
 * its per-worktree refs reach is on a local or remote-tracking branch.
 * `force` bypasses both. It never bypasses git's
 * lock, refused before this runs, or a worktree that is on a branch.
 */
function detachedPreflight(
  from: string,
  worktreePath: string,
  force: boolean,
  exec: ProcessRunner,
): { outcome: StageOutcome; authorization?: RemovalAuthorization } {
  if (!fs.existsSync(worktreePath)) {
    return {
      outcome: { detail: 'proof not needed; worktree is already absent', ok: true },
      authorization: { proof: 'not-needed', worktreePresent: false },
    };
  }
  if (!isAuthenticatedLinkedWorktree(from, worktreePath)) {
    return {
      outcome: {
        detail: `${worktreePath} is not a registered linked worktree of ${from}; refusing to remove it`,
        ok: false,
      },
    };
  }
  const head = inspectWorktreeHead(worktreePath, exec);
  if (!head.ok) return { outcome: { detail: head.detail, ok: false } };
  if (head.branch !== undefined) {
    const branch = head.branch.slice('refs/heads/'.length);
    return {
      outcome: {
        detail: `worktree is on branch ${branch}, not detached; remove it with --branch ${branch}`,
        ok: false,
      },
    };
  }
  const dirty = exec('git', ['status', '--porcelain'], worktreePath);
  if (dirty.error) return { outcome: { detail: dirty.error.message, ok: false } };
  if (dirty.status !== 0) {
    const detail = (dirty.stderr || dirty.stdout).trim() || 'could not inspect worktree state';
    return { outcome: { detail, ok: false } };
  }
  if (dirty.stdout.length > 0 && !force) {
    return {
      outcome: {
        detail: 'worktree is dirty; commit or stash changes, or re-run with --force',
        ok: false,
      },
    };
  }
  if (force) {
    return {
      outcome: {
        detail: `proof forced by --force · warning: forced; detached HEAD ${head.oid} or its reflog may hold commits on no branch`,
        ok: true,
      },
      authorization: { proof: 'forced', worktreePresent: true, worktreeHeadOid: head.oid },
    };
  }
  // What goes with the worktree: its HEAD reflog and per-worktree refs. A
  // commit made here and then left by a checkout is held only by those.
  const own = worktreeOwnTips(worktreePath, exec);
  if (!own.ok) return { outcome: { detail: own.detail, ok: false } };
  const reach = countOffBranchCommits(from, head.oid, exec, own.tips);
  if (!reach.ok) return { outcome: { detail: reach.detail, ok: false } };
  if (reach.offBranch > 0) {
    const commits = `${reach.offBranch} commit${reach.offBranch === 1 ? '' : 's'}`;
    return {
      outcome: {
        detail: `detached HEAD ${head.oid}, its reflog and its per-worktree refs reach ${commits} on no local or remote-tracking branch; refusing to remove it · put a branch on what you want to keep, or re-run with --force`,
        ok: false,
      },
    };
  }
  return {
    outcome: {
      detail: `proof reachable (detached HEAD ${head.oid} and every commit its reflog and per-worktree refs hold are on a local or remote-tracking branch)`,
      ok: true,
    },
    authorization: { proof: 'reachable', worktreePresent: true, worktreeHeadOid: head.oid },
  };
}

function parseCheckedOutBranches(output: string): Set<string> | undefined {
  const normalized = output.replaceAll('\r\n', '\n').trimEnd();
  if (normalized.length === 0) return undefined;
  const branches = new Set<string>();
  for (const record of normalized.split('\n\n')) {
    const lines = record.split('\n');
    if (lines[0]?.startsWith('worktree ') !== true || lines[0].length === 'worktree '.length) {
      return undefined;
    }
    let foundBranch = false;
    for (const line of lines.slice(1)) {
      if (line === 'branch' || line.startsWith('branch ')) {
        if (foundBranch || !/^branch refs\/heads\/.+$/.test(line)) return undefined;
        branches.add(line.slice('branch '.length));
        foundBranch = true;
      }
    }
  }
  return branches;
}

export function deleteBranchAtomically(
  repoRoot: string,
  branch: string,
  expectedOid: string,
  exec: ProcessRunner = runProcess,
) {
  validateBranchName(branch);
  const branchRef = `refs/heads/${branch}`;
  const listed = exec('git', ['worktree', 'list', '--porcelain'], repoRoot);
  if (listed.error) {
    return { detail: `${listed.error.message}; refusing to delete branch`, ok: false };
  }
  if (listed.status !== 0) {
    const tail = (listed.stderr || listed.stdout).trim().slice(0, 400);
    return {
      detail: `${tail || 'could not inspect checked-out branches'}; refusing to delete branch`,
      ok: false,
    };
  }
  const checkedOutBranches = parseCheckedOutBranches(listed.stdout);
  if (checkedOutBranches === undefined) {
    return { detail: 'could not parse worktree list; refusing to delete branch', ok: false };
  }
  if (checkedOutBranches.has(branchRef)) {
    return { detail: 'branch is checked out in a worktree; refusing to delete it', ok: false };
  }

  const deleted = exec('git', ['update-ref', '-d', branchRef, expectedOid], repoRoot);
  if (deleted.error) {
    return { detail: `${deleted.error.message}; refusing to delete branch`, ok: false };
  }
  if (deleted.status !== 0) {
    const tail = (deleted.stderr || deleted.stdout).trim().slice(0, 400);
    return {
      detail: `${tail || 'branch changed during deletion'}; refusing to delete branch`,
      ok: false,
    };
  }
  // The checkout guard above and this deletion are separate Git processes: a
  // linked worktree can check the branch out between them, and update-ref has
  // no checkout guard of its own. Re-inspect after the deletion; if a checkout
  // appeared (or the state cannot be verified), restore the ref at the exact
  // OID and refuse, so no active checkout is ever left pointing at a deleted
  // branch.
  const recheck = exec('git', ['worktree', 'list', '--porcelain'], repoRoot);
  const rechecked =
    !recheck.error && recheck.status === 0 ? parseCheckedOutBranches(recheck.stdout) : undefined;
  if (rechecked === undefined || rechecked.has(branchRef)) {
    // Compare-and-create: expected old value = absent ref. If another actor
    // recreated the branch after our deletion, the restore must NOT overwrite
    // their ref - refuse and leave their branch untouched.
    const restore = exec('git', ['update-ref', branchRef, expectedOid, '0'.repeat(40)], repoRoot);
    if (restore.error || restore.status !== 0) {
      return {
        detail:
          'branch restore refused (recreated by another actor, or write failed); ref left untouched',
        ok: false,
      };
    }
    return {
      detail:
        rechecked === undefined
          ? 'could not verify post-deletion state; branch restored'
          : 'branch was checked out during deletion; ref restored',
      ok: false,
    };
  }

  return { detail: `deleted branch ${branch}`, ok: true };
}

export interface RemoveSharedContext {
  pluginOptions?: PluginOptions;
  recordedBases?: ReadonlyMap<string, { ref?: string; oid?: string }>;
  resolvedBases?: Map<string, BaseResolution>;
  proofCache?: ProofCache;
}

export interface RemoveOptions {
  /** Branch whose worktree to remove. Required unless `name` is given. */
  branch?: string;
  /** Name of a detached worktree (create's `detach`) to remove instead. No
   * branch is deleted and no merge target is resolved: it is removable when
   * clean and every commit its HEAD reaches is on a local or remote-tracking
   * branch; `force` bypasses both. Mutually exclusive with `branch` and
   * `mergedInto`. */
  name?: string;
  /** Source checkout the worktree belongs to. Default: the repo the command runs in. */
  from?: string;
  /** Remove a dirty worktree and delete an unmerged branch (git's own
   * --force semantics for both). */
  force?: boolean;
  /** The ref the branch must be contained in before removal. A
   * remote-tracking ref (`origin/main`) is fetched first; any other ref or
   * commit resolves locally. Default: the base recorded at create, else the
   * options file's `base.ref`, else the upstream remote's default branch. */
  mergedInto?: string;
  /** Never fetch: prove against the last-known remote-tracking ref. */
  offline?: boolean;
  /** Override the ~/.claude.json location (tests). */
  claudeJsonPath?: string;
  /** Worktree layout. Default: the repo's plugin options file, else
   * `sibling`. Must match the layout the worktree was created with. */
  layout?: Layout;
  /** Deletes recycled trees without blocking (tests). Default: a detached
   * Node process. */
  backgroundDelete?: BackgroundDelete;
  /** Run the read-only preflight only and report its verdict: `ok` says
   * whether the removal would go ahead. Nothing is removed, deleted or
   * swept. A remote-tracking merge target is still fetched first unless
   * `offline` is set, as a removal would. */
  dryRun?: boolean;
  /** Shared read-only caches supplied by `listWorktrees` across multiple worktrees. */
  sharedContext?: RemoveSharedContext;
}

export interface RemoveResult {
  worktreePath: string;
  /** Absent when a detached worktree was removed by `name`. */
  branch?: string;
  /** The detached worktree's name, when it was removed by `name`. */
  name?: string;
  layout: Layout;
  stages: Stage[];
  ok: boolean;
  /** The options file this remove reads when it needs a setting: the main
   * checkout's, from any worktree of the repository. */
  options: OptionsSource;
  removalProof?: RemovalProof;
  resolvedTargetOid?: string;
  /** The resolved proof target. Absent when no proof needed one. */
  mergeTarget?: MergeTarget;
  claudePrune?: PruneResult;
  /** Where the worktree's files went to be deleted in the background
   * (`<source>/.git/rush-worktree-recycler/<entry>`). The command returns
   * before that delete finishes. Absent when they were deleted in place. */
  recycled?: string;
}

/** The branch a removal is for, or the name of a detached worktree. Every
 * combination of the two is checked here, before anything is read. */
function whatToRemove(options: RemoveOptions): { branch: string } | { name: string } {
  let removing: { branch: string } | { name: string };
  if (options.name === undefined) {
    if (options.branch === undefined) throw new UsageError('a branch name is required');
    validateBranchName(options.branch);
    removing = { branch: options.branch };
  } else {
    if (options.branch !== undefined) {
      throw new UsageError('--name and --branch are mutually exclusive');
    }
    if (options.mergedInto !== undefined) {
      throw new UsageError(
        '--name and --merged-into are mutually exclusive: a detached worktree has no branch to prove merged',
      );
    }
    validateBranchName(options.name, 'worktree name');
    removing = { name: options.name };
  }
  if (options.force && options.mergedInto !== undefined) {
    throw new UsageError('--merged-into and --force are mutually exclusive');
  }
  return removing;
}

/**
 * The symmetric inverse of `create` (2026-07-23 hardening decision Q7):
 * create seeds, remove unseeds. Converge-flavored like create — an
 * already-absent worktree or branch is success, not an error, so re-running
 * after a partial failure finishes the job.
 *
 *  1. read-only removal preflight: git's lock (refused, even with --force),
 *     dirty check, branch resolution, then the merge target (fetched when
 *     remote-tracking) and the proof ladder: ancestry, tree equality, or a
 *     no-op merge (see proof.ts)
 *  2. worktree removal: `git worktree move` into the recycler under .git,
 *     then the registration is deleted through its authenticated gitdir
 *     backlink and a detached process deletes the files. A worktree git will
 *     not move (submodules, another volume, a lock taken after the preflight)
 *     or a registration that does not authenticate falls back to
 *     `git worktree remove`
 *  3. branch delete (authorized by the proof token; already-gone is ok)
 *  4. state prune: ~/.claude.json entry for the path + the recorded base in
 *     git config + empty parent dirs under .worktrees/<repo>/ for nested
 *     branch names. No repo-wide `git worktree prune`: only this worktree's
 *     registration is ever deleted
 * A detached worktree, removed by `name`, has its own preflight (see
 * detachedPreflight), no branch delete, and no recorded base to prune.
 */
export function removeWorktree(
  sourceRoot: string,
  options: RemoveOptions,
  exec: ProcessRunner = runProcess,
): RemoveResult {
  const removing = whatToRemove(options);
  const running = canonicalSource(options.from ?? sourceRoot);
  const from = mainRootOf(running);
  // Loaded only when needed, so an explicit --layout with --force never reads
  // the options file at all (as before).
  let pluginOptions: PluginOptions | undefined = options.sharedContext?.pluginOptions;
  const loaded = (): PluginOptions => (pluginOptions ??= loadPluginOptions(from));
  const layout = options.layout ?? loaded().layout;
  // A detached worktree's name takes the branch's place in the layout path.
  const leaf = 'branch' in removing ? removing.branch : removing.name;
  const worktreePath = worktreePathFor(from, leaf, layout);
  const stages: Stage[] = [];
  const stage = makeStageRunner(stages);

  const result: RemoveResult = {
    worktreePath,
    ...('branch' in removing ? { branch: removing.branch } : { name: removing.name }),
    layout,
    stages,
    ok: false,
    options: describeOptionsSource(running, from),
  };

  // An explicit target is always resolved before even the read-only worktree
  // and branch probes. A ref that does not exist is a usage error and can
  // never produce a partial cleanup.
  if (options.mergedInto !== undefined) {
    const resolution = resolveBase(
      from,
      parseBaseSpec(options.mergedInto),
      basePolicyFrom(loaded().base, options.offline),
      exec,
      { subject: 'merge target' },
    );
    if (!resolution.ok) {
      if (resolution.usage) throw new UsageError(resolution.detail);
      throw new Error(resolution.detail);
    }
    result.mergeTarget = { ...resolution.base, selectedBy: 'merged-into' };
    result.resolvedTargetOid = resolution.base.oid;
  }

  /** The default target, resolved only once a proof needs one: the base
   * recorded at create, else the options file's `base.ref`, else the
   * upstream remote's default branch, fetched first. */
  const resolveTarget = (branch: string): TargetCommit => {
    if (result.mergeTarget !== undefined) return { ok: true, oid: result.mergeTarget.oid };
    const preloadedBases = options.sharedContext?.recordedBases;
    const recorded =
      preloadedBases !== undefined
        ? preloadedBases.get(branch)?.ref
        : readRecordedBase(from, branch, exec);
    const configured = loaded().base.ref;
    const raw = recorded ?? configured;
    const selectedBy: MergeTarget['selectedBy'] =
      recorded !== undefined
        ? 'recorded-base'
        : configured !== undefined
          ? 'options-file'
          : 'default';
    const cacheKey = `${raw ?? '<auto>'}\0${String(Boolean(options.offline))}`;
    const baseCache = options.sharedContext?.resolvedBases;
    let resolution = baseCache?.get(cacheKey);
    if (!resolution) {
      const spec: BaseSpec = raw === undefined ? { kind: 'auto' } : parseBaseSpec(raw);
      resolution = resolveBase(from, spec, basePolicyFrom(loaded().base, options.offline), exec, {
        subject: 'merge target',
      });
      baseCache?.set(cacheKey, resolution);
    }
    if (!resolution.ok) {
      const origin =
        selectedBy === 'recorded-base'
          ? ` (recorded at create in branch.${branch}.${BASE_CONFIG_KEY})`
          : selectedBy === 'options-file'
            ? ' (base.ref in the options file)'
            : '';
      return {
        ok: false,
        detail: `merge target${origin}: ${resolution.detail} · pass --merged-into <ref>, or --force`,
      };
    }
    result.mergeTarget = { ...resolution.base, selectedBy };
    result.resolvedTargetOid = resolution.base.oid;
    return { ok: true, oid: resolution.base.oid };
  };
  const targetLabel = (): string =>
    result.mergeTarget === undefined
      ? `${result.resolvedTargetOid}`
      : `${result.mergeTarget.ref} @ ${result.mergeTarget.oid}${
          result.mergeTarget.warning === undefined
            ? ''
            : ` · warning: ${result.mergeTarget.warning}`
        }`;
  /** A detached worktree HEAD carries no branch to delete, but its commits
   * still need the same proof before the directory goes. */
  const proveDetached = (headOid: string, targetOid: string) => {
    const proof = proveContained(from, headOid, targetOid, exec, options.sharedContext?.proofCache);
    if (!proof.ok) return { detail: proof.detail, ok: false };
    if (!proof.proven) {
      return {
        detail: `detached HEAD ${headOid} has unproven commits against ${targetLabel()} (${proof.detail}); refusing to remove it`,
        ok: false,
      };
    }
    return undefined;
  };

  let authorization: RemovalAuthorization | undefined;
  const preflight = stage('removal-preflight', () => {
    // git's lock means "keep this worktree", and git refuses to move or
    // remove it. Refused first, before anything is inspected, so the reason
    // is the lock and not a later stage's failure. --force does not override
    // it either: only the person who locked it should undo that.
    const lock = lockOf(from, worktreePath);
    if (lock !== undefined) {
      return {
        detail: `worktree is locked${lock.reason === undefined ? '' : ` (${lock.reason})`}; run \`git worktree unlock ${worktreePath}\` first (--force does not override a lock)`,
        ok: false,
      };
    }
    if ('name' in removing) {
      const detached = detachedPreflight(from, worktreePath, options.force === true, exec);
      authorization = detached.authorization;
      return detached.outcome;
    }
    const worktreePresent = fs.existsSync(worktreePath);
    const branchRef = `refs/heads/${removing.branch}`;
    const branchProbe = exec('git', ['rev-parse', '--verify', '--quiet', branchRef], from);
    if (branchProbe.error) {
      return { detail: branchProbe.error.message, ok: false };
    }
    if (branchProbe.status !== 0 && branchProbe.status !== 1) {
      return {
        detail: (branchProbe.stderr || branchProbe.stdout).trim() || 'could not inspect branch',
        ok: false,
      };
    }
    const branchPresent = branchProbe.status === 0;

    let worktreeBranch: string | undefined;
    let worktreeHeadOid: string | undefined;

    if (worktreePresent) {
      const head = inspectWorktreeHead(worktreePath, exec);
      if (!head.ok) return { detail: head.detail, ok: false };
      worktreeBranch = head.branch;
      worktreeHeadOid = head.oid;
      if (worktreeBranch !== undefined && worktreeBranch !== branchRef) {
        return {
          detail: `worktree is on a different branch (${worktreeBranch}); refusing to remove it as ${branchRef}`,
          ok: false,
        };
      }

      const dirty = exec('git', ['status', '--porcelain'], worktreePath);
      if (dirty.error) return { detail: dirty.error.message, ok: false };
      if (dirty.status !== 0) {
        return {
          detail: (dirty.stderr || dirty.stdout).trim() || 'could not inspect worktree state',
          ok: false,
        };
      }
      if (dirty.stdout.length > 0 && !options.force) {
        return {
          detail: `worktree is dirty; commit or stash changes, or re-run with --force`,
          ok: false,
        };
      }
    }

    if (!worktreePresent && !branchPresent) {
      authorization = {
        proof: 'not-needed',
        worktreePresent,
        ...(result.resolvedTargetOid === undefined
          ? {}
          : { resolvedTargetOid: result.resolvedTargetOid }),
      };
      return {
        detail: `proof not needed; worktree and branch are already absent${
          result.resolvedTargetOid ? ` · target ${targetLabel()}` : ''
        }`,
        ok: true,
      };
    }

    if (options.force) {
      let branchOid: string | undefined;
      if (branchPresent) {
        const branch = resolveCommitOid(from, branchRef, exec, 'branch');
        if (!branch.ok) return { detail: branch.detail, ok: false };
        branchOid = branch.oid;
      }
      authorization = {
        proof: 'forced',
        worktreePresent,
        ...(branchOid === undefined ? {} : { branchOid }),
        ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
        ...(worktreeHeadOid === undefined ? {} : { worktreeHeadOid }),
      };
      return {
        detail:
          worktreeBranch === undefined && worktreeHeadOid !== undefined
            ? `proof forced by --force · warning: forced; detached HEAD ${worktreeHeadOid} carries no merge proof`
            : 'proof forced by --force',
        ok: true,
      };
    }

    // A clean worktree can outlive an already-removed branch. There is no
    // branch history left to prove or delete, so authorize only the path and
    // state convergence.
    if (!branchPresent) {
      if (worktreeBranch === undefined && worktreeHeadOid !== undefined) {
        const target = resolveTarget(removing.branch);
        if (!target.ok) return { detail: target.detail, ok: false };
        const refused = proveDetached(worktreeHeadOid, target.oid);
        if (refused !== undefined) return refused;
      }
      authorization = {
        proof: 'not-needed',
        worktreePresent,
        ...(result.resolvedTargetOid === undefined
          ? {}
          : { resolvedTargetOid: result.resolvedTargetOid }),
        ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
        ...(worktreeHeadOid === undefined ? {} : { worktreeHeadOid }),
      };
      return { detail: 'proof not needed; branch is already absent', ok: true };
    }

    const branch = resolveCommitOid(from, branchRef, exec, 'branch');
    if (!branch.ok) return { detail: branch.detail, ok: false };

    const target = resolveTarget(removing.branch);
    if (!target.ok) return { detail: target.detail, ok: false };

    if (worktreeBranch === undefined && worktreeHeadOid !== undefined) {
      const refused = proveDetached(worktreeHeadOid, target.oid);
      if (refused !== undefined) return refused;
    }

    const proof = proveContained(
      from,
      branch.oid,
      target.oid,
      exec,
      options.sharedContext?.proofCache,
    );
    if (!proof.ok) return { detail: proof.detail, ok: false };
    if (!proof.proven) {
      return {
        detail: `branch is unproven against ${targetLabel()}: ${proof.detail} · pass --merged-into <ref> for a target that contains it, or --force`,
        ok: false,
      };
    }

    authorization = {
      proof: proof.tier,
      branchOid: branch.oid,
      resolvedTargetOid: target.oid,
      ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
      ...(worktreeHeadOid === undefined ? {} : { worktreeHeadOid }),
      worktreePresent,
    };
    return { detail: `proof ${proof.tier} (${proof.detail}) · target ${targetLabel()}`, ok: true };
  });
  if (!preflight || authorization === undefined) return result;
  const authorized = authorization;
  result.removalProof = authorized.proof;
  if (options.dryRun) {
    result.ok = true;
    return result;
  }
  let recycledName: string | undefined;

  const removed = stage('git-worktree-remove', () => {
    if (!fs.existsSync(worktreePath)) {
      // A tree deleted by hand leaves its registration, which keeps the
      // branch checked out in git's eyes. Deregister this path's, and only
      // if it is stale by git's own rule, so the branch delete can converge.
      const branchRef = 'branch' in removing ? `refs/heads/${removing.branch}` : undefined;
      const blocking = deregisterBlocking(from, worktreePath, branchRef, exec);
      return {
        detail: `already absent${blocking.removed.map((root) => ` · deregistered ${root}`).join('')}`,
        ok: true,
      };
    }
    if (!authorized.worktreePresent) {
      return { detail: 'worktree appeared after preflight; refusing to remove it', ok: false };
    }
    const head = inspectWorktreeHead(worktreePath, exec);
    if (!head.ok) return { detail: head.detail, ok: false };
    if (head.branch !== authorized.worktreeBranch) {
      return { detail: 'worktree branch moved after preflight; refusing to remove it', ok: false };
    }
    if (head.oid !== authorized.worktreeHeadOid) {
      return { detail: 'worktree HEAD moved after preflight; refusing to remove it', ok: false };
    }

    // Clean again, now: `git worktree remove` checks at removal time, and
    // the proof may have taken a fetch. A dirty tree goes to that path, so
    // git refuses it with its own words.
    let fallbackReason = 'the worktree has changes';
    let removeAt = worktreePath;
    const clean =
      authorized.proof === 'forced' ||
      (() => {
        const status = exec('git', ['status', '--porcelain'], worktreePath);
        return !status.error && status.status === 0 && status.stdout.length === 0;
      })();
    if (clean) {
      const recycled = recycleWorktree(from, worktreePath, exec);
      if (recycled.ok) {
        result.recycled = recycled.entry;
        recycledName = recycled.name;
        return {
          detail: `moved ${worktreePath} to ${recycled.entry} and deregistered it; its files are deleted in the background`,
          ok: true,
        };
      }
      fallbackReason = recycled.detail;
      if (recycled.movedTo !== undefined) removeAt = recycled.movedTo;
    }

    const args = ['worktree', 'remove'];
    if (authorized.proof === 'forced') args.push('--force');
    args.push(removeAt);
    const r = exec('git', args, from);
    if (r.error) return { detail: String(r.error.message), ok: false };
    if (r.status !== 0) {
      const tail = (r.stderr || r.stdout).trim().slice(0, 400);
      return {
        detail: `${tail}${options.force ? '' : ' (re-run with --force to remove a dirty worktree)'}`,
        ok: false,
      };
    }
    return { detail: `removed ${worktreePath} in place (${fallbackReason})`, ok: true };
  });
  // The recycled tree, and any an earlier run left behind, are deleted
  // without blocking the command.
  if (removed) {
    const sweep = sweepRecycler(from);
    const recyclerRoot =
      sweep?.recyclerRoot ??
      (result.recycled === undefined ? undefined : path.dirname(result.recycled));
    const names = [...(recycledName === undefined ? [] : [recycledName]), ...(sweep?.names ?? [])];
    if (recyclerRoot !== undefined && names.length > 0) {
      (options.backgroundDelete ?? spawnBackgroundDelete)(recyclerRoot, names);
    }
  }
  if (!removed) return result;

  // A detached worktree has no branch to delete.
  if ('branch' in removing) {
    const { branch } = removing;
    const branchDeleted = stage('branch-delete', () => {
      const branchProbe = exec(
        'git',
        ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
        from,
      );
      if (branchProbe.error) return { detail: branchProbe.error.message, ok: false };
      if (branchProbe.status !== 0 && branchProbe.status !== 1) {
        return {
          detail: (branchProbe.stderr || branchProbe.stdout).trim() || 'could not inspect branch',
          ok: false,
        };
      }
      const exists = branchProbe.status === 0;
      if (!exists) return { detail: 'already absent', ok: true };
      if (authorized.proof === 'not-needed' || authorized.branchOid === undefined) {
        return { detail: 'branch appeared after preflight; refusing to delete it', ok: false };
      }
      const current = resolveCommitOid(from, `refs/heads/${branch}`, exec, 'branch');
      if (!current.ok) return { detail: current.detail, ok: false };
      if (current.oid !== authorized.branchOid) {
        return { detail: 'branch moved after preflight; refusing to delete it', ok: false };
      }

      return deleteBranchAtomically(from, branch, current.oid, exec);
    });
    if (!branchDeleted) return result;
  }

  stage('state-prune', () => {
    result.claudePrune = pruneClaudeProjectEntry(worktreePath, options.claudeJsonPath);
    // The branch is gone, so the base this plugin recorded for it goes too.
    // A detached worktree had neither.
    const forgotten =
      'branch' in removing ? forgetBase(from, removing.branch, exec) : { ok: true as const };
    // Nested branch names (feat/x) leave empty parent dirs behind — sweep
    // them up to (but not including) the layout's worktrees root. rmdirSync
    // only ever removes EMPTY directories, so this can't eat a sibling worktree.
    const stopAt = worktreesRootFor(from, layout);
    let dir = path.dirname(worktreePath);
    while (dir.startsWith(stopAt) && dir !== stopAt) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break; // not empty (or gone) — done sweeping
      }
      dir = path.dirname(dir);
    }
    return {
      detail: `~/.claude.json: ${result.claudePrune.action} (${result.claudePrune.detail})${
        forgotten.ok
          ? ''
          : ` · warning: recorded base not removed from git config (${forgotten.detail})`
      }`,
      ok: true,
    };
  });

  result.ok = stages.every((s) => s.ok);
  return result;
}

export function formatRemoveReport(result: RemoveResult): string {
  const what = result.branch ?? `detached worktree ${result.name}`;
  return formatStageReport(
    `removed ${what} (${result.worktreePath})`,
    result,
    optionsSourceLines(result.options),
  );
}
