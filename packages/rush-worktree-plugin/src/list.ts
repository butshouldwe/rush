import fs from 'node:fs';
import path from 'node:path';
import {
  BASE_CONFIG_KEY,
  BASE_OID_CONFIG_KEY,
  basePolicyFrom,
  parseBaseSpec,
  resolveBase,
  type BaseResolution,
  type BaseSpec,
} from './base.js';
import { worktreePathFor, worktreesRootFor } from './gitWorktree.js';
import { describeOptionsSource, optionsSourceLines, type OptionsSource } from './optionsSource.js';
import { loadPluginOptions, type Layout, type PluginOptions } from './pluginOptions.js';
import { createAsyncProofCache, createProofCache, proveContainedAsync } from './proof.js';
import {
  removeWorktree,
  type MergeTarget,
  type RemovalProof,
  type RemoveSharedContext,
} from './remove.js';
import { canonicalSource, mainRootOf } from './rushRepo.js';
import {
  runProcess,
  runProcessAsync,
  type AsyncProcessRunner,
  type ProcessRunner,
} from './stages.js';
import { lockOf, physicalPath } from './worktreeRegistration.js';

export const DEFAULT_LIST_CONCURRENCY = 8;

export interface ListOptions {
  /** Source checkout whose worktrees to list. Default: the repo the command
   * runs in. */
  from?: string;
  /** Worktree layout. Default: the repo's plugin options file, else
   * `sibling`. Only worktrees under this layout's root are listed. */
  layout?: Layout;
  /** Never fetch: prove against the last-known remote-tracking ref. */
  offline?: boolean;
  /** Maximum concurrent worktree inspections in {@link listWorktreesAsync}.
   * Default: {@link DEFAULT_LIST_CONCURRENCY}. */
  concurrency?: number;
}

/** What `worktree-remove --branch <branch>`, with no other flag, would do now. */
export interface RemovalVerdict {
  /** It would remove the worktree and delete the branch. */
  removable: boolean;
  /** How the removal is authorized: the proof tier, or `not-needed` when the
   * branch is already gone. Absent when it would refuse. */
  proof?: RemovalProof;
  /** The ref the branch was proven against, and what chose it. */
  target?: MergeTarget;
  /** The preflight's own words: the proof, or why the removal would refuse. */
  detail: string;
}

export interface ListedWorktree {
  path: string;
  /** Absent for a detached HEAD. */
  branch?: string;
  /** The commit checked out, as git records it. */
  head?: string;
  /** The base recorded at create (`branch.<branch>.worktreeBase` and
   * `worktreeBaseOid`); a field is absent when it was not recorded. */
  base: { ref?: string; oid?: string };
  /** Present when the worktree is locked, with git's reason if one was given. */
  locked?: { reason?: string };
  /** Present when git would prune the registration (its directory is gone),
   * with git's reason. */
  prunable?: string;
  removal: RemovalVerdict;
}

export interface ListResult {
  /** The source checkout. */
  source: string;
  layout: Layout;
  /** The directory every listed worktree lives under. */
  root: string;
  /** The options file this list read: the main checkout's, from any
   * worktree of the repository, as create and remove read it. */
  options: OptionsSource;
  worktrees: ListedWorktree[];
  /** False only when git could not list the worktrees; `detail` says why. */
  ok: boolean;
  detail?: string;
}

/** One record of `git worktree list --porcelain`. */
export interface WorktreeRegistration {
  path: string;
  head?: string;
  /** The full ref (`refs/heads/<name>`); absent when detached. */
  branch?: string;
  detached: boolean;
  bare: boolean;
  locked?: { reason?: string };
  prunable?: string;
}

/** Parse `git worktree list --porcelain`: records separated by a blank line,
 * one attribute per line. Unknown attributes are ignored, as git asks of
 * porcelain readers. */
export function parseWorktreeList(porcelain: string): WorktreeRegistration[] {
  const registrations: WorktreeRegistration[] = [];
  for (const record of porcelain.replaceAll('\r\n', '\n').split('\n\n')) {
    const lines = record.split('\n').filter((line) => line !== '');
    const worktree = lines.find((line) => line.startsWith('worktree '));
    if (worktree === undefined) continue;
    const registration: WorktreeRegistration = {
      path: worktree.slice('worktree '.length),
      detached: false,
      bare: false,
    };
    for (const line of lines) {
      const space = line.indexOf(' ');
      const label = space === -1 ? line : line.slice(0, space);
      const value = space === -1 ? '' : line.slice(space + 1);
      if (label === 'HEAD') registration.head = value;
      else if (label === 'branch') registration.branch = value;
      else if (label === 'detached') registration.detached = true;
      else if (label === 'bare') registration.bare = true;
      else if (label === 'locked') registration.locked = value === '' ? {} : { reason: value };
      else if (label === 'prunable') registration.prunable = value;
    }
    registrations.push(registration);
  }
  return registrations;
}

