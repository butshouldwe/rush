import fs from 'node:fs';
import path from 'node:path';
import {
  copySettingsLocal,
  seedClaudeProjectEntry,
  type CopyResult,
  type SeedResult,
} from './claudeState.js';
import {
  basePolicyFrom,
  hasRecordedBase,
  parseBaseSpec,
  recordBase,
  resolveBase,
  type BaseResolution,
  type BaseSpec,
  type ResolvedBase,
} from './base.js';
import {
  GIT_RETRY_ATTEMPTS,
  GIT_RETRY_DELAY_MS,
  gitErrorLine,
  isLockContention,
  resolveCommitOid,
  sleepMs,
  validateBranchName,
  worktreePathFor,
} from './gitWorktree.js';
import {
  findTemplateReferences,
  INSTALL_FLAG,
  restoreHiddenHoist,
  tempFolderOf,
} from './hydrate.js';
import {
  linkSharedState,
  runRushInstall,
  type InstallReport,
  type SharedFolder,
} from './install.js';
import { runPostCreate, type PostCreateReport } from './postCreate.js';
import { runPreCreate, type PreCreateReport, type PreCreateSubject } from './preCreate.js';
import {
  loadPluginOptions,
  PLUGIN_OPTIONS_FILE,
  type ClaudeBootstrapOptions,
  type Layout,
  type PluginOptions,
} from './pluginOptions.js';
import {
  deregisterBlocking,
  spawnBackgroundDelete,
  sweepRecycler,
  type BackgroundDelete,
} from './recycler.js';
import { describeOptionsSource, optionsSourceLines, type OptionsSource } from './optionsSource.js';
import { canonicalSource, mainRootOf } from './rushRepo.js';
import type { InvokingRush, RushEngineKind } from './rushEngine.js';
import {
  hydrateFromTemplate,
  readTemplate,
  refreshBlocker,
  removeInstallState,
  spawnBackgroundRefresh,
  templatePathsOf,
  type Hydration,
  type SpawnRefresh,
} from './template.js';
import {
  clearHalfWritten,
  commondirReadFailure,
  isAuthenticatedLinkedWorktree,
  listRegistrations,
  physicalPath,
} from './worktreeRegistration.js';
import {
  formatStageReport,
  makeStageRunner,
  runProcess,
  UsageError,
  type ProcessRunner,
  type Stage,
  type StageOutcome,
} from './stages.js';

export type { ProcessRunner, Stage } from './stages.js';
export { canonicalSource } from './rushRepo.js';

export interface CreateOptions {
  /** Branch for the worktree. Required unless `detach` is given. */
  branch?: string;
  /** Commit-ish to check out with a detached HEAD instead of a branch,
   * resolved locally and never fetched. No branch is created and no base is
   * recorded; the install and every other stage run as for a branch. Needs
   * `name`; mutually exclusive with `branch`, `startPoint` and `base`. */
  detach?: string;
  /** Name of a detached worktree: it takes a branch name's place in the
   * layout path, under the same rules. Only with `detach`. */
  name?: string;
  /** Source checkout to inherit from. Default: the repo the command runs in. */
  from?: string;
  /** Local commit-ish used only when creating a missing branch, as given and
   * never fetched. Existing branches/worktrees are never moved, reset, or
   * rebased. Mutually exclusive with `base`. */
  startPoint?: string;
  /** Ref a missing branch starts from. `HEAD` is the source checkout's HEAD;
   * a remote-tracking ref (`origin/main`) or bare remote name (`origin`) is
   * fetched first; any other ref is resolved locally. Default: `base.ref` in
   * the options file, else the upstream remote's default branch, fetched
   * first. Creation-only, like `startPoint`. */
  base?: string;
  /** Never fetch: use remote-tracking refs as they are. */
  offline?: boolean;
  install?: boolean;
  warmClaude?: boolean;
  /** Link the worktree's pnpm store + build cache to the main checkout's, or
   * to the `share` targets of the options file (B0-verified: turns a cold
   * 9.5s build into a 0.7s all-from-cache build on this box). */
  shareStore?: boolean;
  /** Rush project names for a filtered install (`rush install --to <name>`,
   * repeatable). The checkout stays FULL — only dependency materialization
   * narrows. B0-measured: ~2s filtered vs 13–25s full on a 188-project repo. */
  to?: string[];
  /** Override the ~/.claude.json location (tests). */
  claudeJsonPath?: string;
  /** Worktree layout. Default: the repo's plugin options file, else
   * `sibling`. */
  layout?: Layout;
  /** What the claude-bootstrap stage may copy. Default: the repo's plugin
   * options file, else nothing. */
  claude?: ClaudeBootstrapOptions;
  /** The Rush launcher running this command, when Rush runs it. The install
   * reuses it when the worktree asks for the same Rush version, instead of
   * installing an engine into the worktree with npm (see rushEngine.ts). */
  invokingRush?: InvokingRush;
  /** Deletes leftover recycler entries without blocking (tests). Default: a
   * detached Node process. */
  backgroundDelete?: BackgroundDelete;
  /** Copy install state from the repo's template before `rush install`.
   * Default: `hydrate.enabled` in the options file, else false. */
  hydrate?: boolean;
  /** Starts a background refresh of the template (tests). Default: a
   * detached run of this package's bin. */
  spawnRefresh?: SpawnRefresh;
  /** Run `preCreate.command` from the options file. Default true;
   * `--no-pre-create` turns it off for one run. */
  preCreate?: boolean;
  /** Run `postCreate.command` from the options file. Default true;
   * `--no-post-create` turns it off for one run. */
  postCreate?: boolean;
}

