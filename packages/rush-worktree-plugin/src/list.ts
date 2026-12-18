import path from 'node:path';
import { BASE_CONFIG_KEY, BASE_OID_CONFIG_KEY } from './base.js';
import { worktreePathFor, worktreesRootFor } from './gitWorktree.js';
import { describeOptionsSource, optionsSourceLines, type OptionsSource } from './optionsSource.js';
import { loadPluginOptions, type Layout } from './pluginOptions.js';
import { removeWorktree, type MergeTarget, type RemovalProof } from './remove.js';
import { canonicalSource, mainRootOf } from './rushRepo.js';
import { runProcess, type ProcessRunner } from './stages.js';
import { physicalPath } from './worktreeRegistration.js';

export interface ListOptions {
  /** Source checkout whose worktrees to list. Default: the repo the command
   * runs in. */
  from?: string;
  /** Worktree layout. Default: the repo's plugin options file, else
   * `sibling`. Only worktrees under this layout's root are listed. */
  layout?: Layout;
  /** Never fetch: prove against the last-known remote-tracking ref. */
  offline?: boolean;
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

function readConfig(from: string, key: string, exec: ProcessRunner): string | undefined {
  const r = exec('git', ['config', '--local', '--get', key], from);
  const value = r.status === 0 ? r.stdout.trim() : '';
  return value === '' ? undefined : value;
}

function isUnder(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** The verdict worktree-remove would reach for one listed worktree. */
function removalVerdict(
  from: string,
  registration: WorktreeRegistration,
  branch: string | undefined,
  options: ListOptions & { layout: Layout },
  exec: ProcessRunner,
): RemovalVerdict {
  if (branch === undefined) {
    // A detached worktree is removed by the name it was created with, which
    // is its path below the layout root. The --name preflight is not run here.
    const root = physicalPath(worktreesRootFor(from, options.layout));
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
  const expected = worktreePathFor(from, branch, options.layout);
  if (physicalPath(expected) !== physicalPath(registration.path)) {
    return {
      removable: false,
      detail: `not at the ${options.layout} path for ${branch} (${expected}), where worktree-remove looks`,
    };
  }
  try {
    const dry = removeWorktree(
      from,
      {
        branch,
        from,
        layout: options.layout,
        dryRun: true,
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

/**
 * The worktrees of a source checkout that live under its layout's root, each
 * with the base recorded at create and the verdict `worktree-remove` would
 * reach now, from the same read-only preflight it runs: git's lock, the dirty
 * check, then the merge proof against the recorded base. Nothing is removed. The template and
 * the recycler live under `.git`, outside the root, and are never listed;
 * neither is the source checkout itself, or a worktree a user added elsewhere.
 *
 * Each worktree costs a `git status` and a merge proof. A remote-tracking
 * target is fetched as worktree-remove would fetch it, once per
 * `base.fetchMaxAgeSeconds`, so a list of worktrees on one base fetches once;
 * `offline` never fetches.
 */
export function listWorktrees(
  sourceRoot: string,
  options: ListOptions = {},
  exec: ProcessRunner = runProcess,
): ListResult {
  const running = canonicalSource(options.from ?? sourceRoot);
  const from = mainRootOf(running);
  const layout = options.layout ?? loadPluginOptions(from).layout;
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
  for (const registration of parseWorktreeList(listed.stdout)) {
    if (registration.bare || !isUnder(physicalPath(registration.path), physicalRoot)) continue;
    const branch = registration.branch?.startsWith('refs/heads/')
      ? registration.branch.slice('refs/heads/'.length)
      : undefined;
    const ref =
      branch === undefined
        ? undefined
        : readConfig(from, `branch.${branch}.${BASE_CONFIG_KEY}`, exec);
    const oid =
      branch === undefined
        ? undefined
        : readConfig(from, `branch.${branch}.${BASE_OID_CONFIG_KEY}`, exec);
    result.worktrees.push({
      path: registration.path,
      ...(branch === undefined ? {} : { branch }),
      ...(registration.head === undefined ? {} : { head: registration.head }),
      base: { ...(ref === undefined ? {} : { ref }), ...(oid === undefined ? {} : { oid }) },
      ...(registration.locked === undefined ? {} : { locked: registration.locked }),
      ...(registration.prunable === undefined ? {} : { prunable: registration.prunable }),
      removal: removalVerdict(from, registration, branch, { ...options, layout }, exec),
    });
  }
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