const RECORDED_BASE_REGEXP = '^branch\\..*\\.worktreebase(oid)?$';
const LOWER_BASE_SUFFIX = `.${BASE_CONFIG_KEY.toLowerCase()}`;
const LOWER_BASE_OID_SUFFIX = `.${BASE_OID_CONFIG_KEY.toLowerCase()}`;

export function parseRecordedBasesConfig(
  nullDelimitedStdout: string,
): Map<string, { ref?: string; oid?: string }> {
  const map = new Map<string, { ref?: string; oid?: string }>();
  for (const record of nullDelimitedStdout.split('\0')) {
    if (record === '') continue;
    const newline = record.indexOf('\n');
    if (newline <= 'branch.'.length) continue;
    const key = record.slice(0, newline);
    const value = record.slice(newline + 1).trim();
    if (value === '' || !key.startsWith('branch.')) continue;
    const lowerKey = key.toLowerCase();
    if (lowerKey.endsWith(LOWER_BASE_OID_SUFFIX)) {
      const branch = key.slice('branch.'.length, key.length - LOWER_BASE_OID_SUFFIX.length);
      const entry = map.get(branch) ?? {};
      entry.oid = value;
      map.set(branch, entry);
    } else if (lowerKey.endsWith(LOWER_BASE_SUFFIX)) {
      const branch = key.slice('branch.'.length, key.length - LOWER_BASE_SUFFIX.length);
      const entry = map.get(branch) ?? {};
      entry.ref = value;
      map.set(branch, entry);
    }
  }
  return map;
}

function readAllRecordedBases(
  from: string,
  exec: ProcessRunner,
): Map<string, { ref?: string; oid?: string }> {
  const r = exec(
    'git',
    ['config', '--local', '--null', '--get-regexp', RECORDED_BASE_REGEXP],
    from,
  );
  if (r.error !== undefined || r.status !== 0) return new Map();
  return parseRecordedBasesConfig(r.stdout);
}

async function readAllRecordedBasesAsync(
  from: string,
  execAsync: AsyncProcessRunner,
): Promise<Map<string, { ref?: string; oid?: string }>> {
  const r = await execAsync(
    'git',
    ['config', '--local', '--null', '--get-regexp', RECORDED_BASE_REGEXP],
    from,
  );
  if (r.error !== undefined || r.status !== 0) return new Map();
  return parseRecordedBasesConfig(r.stdout);
}

function isUnder(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function detachedOrMisplacedVerdict(
  from: string,
  registration: WorktreeRegistration,
  branch: string | undefined,
  layout: Layout,
): RemovalVerdict | undefined {
  if (branch === undefined) {
    const root = physicalPath(worktreesRootFor(from, layout));
    const relative = path.relative(root, physicalPath(registration.path));
    const named =
      relative !== '' &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative);
    return {
      removable: false,
      detail: named
        ? `detached HEAD: worktree-remove --name ${relative.split(path.sep).join('/')} removes it once it is clean and its commits are on a branch (not checked here)`
        : `detached HEAD outside ${root}: worktree-remove does not reach it; use git worktree remove`,
    };
  }
  const expected = worktreePathFor(from, branch, layout);
  if (physicalPath(expected) !== physicalPath(registration.path)) {
    return {
      removable: false,
      detail: `not at the ${layout} path for ${branch} (${expected}), where worktree-remove looks`,
    };
  }
  return undefined;
}