export interface CreateResult {
  worktreePath: string;
  /** Absent for a detached worktree: `detached` describes it instead. */
  branch?: string;
  /** Present for a worktree created with `detach`. */
  detached?: DetachedCheckout;
  layout: Layout;
  stages: Stage[];
  ok: boolean;
  /** True when the worktree already existed and this run repaired/completed
   * it instead of creating it (converge-by-default semantics). */
  converged: boolean;
  /** The options file this create read: the main checkout's, from any
   * worktree of the repository. */
  options: OptionsSource;
  claudeSeed?: SeedResult;
  settingsCopy?: CopyResult;
  /** What a newly created branch was based on, and which input chose it.
   * Absent when no branch was created (converge, an existing branch, or a
   * detached worktree). */
  base?: CreatedBase;
  /** Which Rush ran `rush install`. Absent when no install ran. */
  engine?: { kind: RushEngineKind; detail: string };
  /** Where share-store-and-cache linked each folder, and what it found.
   * Absent when the stage did not run. */
  share?: SharedFolder[];
  /** What the hydrate stage did. Absent when hydration was not asked for. */
  hydration?: Hydration;
  /** Where the install's complete output went and, when it failed, why
   * (`failure.class`) and what to do. Absent when no install ran. */
  install?: InstallReport;
  /** What the pre-create check was, its exit status and its log. Absent
   * when none is configured, or it did not run. */
  preCreate?: PreCreateReport;
  /** What the post-create command was, its exit status and its log. Absent
   * when none is configured, or it did not run. */
  postCreate?: PostCreateReport;
}

export interface CreatedBase extends ResolvedBase {
  selectedBy: 'start-point' | 'base' | 'options-file' | 'default';
}

/** A worktree checked out at an exact commit, with no branch. */
export interface DetachedCheckout {
  /** The name its layout path is built from, where a branch name would be. */
  name: string;
  /** The commit-ish as given. */
  commit: string;
  /** The full commit ID it resolved to, which the worktree's HEAD is at. */
  oid: string;
  /** Always false: a base is recorded on a branch, and there is none. */
  baseRecorded: false;
}

/** The commit and name of a detached create. */
type DetachTarget = { detach: string; name: string };

/** The branch a create is for, or the commit and name of a detached one.
 * Every combination of the two is checked here, before anything is read or
 * created. */
function createTargetOf(options: CreateOptions): { branch: string } | DetachTarget {
  if (options.detach === undefined) {
    if (options.name !== undefined) throw new UsageError('--name is valid only with --detach');
    if (options.branch === undefined) throw new UsageError('a branch name is required');
    validateBranchName(options.branch);
    if (options.startPoint !== undefined && options.base !== undefined) {
      throw new UsageError('--base and --start-point are mutually exclusive');
    }
    return { branch: options.branch };
  }
  const excluded: Array<[string, string | undefined]> = [
    ['--branch', options.branch],
    ['--start-point', options.startPoint],
    ['--base', options.base],
  ];
  for (const [flag, value] of excluded) {
    if (value !== undefined) throw new UsageError(`--detach and ${flag} are mutually exclusive`);
  }
  if (options.name === undefined) {
    throw new UsageError('--detach needs --name <name> for the worktree directory');
  }
  validateBranchName(options.name, 'worktree name');
  return { detach: options.detach, name: options.name };
}

/** Classify an existing path at the worktree location for converge-by-default:
 * a worktree of the SAME branch belonging to the SAME repo converges; anything
 * else is a hard, legible failure. */
function classifyExisting(
  from: string,
  worktreePath: string,
  branch: string,
  exec: ProcessRunner,
): StageOutcome {
  if (!fs.existsSync(path.join(worktreePath, '.git'))) {
    return {
      detail: `${worktreePath} exists but is not a git worktree — remove it or pick another branch`,
      ok: false,
    };
  }
  if (!isAuthenticatedLinkedWorktree(from, worktreePath)) {
    return {
      detail: `${worktreePath} is not a registered linked worktree of ${from} — remove it or pick another branch`,
      ok: false,
    };
  }
  const head = exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath);
  const current = head.status === 0 ? head.stdout.trim() : '';
  if (current !== branch) {
    return {
      detail: `${worktreePath} holds branch "${current || 'unknown'}", not "${branch}" — remove it or pick another branch`,
      ok: false,
    };
  }
  return { detail: `${worktreePath} already exists on ${branch} — converging`, ok: true };
}