/** The verdict worktree-remove would reach for one listed worktree. */
function removalVerdict(
  from: string,
  registration: WorktreeRegistration,
  branch: string | undefined,
  options: ListOptions & { layout: Layout },
  exec: ProcessRunner,
  sharedContext: RemoveSharedContext,
): RemovalVerdict {
  const early = detachedOrMisplacedVerdict(from, registration, branch, options.layout);
  if (early !== undefined || branch === undefined) return early!;
  try {
    const dry = removeWorktree(
      from,
      {
        branch,
        from,
        layout: options.layout,
        dryRun: true,
        sharedContext,
        ...(options.offline === undefined ? {} : { offline: options.offline }),
      },
      exec,
    );
    const preflight = dry.stages.find((stage) => stage.name === 'removal-preflight');
    return {
      removable: dry.ok,
      ...(dry.ok && dry.removalProof !== undefined ? { proof: dry.removalProof } : {}),
      ...(dry.mergeTarget === undefined ? {} : { target: dry.mergeTarget }),
      detail: preflight?.detail ?? 'the removal preflight did not run',
    };
  } catch (err) {
    return { removable: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

async function resolveCommitOidAsync(
  cwd: string,
  ref: string,
  execAsync: AsyncProcessRunner,
  subject: string,
): Promise<{ ok: true; oid: string } | { ok: false; detail: string }> {
  const result = await execAsync(
    'git',
    ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
    cwd,
  );
  if (result.error) return { ok: false, detail: result.error.message };
  const oid = result.stdout.trim();
  if (result.status !== 0 || /ambiguous/i.test(result.stderr) || !FULL_OID.test(oid)) {
    return {
      ok: false,
      detail: (result.stderr || result.stdout).trim() || `could not resolve ${subject} "${ref}"`,
    };
  }
  return { ok: true, oid };
}

function formatTargetLabel(target: MergeTarget): string {
  return `${target.ref} @ ${target.oid}${
    target.warning === undefined ? '' : ` · warning: ${target.warning}`
  }`;
}

async function removalVerdictAsync(
  from: string,
  registration: WorktreeRegistration,
  branch: string | undefined,
  options: ListOptions & { layout: Layout },
  pluginOptions: PluginOptions,
  recordedBases: ReadonlyMap<string, { ref?: string; oid?: string }>,
  resolveTargetCached: (branchName: string) =>
    | {
        ok: true;
        target: MergeTarget;
      }
    | {
        ok: false;
        detail: string;
        target?: MergeTarget;
      },
  proofCache: ReturnType<typeof createAsyncProofCache>,
  execAsync: AsyncProcessRunner,
): Promise<RemovalVerdict> {
  const early = detachedOrMisplacedVerdict(from, registration, branch, options.layout);
  if (early !== undefined || branch === undefined) return early!;

  const worktreePath = worktreePathFor(from, branch, options.layout);
  const lock = lockOf(from, worktreePath);
  if (lock !== undefined) {
    return {
      removable: false,
      detail: `worktree is locked${lock.reason === undefined ? '' : ` (${lock.reason})`}; run \`git worktree unlock ${worktreePath}\` first (--force does not override a lock)`,
    };
  }

  const worktreePresent = fs.existsSync(worktreePath);
  const branchRef = `refs/heads/${branch}`;
  const branchProbe = await execAsync('git', ['rev-parse', '--verify', '--quiet', branchRef], from);
  if (branchProbe.error) return { removable: false, detail: branchProbe.error.message };
  if (branchProbe.status !== 0 && branchProbe.status !== 1) {
    return {
      removable: false,
      detail: (branchProbe.stderr || branchProbe.stdout).trim() || 'could not inspect branch',
    };
  }
  const branchPresent = branchProbe.status === 0;

  let worktreeBranch: string | undefined;
  let worktreeHeadOid: string | undefined;
  if (worktreePresent) {
    const symbolic = await execAsync('git', ['symbolic-ref', '-q', 'HEAD'], worktreePath);
    if (symbolic.error) return { removable: false, detail: symbolic.error.message };
    const sym = symbolic.stdout.trim();
    if (
      !(
        (symbolic.status === 0 && /^refs\/heads\/[^\r\n]+$/.test(sym)) ||
        (symbolic.status === 1 && sym.length === 0)
      )
    ) {
      return {
        removable: false,
        detail: (symbolic.stderr || symbolic.stdout).trim() || 'could not inspect worktree HEAD',
      };
    }
    const head = await resolveCommitOidAsync(worktreePath, 'HEAD', execAsync, 'worktree HEAD');
    if (!head.ok) return { removable: false, detail: head.detail };
    worktreeBranch = sym.length === 0 ? undefined : sym;
    worktreeHeadOid = head.oid;
    if (worktreeBranch !== undefined && worktreeBranch !== branchRef) {
      return {
        removable: false,
        detail: `worktree is on a different branch (${worktreeBranch}); refusing to remove it as ${branchRef}`,
      };
    }
    const dirty = await execAsync('git', ['status', '--porcelain'], worktreePath);
    if (dirty.error) return { removable: false, detail: dirty.error.message };
    if (dirty.status !== 0) {
      return {
        removable: false,
        detail: (dirty.stderr || dirty.stdout).trim() || 'could not inspect worktree state',
      };
    }
    if (dirty.stdout.length > 0) {
      return {
        removable: false,
        detail: 'worktree is dirty; commit or stash changes, or re-run with --force',
      };
    }
  }

  if (!worktreePresent && !branchPresent) {
    return {
      removable: true,
      proof: 'not-needed',
      detail: 'proof not needed; worktree and branch are already absent',
    };
  }

  if (!branchPresent) {
    if (worktreeBranch === undefined && worktreeHeadOid !== undefined) {
      const resolved = resolveTargetCached(branch);
      if (!resolved.ok) return { removable: false, detail: resolved.detail };
      const proof = await proveContainedAsync(
        from,
        worktreeHeadOid,
        resolved.target.oid,
        execAsync,
        proofCache,
      );
      if (!proof.ok) {
        return { removable: false, target: resolved.target, detail: proof.detail };
      }
      if (!proof.proven) {
        return {
          removable: false,
          target: resolved.target,
          detail: `detached HEAD ${worktreeHeadOid} has unproven commits against ${formatTargetLabel(resolved.target)} (${proof.detail}); refusing to remove it`,
        };
      }
      return {
        removable: true,
        proof: 'not-needed',
        target: resolved.target,
        detail: 'proof not needed; branch is already absent',
      };
    }
    return {
      removable: true,
      proof: 'not-needed',
      detail: 'proof not needed; branch is already absent',
    };
  }

  const branchCommit =
    branchProbe.stdout.trim() !== '' && FULL_OID.test(branchProbe.stdout.trim())
      ? { ok: true as const, oid: branchProbe.stdout.trim() }
      : await resolveCommitOidAsync(from, branchRef, execAsync, 'branch');
  if (!branchCommit.ok) return { removable: false, detail: branchCommit.detail };

  void pluginOptions;
  void recordedBases;
  const resolved = resolveTargetCached(branch);
  if (!resolved.ok) {
    return {
      removable: false,
      ...(resolved.target === undefined ? {} : { target: resolved.target }),
      detail: resolved.detail,
    };
  }

  if (worktreeBranch === undefined && worktreeHeadOid !== undefined) {
    const detachedProof = await proveContainedAsync(
      from,
      worktreeHeadOid,
      resolved.target.oid,
      execAsync,
      proofCache,
    );
    if (!detachedProof.ok) {
      return { removable: false, target: resolved.target, detail: detachedProof.detail };
    }
    if (!detachedProof.proven) {
      return {
        removable: false,
        target: resolved.target,
        detail: `detached HEAD ${worktreeHeadOid} has unproven commits against ${formatTargetLabel(resolved.target)} (${detachedProof.detail}); refusing to remove it`,
      };
    }
  }

  const proof = await proveContainedAsync(
    from,
    branchCommit.oid,
    resolved.target.oid,
    execAsync,
    proofCache,
  );
  if (!proof.ok) return { removable: false, target: resolved.target, detail: proof.detail };
  if (!proof.proven) {
    return {
      removable: false,
      target: resolved.target,
      detail: `branch is unproven against ${formatTargetLabel(resolved.target)}: ${proof.detail} · pass --merged-into <ref> for a target that contains it, or --force`,
    };
  }
  return {
    removable: true,
    proof: proof.tier,
    target: resolved.target,
    detail: `proof ${proof.tier} (${proof.detail}) · target ${formatTargetLabel(resolved.target)}`,
  };
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      // eslint-disable-next-line no-await-in-loop -- bounded worker pool processes items sequentially per slot.
      results[index] = await work(items[index]!, index);
    }
  };
  const slots = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: slots }, worker));
  return results;
}