/** Whether `child` is strictly below `parent`. */
function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** A registered worktree that `worktreePath` would sit inside. Two branch
 * worktrees never nest, because git refuses `refs/heads/a/b` while
 * `refs/heads/a` exists, but a detached name is not a ref: without this a
 * detached create could put a worktree inside another's tree, or a branch
 * create land inside a detached one. The outer tree would then show the
 * inner one as untracked, and removing the outer one would take the inner
 * one's files without the inner one's own checks. (A path that would hold a
 * worktree already exists as a folder, and is refused as any existing path
 * that is not this worktree is.) Stale registrations, whose tree git's prune
 * would forget, do not count. */
function nestedWorktreeConflict(
  from: string,
  worktreePath: string,
  noun: 'branch' | 'name',
): StageOutcome | undefined {
  const target = physicalPath(worktreePath);
  for (const registration of listRegistrations(from)) {
    if (registration.stale) continue;
    const other = physicalPath(registration.worktreeRoot);
    if (isInside(target, other)) {
      return {
        detail: `${worktreePath} would be inside the worktree at ${registration.worktreeRoot} — pick another ${noun}`,
        ok: false,
      };
    }
  }
  return undefined;
}

/** What `git worktree add` checks out: a branch, made at `createAt` when it
 * does not exist yet, or a commit with a detached HEAD. */
type AddTarget = { branch: string; createAt: string | undefined } | { detachAt: string };

interface AddOutcome {
  ok: boolean;
  error?: Error;
  detail: string;
  /** What the retries did, one " · " clause each; empty without a retry. */
  notes: string;
}

/**
 * `git worktree add`, retried in-process on the two failures that pass: lock
 * contention, and a registration whose `commondir` is still empty (git reads
 * every registration's commondir before it adds one). Before a retry, a
 * half-written registration that git's own prune rule would delete is
 * deleted; any other is kept and named. git makes a new branch before it
 * adds the worktree, so when a failed attempt left the branch at its base,
 * the retry checks that branch out instead of failing on `-b`. Every retry
 * is reported. A detached add makes no branch, so its retry is the same add.
 */
function addWorktree(
  from: string,
  worktreePath: string,
  target: AddTarget,
  exec: ProcessRunner,
): AddOutcome {
  const checkout =
    'branch' in target
      ? ['worktree', 'add', worktreePath, target.branch]
      : ['worktree', 'add', '--detach', worktreePath, target.detachAt];
  let args =
    'branch' in target && target.createAt !== undefined
      ? ['worktree', 'add', worktreePath, '-b', target.branch, target.createAt]
      : checkout;
  const notes: string[] = [];
  for (let attempt = 1; ; attempt += 1) {
    const r = exec('git', args, from);
    if (r.error) return { ok: false, error: r.error, detail: '', notes: notes.join('') };
    if (r.status === 0) return { ok: true, detail: '', notes: notes.join('') };
    const failure = (r.stderr || r.stdout).trim().slice(0, 400);
    const halfWritten = commondirReadFailure(r.stderr, from);
    let kept: string | undefined;
    if (halfWritten !== undefined) {
      const cleared = clearHalfWritten(from, halfWritten);
      kept = cleared.action === 'kept' ? cleared.detail : undefined;
      if (cleared.action === 'deleted') notes.push(` · ${cleared.detail}`);
    }
    const retriable = halfWritten !== undefined || isLockContention(r.stderr);
    if (!retriable || attempt >= GIT_RETRY_ATTEMPTS) {
      return {
        ok: false,
        detail: `${failure}${kept === undefined ? '' : ` · ${kept}`}`,
        notes: notes.join(''),
      };
    }
    notes.push(` · git worktree add retried after: ${gitErrorLine(r.stderr)}`);
    sleepMs(GIT_RETRY_DELAY_MS * attempt);
    if (args !== checkout && 'branch' in target) {
      const { branch, createAt } = target;
      const made = exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], from);
      if (made.status === 0) {
        const at = made.stdout.trim();
        if (at !== createAt) {
          return {
            ok: false,
            detail: `${failure} · ${branch} now exists at ${at}, not at its base ${createAt}; kept`,
            notes: notes.join(''),
          };
        }
        args = checkout;
        notes.push(` · the failed attempt had made ${branch} at its base; checked it out`);
      }
    }
  }
}

/**
 * Record a base for a branch this run checked out or converged on, when none
 * is recorded: an earlier create can fail after git made the branch, and a
 * worktree made by git alone has none. It is the base this run would have
 * created the branch from, resolved without fetching (converging never
 * touches the network), at the commit where the branch forked from it. A
 * recorded base is never overwritten. Returns a " · " clause, or "".
 */