/**
 * The worktrees of a source checkout that live under its layout's root, each
 * with the base recorded at create and the verdict `worktree-remove` would
 * reach now, from the same read-only preflight it runs: git's lock, the dirty
 * check, then the merge proof against the recorded base. Nothing is removed. The template and
 * the recycler live under `.git`, outside the root, and are never listed;
 * neither is the source checkout itself, or a worktree a user added elsewhere.
 *
 * Recorded bases are read in one `git config --get-regexp` call, target
 * resolution is memoized per base ref, and `treeInHistory`'s 1,000-commit
 * `git log` walk is memoized once per target OID across all worktrees, so
 * listing N worktrees scales as O(1000 + N) instead of O(N * 1000).
 */
export function listWorktrees(
  sourceRoot: string,
  options: ListOptions = {},
  exec: ProcessRunner = runProcess,
): ListResult {
  const running = canonicalSource(options.from ?? sourceRoot);
  const from = mainRootOf(running);
  let pluginOptions: PluginOptions | undefined;
  const ensureOptions = (): PluginOptions => (pluginOptions ??= loadPluginOptions(from));
  const layout = options.layout ?? ensureOptions().layout;
  const root = worktreesRootFor(from, layout);
  const result: ListResult = {
    source: from,
    layout,
    root,
    options: describeOptionsSource(running, from),
    worktrees: [],
    ok: false,
  };

  const listed = exec('git', ['worktree', 'list', '--porcelain'], from);
  if (listed.error !== undefined || listed.status !== 0) {
    result.detail =
      listed.error?.message ??
      ((listed.stderr || listed.stdout).trim() ||
        `git worktree list exited ${String(listed.status)}`);
    return result;
  }

  const physicalRoot = physicalPath(root);
  const matching = parseWorktreeList(listed.stdout).filter(
    (registration) => !registration.bare && isUnder(physicalPath(registration.path), physicalRoot),
  );
  if (matching.length === 0) {
    result.ok = true;
    return result;
  }

  const recordedBases = readAllRecordedBases(from, exec);
  const sharedContext: RemoveSharedContext = {
    ...(pluginOptions === undefined ? {} : { pluginOptions }),
    recordedBases,
    resolvedBases: new Map<string, BaseResolution>(),
    proofCache: createProofCache(),
  };

  for (const registration of matching) {
    const branch = registration.branch?.startsWith('refs/heads/')
      ? registration.branch.slice('refs/heads/'.length)
      : undefined;
    const recorded = branch === undefined ? undefined : recordedBases.get(branch);
    const ref = recorded?.ref;
    const oid = recorded?.oid;
    result.worktrees.push({
      path: registration.path,
      ...(branch === undefined ? {} : { branch }),
      ...(registration.head === undefined ? {} : { head: registration.head }),
      base: { ...(ref === undefined ? {} : { ref }), ...(oid === undefined ? {} : { oid }) },
      ...(registration.locked === undefined ? {} : { locked: registration.locked }),
      ...(registration.prunable === undefined ? {} : { prunable: registration.prunable }),
      removal: removalVerdict(
        from,
        registration,
        branch,
        { ...options, layout },
        exec,
        sharedContext,
      ),
    });
  }
  result.ok = true;
  return result;
}