function recordMissingBase(
  from: string,
  branch: string,
  chosen: { startPoint: string; oid: string } | { raw: string | undefined },
  pluginOptions: ReturnType<typeof loadPluginOptions>,
  exec: ProcessRunner,
): string {
  if (hasRecordedBase(from, branch, exec)) return '';
  let base: { ref: string; oid: string };
  if ('startPoint' in chosen) {
    base = { ref: chosen.startPoint, oid: chosen.oid };
  } else {
    const spec: BaseSpec = chosen.raw === undefined ? { kind: 'auto' } : parseBaseSpec(chosen.raw);
    const resolution = resolveBase(from, spec, basePolicyFrom(pluginOptions.base, true), exec);
    if (!resolution.ok) return ` · warning: no base recorded (${resolution.detail})`;
    base = resolution.base;
  }
  const fork = exec('git', ['merge-base', `refs/heads/${branch}`, base.oid], from);
  const forkPoint = fork.status === 0 ? fork.stdout.trim() : '';
  if (forkPoint === '') {
    return ` · warning: no base recorded (${branch} shares no history with ${base.ref})`;
  }
  const recorded = recordBase(from, branch, { ref: base.ref, oid: forkPoint }, exec);
  return recorded.ok
    ? ` · recorded base ${base.ref} @ ${forkPoint} (where ${branch} forked from it; none was recorded)`
    : ` · warning: base not recorded in git config (${recorded.detail})`;
}

/** The in-repo layout puts the worktree inside the source checkout. Unless the
 * repo ignores it, every worktree shows up in the source's `git status` and a
 * stray `git add -A` records it as an embedded repository. Refuse before any
 * mutation and say how to fix it. */
function checkIgnored(from: string, worktreePath: string, exec: ProcessRunner): StageOutcome {
  const relative = path.relative(from, worktreePath);
  const r = exec('git', ['check-ignore', '-q', '--', relative], from);
  if (r.error) return { detail: String(r.error.message), ok: false };
  if (r.status === 0) return { detail: 'ignored', ok: true };
  if (r.status === 1) {
    return {
      detail: `layout "in-repo" needs ${relative.split(path.sep)[0]}/ ignored by ${from} — add ".worktrees/" to its .gitignore`,
      ok: false,
    };
  }
  return {
    detail: (r.stderr || r.stdout).trim().slice(0, 400) || 'git check-ignore failed',
    ok: false,
  };
}

/** A path at the worktree location, for a detached create: it converges only
 * when it is a registered linked worktree of this repository, detached at
 * exactly `oid`. Its HEAD is never moved: a worktree at another commit, or on
 * a branch, is a hard, legible failure. */
function classifyExistingDetached(
  from: string,
  worktreePath: string,
  oid: string,
  exec: ProcessRunner,
): StageOutcome {
  if (!fs.existsSync(path.join(worktreePath, '.git'))) {
    return {
      detail: `${worktreePath} exists but is not a git worktree — remove it or pick another name`,
      ok: false,
    };
  }
  if (!isAuthenticatedLinkedWorktree(from, worktreePath)) {
    return {
      detail: `${worktreePath} is not a registered linked worktree of ${from} — remove it or pick another name`,
      ok: false,
    };
  }
  const symbolic = exec('git', ['symbolic-ref', '-q', 'HEAD'], worktreePath);
  if (symbolic.error) return { detail: symbolic.error.message, ok: false };
  if (symbolic.status === 0) {
    const branch = symbolic.stdout.trim().replace(/^refs\/heads\//, '');
    return {
      detail: `${worktreePath} holds branch "${branch}", not a detached HEAD — remove it or pick another name`,
      ok: false,
    };
  }
  if (symbolic.status !== 1) {
    return {
      detail: (symbolic.stderr || symbolic.stdout).trim() || 'could not inspect the worktree HEAD',
      ok: false,
    };
  }
  const head = resolveCommitOid(worktreePath, 'HEAD', exec, 'worktree HEAD');
  if (!head.ok) return { detail: head.detail, ok: false };
  if (head.oid !== oid) {
    return {
      detail: `${worktreePath} is detached at ${head.oid}, not at ${oid}, and its HEAD is left there — remove it or pick another name`,
      ok: false,
    };
  }
  return { detail: `${worktreePath} already exists detached at ${oid} — converging`, ok: true };
}

/** What a create's stages share. The stages after git-worktree-add run the
 * same for a branch and for a detached worktree. */
interface CreateContext {
  from: string;
  /** The checkout the command ran in; `from` is its main checkout. */
  running: string;
  worktreePath: string;
  layout: Layout;
  options: CreateOptions;
  pluginOptions: PluginOptions;
  claude: ClaudeBootstrapOptions;
  result: CreateResult;
  stages: Stage[];
  stage: ReturnType<typeof makeStageRunner>;
}

/** The registrations `deregisterBlocking` deleted or kept, as " · " clauses. */
function clearedClauses(blocking: { removed: string[]; kept: string[] }): string {
  return [
    ...blocking.removed.map((root) => ` · deregistered the stale worktree at ${root}`),
    ...blocking.kept.map((root) => ` · kept the registration of ${root}`),
  ].join('');
}

/**
 * The pre-create stage, when the options file names a check and the caller
 * did not pass --no-pre-create (see preCreate.ts). Both create paths call it
 * after their read-only refusals and before their first write. Returns
 * whether the create may go on.
 */
function preCreateStage(
  context: CreateContext,
  subject: PreCreateSubject,
  exec: ProcessRunner,
): boolean {
  const { from, worktreePath, options, pluginOptions, result, stage } = context;
  const { command, timeoutSeconds } = pluginOptions.preCreate;
  if (command === undefined || options.preCreate === false) return true;
  return stage('pre-create', () => {
    const run = runPreCreate(from, subject, worktreePath, command, timeoutSeconds, exec);
    result.preCreate = run.report;
    return run.outcome;
  });
}

/**
 * The git-worktree-add stage of a detached create: `git worktree add --detach
 * <path> <oid>` at the commit `--detach` names. It is resolved locally, never
 * fetched, before anything is created, and one that does not resolve is a
 * usage error. It is resolved in the checkout the command ran in, so `HEAD`
 * there means that checkout's HEAD, not the main checkout's. No branch is
 * made and no base is recorded. Returns whether the stage passed.
 */
function addDetached(context: CreateContext, target: DetachTarget, exec: ProcessRunner): boolean {
  const { from, running, worktreePath, result, stage } = context;
  const resolved = resolveCommitOid(running, target.detach, exec, '--detach');
  if (!resolved.ok) {
    if (resolved.error) throw resolved.error;
    throw new UsageError(resolved.detail);
  }
  const { oid } = resolved;
  result.detached = { name: target.name, commit: target.detach, oid, baseRecorded: false };
  const noBase = ' · no base recorded (a detached worktree has no branch to record it on)';
  const pathExists = fs.existsSync(worktreePath);
  if (!pathExists) {
    const nested = nestedWorktreeConflict(from, worktreePath, 'name');
    if (nested !== undefined) return stage('git-worktree-add', () => nested);
  }
  if (!pathExists && context.layout === 'in-repo') {
    const ignored = checkIgnored(from, worktreePath, exec);
    if (!ignored.ok) return stage('git-worktree-add', () => ignored);
  }
  // Read-only too, so a path the create refuses never costs the check: one
  // at another commit, or one that is not this worktree.
  const existing = pathExists ? classifyExistingDetached(from, worktreePath, oid, exec) : undefined;
  if (existing !== undefined && !existing.ok) return stage('git-worktree-add', () => existing);
  if (!preCreateStage(context, { name: target.name, commit: oid }, exec)) return false;
  let sweep: ReturnType<typeof sweepRecycler>;
  const created = stage('git-worktree-add', () => {
    if (existing !== undefined) {
      // Checked again, as for a branch: a remove may have run during the check.
      if (!fs.existsSync(worktreePath)) {
        return {
          detail: `${worktreePath} was removed while create ran; nothing was converged — run create again`,
          ok: false,
        };
      }
      const outcome = classifyExistingDetached(from, worktreePath, oid, exec);
      result.converged = outcome.ok;
      if (outcome.ok) outcome.detail += noBase;
      return outcome;
    }
    // As for a branch, only a stale registration at this very path is deleted.
    sweep = sweepRecycler(from);
    const cleared = clearedClauses(deregisterBlocking(from, worktreePath, undefined, exec));
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    const added = addWorktree(from, worktreePath, { detachAt: oid }, exec);
    if (added.error) return { detail: String(added.error.message), ok: false };
    if (!added.ok) return { detail: `${added.detail}${added.notes}${cleared}`, ok: false };
    return {
      detail: `${worktreePath} · detached at ${target.detach} @ ${oid}${noBase}${added.notes}${cleared}`,
      ok: true,
    };
  });
  if (sweep !== undefined && sweep.names.length > 0) {
    (context.options.backgroundDelete ?? spawnBackgroundDelete)(sweep.recyclerRoot, sweep.names);
  }
  return created;
}

/**
 * The whole point of this plugin, in order (RUSH-WORKTREE-PRD §3.1, amended
 * by the 2026-07-23 hardening decisions):
 * -1. the repository's pre-create check, when the options file names one
 *     (see preCreate.ts): after the read-only refusals and before the first
 *     write, so a check that fails leaves nothing fetched or created.
 *  0. resolve the base, new branches only: the upstream remote's default
 *     branch, fetched first, unless --base, --start-point or base.ref says
 *     otherwise (see base.ts).
 *  1. git worktree add at the canonical path — or CONVERGE: an existing
 *     same-branch worktree is repaired/completed, never refused, so a re-run
 *     after any mid-flight failure is the whole recovery story.
 *  2. agent-state bootstrap (trust, permissions, MCP approvals,
 *     settings.local) — BEFORE dependency work, so agent state never depends
 *     on an install succeeding.
 *  3. dependency materialization (store/cache sharing, then, when asked,
 *     a copy of the template's install state (template.ts), then rush
 *     install, optionally filtered with --to; after a copy, a check that
 *     nothing in the worktree still names the template).
 * A detached create (`detach`) has no step 0: step 1 checks the commit out
 * with no branch (see addDetached), and steps 2 and 3 are the same.
 * Every stage is timed; the report is the product as much as the worktree.
 */
export function createWorktree(
  sourceRoot: string,
  options: CreateOptions,
  exec: ProcessRunner = runProcess,
): CreateResult {
  const target = createTargetOf(options);
  // Resolve the effective source through canonicalSource + mainRootOf so a
  // relative/trailing-slash/symlinked `--from` — or a `--from <a linked
  // worktree>` — cannot derive a wrong path or seed from a key that has no
  // entry. Idempotent on an already-canonical main checkout.
  const running = canonicalSource(options.from ?? sourceRoot);
  const from = mainRootOf(running);
  // Read before any mutation: a malformed options file is a usage error, and
  // the layout decides the path everything else derives from.
  const pluginOptions = loadPluginOptions(from);
  const layout = options.layout ?? pluginOptions.layout;
  const claude = options.claude ?? pluginOptions.claude;
  // A detached worktree's name takes the branch's place in the layout path.
  const leaf = 'branch' in target ? target.branch : target.name;
  const worktreePath = worktreePathFor(from, leaf, layout);
  const stages: Stage[] = [];
  const stage = makeStageRunner(stages);

  const result: CreateResult = {
    worktreePath,
    ...('branch' in target ? { branch: target.branch } : {}),
    layout,
    stages,
    ok: false,
    converged: false,
    options: describeOptionsSource(running, from),
  };
  const context: CreateContext = {
    from,
    running,
    worktreePath,
    layout,
    options,
    pluginOptions,
    claude,
    result,
    stages,
    stage,
  };
  if ('detach' in target) {
    return addDetached(context, target, exec) ? materialize(context, exec) : result;
  }
  const { branch } = target;

  // A caller-supplied ref is always validated, even when convergence means it
  // will not be reapplied. This keeps invalid/ambiguous/non-commit inputs on
  // the usage-error path and guarantees validation precedes every mutation.
  let resolvedStartPoint: string | undefined;
  if (options.startPoint !== undefined) {
    const resolution = resolveCommitOid(from, options.startPoint, exec);
    if (!resolution.ok) {
      if (resolution.error) throw resolution.error;
      throw new UsageError(resolution.detail);
    }
    resolvedStartPoint = resolution.oid;
  }

  const pathExists = fs.existsSync(worktreePath);
  const branchExists =
    !pathExists &&
    exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], from).status === 0;
  const creating = !pathExists && !branchExists;

  // Checked before the base is resolved, so these refusals never cost a fetch.
  if (!pathExists) {
    const nested = nestedWorktreeConflict(from, worktreePath, 'branch');
    if (nested !== undefined) {
      stage('git-worktree-add', () => nested);
      return result;
    }
  }
  if (!pathExists && layout === 'in-repo') {
    const ignored = checkIgnored(from, worktreePath, exec);
    if (!ignored.ok) {
      stage('git-worktree-add', () => ignored);
      return result;
    }
  }
  // Read-only too, and decided here so a path create refuses never costs the
  // pre-create check either.
  const existing = pathExists ? classifyExisting(from, worktreePath, branch, exec) : undefined;
  if (existing !== undefined && !existing.ok) {
    stage('git-worktree-add', () => existing);
    return result;
  }

  // Before the first write: resolve-base may fetch, which writes refs, and
  // every stage after it writes the worktree, the branch or git config. A
  // check that fails stops the create with nothing fetched or created. A
  // converge runs it too: it installs and runs postCreate again, which is
  // what the check guards.
  if (!preCreateStage(context, { branch }, exec)) return result;

  // Only a branch that does not exist yet needs a base, so only then is
  // anything fetched: converging never touches the network.
  if (creating) {
    if (resolvedStartPoint !== undefined) {
      const startPoint = options.startPoint!;
      result.base = {
        ref: startPoint,
        oid: resolvedStartPoint,
        fetch: 'none',
        detail: `--start-point ${startPoint} @ ${resolvedStartPoint} (local ref, not fetched)`,
        selectedBy: 'start-point',
      };
      const detail = result.base.detail;
      stage('resolve-base', () => ({ detail, ok: true }));
    } else {
      const raw = options.base ?? pluginOptions.base.ref;
      const spec: BaseSpec = raw === undefined ? { kind: 'auto' } : parseBaseSpec(raw);
      const selectedBy: CreatedBase['selectedBy'] =
        options.base !== undefined
          ? 'base'
          : pluginOptions.base.ref !== undefined
            ? 'options-file'
            : 'default';
      let resolution: BaseResolution | undefined;
      const resolved = stage('resolve-base', () => {
        resolution = resolveBase(
          from,
          spec,
          basePolicyFrom(pluginOptions.base, options.offline),
          exec,
        );
        return resolution.ok
          ? { detail: resolution.base.detail, ok: true }
          : { detail: resolution.detail, ok: false };
      });
      if (!resolved || resolution === undefined || !resolution.ok) {
        // A named ref that does not exist is the caller's mistake (exit 2),
        // reported before any branch or directory exists.
        if (resolution !== undefined && !resolution.ok && resolution.usage) {
          throw new UsageError(resolution.detail);
        }
        return result;
      }
      result.base = { ...resolution.base, selectedBy };
    }
  }
  const creationOid = result.base?.oid;
  const creationOnly = [
    options.startPoint !== undefined ? '--start-point' : undefined,
    options.base !== undefined ? '--base' : undefined,
  ].filter((flag) => flag !== undefined);
  const notReapplied = creationOnly.map(
    (flag) => ` · ${flag} is creation-only and was not reapplied`,
  );

  // The base a converge records when none is: the same choice a create makes.
  const convergeBase =
    resolvedStartPoint !== undefined
      ? { startPoint: options.startPoint!, oid: resolvedStartPoint }
      : { raw: options.base ?? pluginOptions.base.ref };

  let sweep: ReturnType<typeof sweepRecycler>;
  const created = stage('git-worktree-add', () => {
    if (existing !== undefined) {
      // Checked again: the pre-create check may have run for a minute, and a
      // remove running at the same time may have taken the worktree.
      if (!fs.existsSync(worktreePath)) {
        return {
          detail: `${worktreePath} was removed while create ran; nothing was converged — run create again`,
          ok: false,
        };
      }
      const still = classifyExisting(from, worktreePath, branch, exec);
      if (!still.ok) return still;
      result.converged = true;
      const base = recordMissingBase(from, branch, convergeBase, pluginOptions, exec);
      return { detail: `${existing.detail}${notReapplied.join('')}${base}`, ok: true };
    }
    // A worktree dir deleted by hand (rm -rf, no `git worktree remove`)
    // stays registered and blocks re-adding. Only the registrations that
    // block THIS add are deleted, by git's own prune rule (the tree's .git
    // is gone, and it is not locked); a repo-wide `git worktree prune` would
    // also drop every other worktree that is only unreachable for now.
    sweep = sweepRecycler(from);
    const blocking = deregisterBlocking(
      from,
      worktreePath,
      branchExists ? `refs/heads/${branch}` : undefined,
      exec,
    );
    const cleared = clearedClauses(blocking);
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    // If the branch already exists (e.g. a previous worktree of it was
    // removed), check it out instead of -b creating it — converge semantics
    // extend to the branch, not just the directory.
    const added = addWorktree(
      from,
      worktreePath,
      { branch, createAt: branchExists ? undefined : creationOid! },
      exec,
    );
    if (added.error) return { detail: String(added.error.message), ok: false };
    if (!added.ok) return { detail: `${added.detail}${added.notes}${cleared}`, ok: false };
    if (branchExists) {
      const base = recordMissingBase(from, branch, convergeBase, pluginOptions, exec);
      return {
        detail: `${worktreePath}${notReapplied.join('')}${base}${added.notes}${cleared}`,
        ok: true,
      };
    }
    // The new branch is NOT set to track its base (the OID, not the ref, was
    // passed), so `git push` never targets the default branch. The base goes
    // in git config instead, where remove and other tools can read it.
    const recorded = recordBase(from, branch, result.base!, exec);
    return {
      detail: `${
        recorded.ok
          ? `${worktreePath} · based on ${result.base!.ref} @ ${creationOid}`
          : `${worktreePath} · warning: base not recorded in git config (${recorded.detail})`
      }${added.notes}${cleared}`,
      ok: true,
    };
  });
  // Trees an earlier remove left in the recycler (its background delete was
  // stopped) are deleted now, in the background too.
  if (sweep !== undefined && sweep.names.length > 0) {
    (options.backgroundDelete ?? spawnBackgroundDelete)(sweep.recyclerRoot, sweep.names);
  }
  if (!created) return result;
  return materialize(context, exec);
}