/**
 * Asynchronous counterpart to {@link listWorktrees} used by the CLI: shares one
 * `git config --get-regexp` read, one target resolution per base ref, and one
 * coalesced `git log` history walk per target OID while bounding concurrent
 * per-worktree `git status` and `merge-tree` checks to `options.concurrency`
 * (default {@link DEFAULT_LIST_CONCURRENCY}).
 */
export async function listWorktreesAsync(
  sourceRoot: string,
  options: ListOptions = {},
  execAsync: AsyncProcessRunner = runProcessAsync,
  syncExec: ProcessRunner = runProcess,
): Promise<ListResult> {
  const running = canonicalSource(options.from ?? sourceRoot);
  const from = mainRootOf(running);
  const pluginOptions = loadPluginOptions(from);
  const layout = options.layout ?? pluginOptions.layout;
  const root = worktreesRootFor(from, layout);
  const result: ListResult = {
    source: from,
    layout,
    root,
    options: describeOptionsSource(running, from),
    worktrees: [],
    ok: false,
  };

  const listed = await execAsync('git', ['worktree', 'list', '--porcelain'], from);
  if (listed.error !== undefined || listed.status !== 0) {
    result.detail =
      listed.error?.message ??
      ((listed.stderr || listed.stdout).trim() ||
        `git worktree list exited ${String(listed.status)}`);
    return result;
  }

  const physicalRoot = physicalPath(root);
  const matching = parseWorktreeList(listed.stdout).filter(
    (registration) => !registration.bare && isUnder(physicalPath(registration.path), physicalRoot),
  );
  if (matching.length === 0) {
    result.ok = true;
    return result;
  }

  const recordedBases = await readAllRecordedBasesAsync(from, execAsync);
  const resolvedBases = new Map<string, BaseResolution>();
  const resolveTargetCached = (
    branchName: string,
  ): { ok: true; target: MergeTarget } | { ok: false; detail: string; target?: MergeTarget } => {
    const recorded = recordedBases.get(branchName)?.ref;
    const configured = pluginOptions.base.ref;
    const raw = recorded ?? configured;
    const selectedBy: MergeTarget['selectedBy'] =
      recorded !== undefined
        ? 'recorded-base'
        : configured !== undefined
          ? 'options-file'
          : 'default';
    const key = `${raw ?? '<auto>'}\0${String(Boolean(options.offline))}`;
    let resolution = resolvedBases.get(key);
    if (!resolution) {
      const spec: BaseSpec = raw === undefined ? { kind: 'auto' } : parseBaseSpec(raw);
      resolution = resolveBase(
        from,
        spec,
        basePolicyFrom(pluginOptions.base, options.offline),
        syncExec,
        { subject: 'merge target' },
      );
      resolvedBases.set(key, resolution);
    }
    if (!resolution.ok) {
      const origin =
        selectedBy === 'recorded-base'
          ? ` (recorded at create in branch.${branchName}.${BASE_CONFIG_KEY})`
          : selectedBy === 'options-file'
            ? ' (base.ref in the options file)'
            : '';
      return {
        ok: false,
        detail: `merge target${origin}: ${resolution.detail} · pass --merged-into <ref>, or --force`,
      };
    }
    return { ok: true, target: { ...resolution.base, selectedBy } };
  };

  const proofCache = createAsyncProofCache();
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_LIST_CONCURRENCY);
  result.worktrees = await mapBounded(matching, concurrency, async (registration) => {
    const branch = registration.branch?.startsWith('refs/heads/')
      ? registration.branch.slice('refs/heads/'.length)
      : undefined;
    const recorded = branch === undefined ? undefined : recordedBases.get(branch);
    const ref = recorded?.ref;
    const oid = recorded?.oid;
    const removal = await removalVerdictAsync(
      from,
      registration,
      branch,
      { ...options, layout },
      pluginOptions,
      recordedBases,
      resolveTargetCached,
      proofCache,
      execAsync,
    );
    return {
      path: registration.path,
      ...(branch === undefined ? {} : { branch }),
      ...(registration.head === undefined ? {} : { head: registration.head }),
      base: { ...(ref === undefined ? {} : { ref }), ...(oid === undefined ? {} : { oid }) },
      ...(registration.locked === undefined ? {} : { locked: registration.locked }),
      ...(registration.prunable === undefined ? {} : { prunable: registration.prunable }),
      removal,
    };
  });
  result.ok = true;
  return result;
}