/** The stages after git-worktree-add, the same for a branch and a detached
 * worktree: agent-state bootstrap, dependency materialization and the
 * post-create command. */
function materialize(context: CreateContext, exec: ProcessRunner): CreateResult {
  const { from, running, worktreePath, options, result, stage } = context;
  const { pluginOptions, claude, stages } = context;

  // Agent-state bootstrap runs BEFORE dependency materialization: it takes
  // milliseconds, and a failed install must never strand a worktree without
  // trust/permissions — a session has to be able to start and diagnose.
  if (options.warmClaude !== false) {
    stage('claude-bootstrap', () => {
      if (!claude.copySettingsLocal && claude.seedKeys.length === 0) {
        result.settingsCopy = { action: 'skipped', detail: 'not opted in' };
        result.claudeSeed = { action: 'skipped', detail: 'not opted in', seededKeys: [] };
        return {
          detail: `not opted in, nothing copied (opt in with "claude" in ${PLUGIN_OPTIONS_FILE})`,
          ok: true,
        };
      }
      result.settingsCopy = claude.copySettingsLocal
        ? copySettingsLocal(from, worktreePath)
        : { action: 'skipped', detail: 'not opted in (claude.copySettingsLocal)' };
      result.claudeSeed = seedClaudeProjectEntry(
        from,
        worktreePath,
        options.claudeJsonPath,
        claude.seedKeys,
      );
      const parts = [
        `settings.local: ${result.settingsCopy.action}`,
        `~/.claude.json: ${result.claudeSeed.action}`,
      ];
      if (result.claudeSeed.action === 'skipped') parts.push(`(${result.claudeSeed.detail})`);
      // A skipped seed is not a failure — machines without Claude state are fine.
      return { detail: parts.join(' · '), ok: true };
    });
  }

  // Rush-specific stages only make sense in a Rush workspace. Non-Rush git
  // repos (most of the family) still get worktree + agent-state bootstrap.
  const isRushWorkspace = fs.existsSync(path.join(from, 'rush.json'));
  if (options.install !== false && !isRushWorkspace) {
    stage('rush-install', () => ({
      detail:
        'not a Rush workspace — dependency materialization skipped (worktree + agent-state bootstrap only)',
      ok: true,
    }));
  } else if (options.install !== false) {
    if (options.shareStore !== false) {
      stage('share-store-and-cache', () => {
        const shared = linkSharedState(from, worktreePath, pluginOptions.share);
        result.share = shared.folders;
        return shared.outcome;
      });
    }
    let copied: string[] = [];
    const hydrate = options.hydrate ?? pluginOptions.hydrate.enabled;
    if (hydrate) {
      stage('hydrate', () => {
        const hydrated = hydrateFromTemplate({
          sourceRoot: from,
          worktreePath,
          to: options.to ?? [],
        });
        result.hydration = hydrated.hydration;
        copied = hydrated.created;
        return { detail: hydrated.hydration.detail, ok: true };
      });
    }
    // Every install of this create writes to one log: the first starts it,
    // a retry after a dropped copy adds to it.
    let installs = 0;
    const install = (): StageOutcome => {
      const run = runRushInstall(
        worktreePath,
        from,
        options.to ?? [],
        options.invokingRush,
        exec,
        { ...pluginOptions.install, appendLog: installs > 0 },
        running,
      );
      installs += 1;
      result.engine = { kind: run.engine.kind, detail: run.engine.detail };
      result.install = run.report;
      return run.outcome;
    };
    const installed = stage('rush-install', () => {
      const outcome = install();
      if (outcome.ok || copied.length === 0) return outcome;
      // Hydration must never make a create fail that would succeed without
      // it: drop the copied state and install from scratch once.
      removeInstallState(copied);
      copied = [];
      const retried = install();
      return {
        detail: `the install on the copied state failed (${outcome.detail}); removed the copy and installed from scratch: ${retried.detail}`,
        ok: retried.ok,
      };
    });
    if (installed && copied.length > 0 && result.hydration?.template !== undefined) {
      stage('hydrate-check', () => {
        // Registered as a reader again: a refresh may have started during
        // the install, and this reads the template.
        const checked = readTemplate(from, (template) => ({
          hidden: restoreHiddenHoist(template, worktreePath),
          refs: findTemplateReferences(worktreePath, template),
        }));
        let why: string;
        if (checked.ok) {
          const { hidden, refs } = checked.value;
          result.hydration!.leftover = refs.count;
          if (refs.count === 0) {
            const restored =
              hidden.action === 'restored'
                ? `linked pnpm's hidden hoisting folder as the template has it (${hidden.links} links) · `
                : '';
            return {
              detail: `${restored}no file names the template (${refs.checked} checked)`,
              ok: true,
            };
          }
          why = `${refs.count} file(s) still named the template (${refs.sample.join(', ')})`;
        } else {
          why = `could not read the template to check the install (${checked.detail})`;
        }
        // Start over from scratch, so nothing in the worktree depends on
        // another checkout or on a check that could not run.
        removeInstallState([
          path.join(tempFolderOf(worktreePath), 'node_modules'),
          path.join(tempFolderOf(worktreePath), INSTALL_FLAG),
        ]);
        const retried = install();
        return { detail: `${why}; installed from scratch: ${retried.detail}`, ok: retried.ok };
      });
    }
    // After this create's own install, so the two do not compete.
    if (result.hydration?.refresh === true && pluginOptions.hydrate.refresh === 'background') {
      const paths = templatePathsOf(from);
      const blocker = paths === undefined ? 'no .git directory' : refreshBlocker(paths);
      if (paths !== undefined && blocker === undefined) {
        const spawned = (options.spawnRefresh ?? spawnBackgroundRefresh)(from, paths.log);
        result.hydration.detail +=
          spawned === 'spawned'
            ? ` · refreshing the template in the background (log: ${paths.log})`
            : ' · cannot start a background refresh from a source build: run `rush worktree-template --refresh`';
      } else {
        result.hydration.detail += ` · not refreshing the template: ${blocker}`;
      }
      const hydrateStage = stages.find((s) => s.name === 'hydrate');
      if (hydrateStage !== undefined) hydrateStage.detail = result.hydration.detail;
    }
  }

  // Last, and only on a worktree every earlier stage completed: the command
  // may expect installed dependencies. A converge re-run runs it again.
  const postCreate = pluginOptions.postCreate;
  if (postCreate.command !== undefined && options.postCreate !== false) {
    if (stages.every((s) => s.ok)) {
      const command = postCreate.command;
      stage('post-create', () => {
        const run = runPostCreate(worktreePath, command, postCreate.timeoutSeconds, exec);
        result.postCreate = run.report;
        return run.outcome;
      });
    }
  }

  result.ok = stages.every((s) => s.ok);
  return result;
}

export function formatReport(result: CreateResult): string {
  const verb = result.converged ? 'converged' : 'worktree';
  const what =
    result.detached === undefined
      ? result.branch
      : `${result.detached.name} (detached at ${result.detached.oid.slice(0, 12)})`;
  return formatStageReport(
    `${verb} ${what} → ${result.worktreePath}`,
    result,
    optionsSourceLines(result.options),
  );
}