/** Width of the `base` / `removable` / `kept` labels, so their values start in one column. */
const LABEL_WIDTH = 'removable '.length;

/** The list as text: one block per worktree, the verdict first. */
export function formatListReport(result: ListResult): string {
  const options = optionsSourceLines(result.options).map((line) => `  ${line}`);
  if (!result.ok) {
    return `${[`✗ cannot list the worktrees of ${result.source}: ${result.detail}`, ...options].join('\n')}\n`;
  }
  const count = result.worktrees.length;
  const lines = [
    `${count} worktree${count === 1 ? '' : 's'} under ${result.root} (layout ${result.layout})`,
    ...options,
  ];
  for (const worktree of result.worktrees) {
    const name = worktree.branch ?? `(detached at ${worktree.head?.slice(0, 12) ?? 'unknown'})`;
    const flags = [
      ...(worktree.locked === undefined
        ? []
        : [`locked${worktree.locked.reason === undefined ? '' : `: ${worktree.locked.reason}`}`]),
      ...(worktree.prunable === undefined ? [] : [`directory gone: ${worktree.prunable}`]),
    ];
    const base =
      worktree.base.ref === undefined && worktree.base.oid === undefined
        ? 'not recorded'
        : `${worktree.base.ref ?? '(commit only)'}${worktree.base.oid === undefined ? '' : ` @ ${worktree.base.oid}`}`;
    lines.push(
      `${worktree.removal.removable ? '✓' : '·'} ${name}  ${worktree.path}${flags.length > 0 ? `  (${flags.join('; ')})` : ''}`,
      `    ${'base'.padEnd(LABEL_WIDTH)}${base}`,
      `    ${(worktree.removal.removable ? 'removable' : 'kept').padEnd(LABEL_WIDTH)}${worktree.removal.detail}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
