import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { basePolicyFrom, parseBaseSpec, resolveBase, type BaseSpec } from './base.js';
import {
  COMMITTED_SHRINKWRAP,
  copyInstallState,
  existingInstallState,
  inspectInstallState,
  removeInstallState,
  tempFolderOf,
  worktreeStoreFor,
  type CopiedState,
} from './hydrate.js';
import {
  GIT_RETRY_ATTEMPTS,
  GIT_RETRY_DELAY_MS,
  isLockContention,
  sleepMs,
} from './gitWorktree.js';
import {
  linkSharedState,
  runRushInstall,
  type InstallReport,
  type SharedFolder,
} from './install.js';
import { loadPluginOptions } from './pluginOptions.js';
import { recycleWorktree, spawnBackgroundDelete, type BackgroundDelete } from './recycler.js';
import { canonicalSource, mainRootOf } from './rushRepo.js';
import { requestedRushVersion, type InvokingRush } from './rushEngine.js';
import {
  formatStageReport,
  makeStageRunner,
  runProcess,
  type ProcessRunner,
  type Stage,
  type StageOutcome,
} from './stages.js';
import { authenticatedAdminDir, physicalPath, sourceGitDirOf } from './worktreeRegistration.js';

/**
 * The template is one installed checkout per repository that new worktrees
 * copy their install state from (see hydrate.ts). It is a detached, locked
 * linked worktree inside the source's git directory, so it never shows in
 * `git status`, in either worktree layout, or to most file watchers, and
 * `git worktree prune` leaves it alone:
 *
 *   <source>/.git/rush-worktree-template/
 *     template/      the checkout, at the base new branches start from
 *     stamp.json     what was installed, written only after an install succeeds
 *     refresh.lock/  held while a refresh or removal runs
 *     readers/       one file per create copying from the template
 *     refresh.log    the last background refresh's output
 *
 * A refresh updates the checkout in place and reinstalls it, which is an
 * incremental install. It first takes the lock, then waits for copies in
 * progress, then deletes the stamp, so a refresh that dies midway leaves a
 * template that no create copies from.
 */
export const TEMPLATE_DIR = 'rush-worktree-template';

/** `git worktree list` shows this reason next to the template. */
const LOCK_REASON = 'rush-worktree-plugin template: install state new worktrees copy';

export interface TemplatePaths {
  root: string;
  tree: string;
  stamp: string;
  lock: string;
  readers: string;
  log: string;
}

export function templatePathsOf(sourceRoot: string): TemplatePaths | undefined {
  const gitDir = sourceGitDirOf(sourceRoot);
  if (gitDir === undefined) return undefined;
  const root = path.join(gitDir, TEMPLATE_DIR);
  return {
    root,
    tree: path.join(root, 'template'),
    stamp: path.join(root, 'stamp.json'),
    lock: path.join(root, 'refresh.lock'),
    readers: path.join(root, 'readers'),
    log: path.join(root, 'refresh.log'),
  };
}

export const STAMP_SCHEMA = 1;

/** What a template's last successful install was. */
export interface TemplateStamp {
  schema: typeof STAMP_SCHEMA;
  commit: string;
  /** The base the commit came from, as reported (`origin/main`, `HEAD`). */
  ref: string;
  rushVersion: string;
  /** From Rush's install marker: what Rush compares on the next install. */
  pnpmVersion: string;
  node: string;
  /** sha256 of the committed pnpm-lock.yaml, or null without one. */
  lockfileSha256: string | null;
  hydratable: boolean;
  reason?: string;
  installedAt: string;
  installMs: number;
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function readStamp(paths: TemplatePaths): TemplateStamp | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.stamp, 'utf8')) as Partial<TemplateStamp>;
    if (
      raw.schema === STAMP_SCHEMA &&
      isString(raw.commit) &&
      isString(raw.ref) &&
      isString(raw.rushVersion) &&
      isString(raw.pnpmVersion) &&
      isString(raw.node) &&
      (raw.lockfileSha256 === null || isString(raw.lockfileSha256)) &&
      typeof raw.hydratable === 'boolean' &&
      isString(raw.installedAt) &&
      typeof raw.installMs === 'number'
    ) {
      return raw as TemplateStamp;
    }
  } catch {
    // missing or unreadable: no stamp
  }
  return undefined;
}

function writeStamp(paths: TemplatePaths, stamp: TemplateStamp): void {
  const temp = `${paths.stamp}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(stamp, null, 2)}\n`);
  fs.renameSync(temp, paths.stamp);
}

export function lockfileSha256(checkout: string): string | null {
  try {
    return createHash('sha256')
      .update(fs.readFileSync(path.join(checkout, COMMITTED_SHRINKWRAP)))
      .digest('hex');
  } catch {
    return null;
  }
}

const PNPM_VERSION = /"pnpmVersion"\s*:\s*"([0-9a-zA-Z.+-]+)"/;

function requestedPnpmVersion(checkout: string): string | undefined {
  try {
    return PNPM_VERSION.exec(fs.readFileSync(path.join(checkout, 'rush.json'), 'utf8'))?.[1];
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Locking. One writer (a refresh or a removal) at a time, many readers (creates
// copying from the template). A writer takes the lock, then waits for readers;
// a reader registers, then checks for a writer, and backs off if there is one.
// Either the writer sees the reader or the reader sees the writer.

/** A lock older than this is stale whatever its owner: no install runs this
 * long. */
const LOCK_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** A lock folder without an owner file this old was abandoned between its
 * mkdir and its write. */
const OWNERLESS_LOCK_MS = 60 * 1000;
/** How long a writer waits for copies in progress to finish. */
export const READER_DRAIN_TIMEOUT_MS = 120 * 1000;

interface LockOwner {
  pid: number;
  startedAt: string;
}

export type LockState =
  | { held: false }
  | { held: true; stale: boolean; owner?: LockOwner; detail: string };

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function readLock(paths: TemplatePaths, now: number = Date.now()): LockState {
  const st = fs.lstatSync(paths.lock, { throwIfNoEntry: false });
  if (st === undefined) return { held: false };
  let owner: LockOwner | undefined;
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(paths.lock, 'owner.json'), 'utf8'),
    ) as LockOwner;
    if (Number.isSafeInteger(raw.pid) && isString(raw.startedAt)) owner = raw;
  } catch {
    // no owner yet
  }
  if (owner === undefined) {
    const stale = now - st.mtimeMs > OWNERLESS_LOCK_MS;
    return { held: true, stale, detail: stale ? 'an abandoned lock' : 'a lock being taken' };
  }
  const age = now - Date.parse(owner.startedAt);
  const alive = pidAlive(owner.pid);
  const stale = !alive || !(age < LOCK_MAX_AGE_MS);
  return {
    held: true,
    stale,
    owner,
    detail: `${stale ? 'a stale lock of' : 'held by'} pid ${owner.pid} since ${owner.startedAt}`,
  };
}

export type Acquired = { ok: true; release: () => void } | { ok: false; detail: string };

export function acquireWriterLock(paths: TemplatePaths, now: number = Date.now()): Acquired {
  fs.mkdirSync(paths.root, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(paths.lock);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const state = readLock(paths, now);
      if (state.held && state.stale && attempt === 0) {
        fs.rmSync(paths.lock, { recursive: true, force: true });
        continue;
      }
      return {
        ok: false,
        detail: `another refresh or removal of the template is running (${state.held ? state.detail : 'lock released meanwhile'})`,
      };
    }
    const owner: LockOwner = { pid: process.pid, startedAt: new Date(now).toISOString() };
    fs.writeFileSync(path.join(paths.lock, 'owner.json'), `${JSON.stringify(owner)}\n`);
    return {
      ok: true,
      release: () => {
        const state = readLock(paths);
        if (state.held && state.owner?.pid === process.pid) {
          fs.rmSync(paths.lock, { recursive: true, force: true });
        }
      },
    };
  }
  return { ok: false, detail: 'could not take the template lock' };
}

/** Registers a create that is about to copy from the template. */
export function acquireReader(paths: TemplatePaths): Acquired {
  const writer = (): string | undefined => {
    const state = readLock(paths);
    return state.held && !state.stale ? state.detail : undefined;
  };
  const busy = writer();
  if (busy !== undefined) return { ok: false, detail: `a template refresh is running (${busy})` };
  fs.mkdirSync(paths.readers, { recursive: true });
  const file = path.join(paths.readers, `${process.pid}-${randomBytes(4).toString('hex')}`);
  fs.writeFileSync(file, '');
  const release = (): void => fs.rmSync(file, { force: true });
  const late = writer();
  if (late !== undefined) {
    release();
    return { ok: false, detail: `a template refresh is running (${late})` };
  }
  return { ok: true, release };
}

const READER_NAME = /^(\d+)-[0-9a-f]{8}$/;

/** Waits until no live process is copying from the template. Files of dead
 * processes are deleted. */
export function drainReaders(
  paths: TemplatePaths,
  timeoutMs: number = READER_DRAIN_TIMEOUT_MS,
): StageOutcome {
  const start = Date.now();
  for (;;) {
    let live = 0;
    let names: string[] = [];
    try {
      names = fs.readdirSync(paths.readers);
    } catch {
      // no readers folder: no readers
    }
    for (const name of names) {
      const match = READER_NAME.exec(name);
      if (match && pidAlive(Number(match[1]))) live += 1;
      else fs.rmSync(path.join(paths.readers, name), { force: true });
    }
    if (live === 0) return { detail: 'no copy in progress', ok: true };
    if (Date.now() - start >= timeoutMs) {
      return {
        detail: `${live} create(s) still copying from the template after ${Math.round(timeoutMs / 1000)} s`,
        ok: false,
      };
    }
    sleepMs(250);
  }
}

// ---------------------------------------------------------------------------
// Refresh, removal and status.

export interface TemplateOptions {
  from?: string;
  offline?: boolean;
  /** The Rush launcher running the command, when Rush runs it. */
  invokingRush?: InvokingRush;
  /** Deletes a removed template's files without blocking (tests). */
  backgroundDelete?: BackgroundDelete;
  readerTimeoutMs?: number;
}

export interface TemplateResult {
  action: 'refresh' | 'remove';
  templatePath: string;
  stages: Stage[];
  ok: boolean;
  stamp?: TemplateStamp;
  /** Where the refresh linked the template's pnpm store and build cache:
   * the same targets a create links a worktree's to, so a copy shares the
   * template's store. */
  share?: SharedFolder[];
  /** The refresh's install: its log and, when it failed, why. */
  install?: InstallReport;
}

function gitRetrying(args: string[], cwd: string, exec: ProcessRunner): ReturnType<ProcessRunner> {
  let r = exec('git', args, cwd);
  for (let attempt = 1; attempt < GIT_RETRY_ATTEMPTS; attempt += 1) {
    if (r.status === 0 || r.error || !isLockContention(r.stderr)) break;
    sleepMs(GIT_RETRY_DELAY_MS * attempt);
    r = exec('git', args, cwd);
  }
  return r;
}

function failure(r: ReturnType<ProcessRunner>, what: string): StageOutcome {
  if (r.error) return { detail: r.error.message, ok: false };
  return { detail: `${what}: ${(r.stderr || r.stdout).trim().slice(0, 400)}`, ok: false };
}

function resolveSource(sourceRoot: string, options: TemplateOptions): string {
  return mainRootOf(canonicalSource(options.from ?? sourceRoot));
}

function noGitDir(from: string, action: TemplateResult['action']): TemplateResult {
  return {
    action,
    templatePath: '',
    stages: [
      {
        name: 'template-lock',
        ms: 0,
        detail: `${from} has no .git directory to keep a template in`,
        ok: false,
      },
    ],
    ok: false,
  };
}

/**
 * Builds the template, or brings it to the current base and reinstalls it.
 * The base is the one new branches start from: `base.ref` in the options
 * file, else the upstream remote's default branch, fetched first.
 */
export function refreshTemplate(
  sourceRoot: string,
  options: TemplateOptions = {},
  exec: ProcessRunner = runProcess,
): TemplateResult {
  const from = resolveSource(sourceRoot, options);
  const paths = templatePathsOf(from);
  if (paths === undefined) return noGitDir(from, 'refresh');
  const pluginOptions = loadPluginOptions(from);
  const stages: Stage[] = [];
  const stage = makeStageRunner(stages);
  const result: TemplateResult = { action: 'refresh', templatePath: paths.tree, stages, ok: false };

  let lock: Acquired | undefined;
  if (
    !stage('template-lock', () => {
      lock = acquireWriterLock(paths);
      return lock.ok ? { detail: paths.lock, ok: true } : { detail: lock.detail, ok: false };
    })
  ) {
    return result;
  }
  try {
    let commit = '';
    let ref = '';
    const spec: BaseSpec =
      pluginOptions.base.ref === undefined
        ? { kind: 'auto' }
        : parseBaseSpec(pluginOptions.base.ref);
    if (
      !stage('resolve-base', () => {
        const resolution = resolveBase(
          from,
          spec,
          basePolicyFrom(pluginOptions.base, options.offline),
          exec,
        );
        if (!resolution.ok) return { detail: resolution.detail, ok: false };
        commit = resolution.base.oid;
        ref = resolution.base.ref;
        return { detail: resolution.base.detail, ok: true };
      })
    ) {
      return result;
    }
    if (
      !stage('template-checkout', () => {
        if (fs.lstatSync(paths.tree, { throwIfNoEntry: false }) === undefined) {
          fs.rmSync(paths.stamp, { force: true });
          const added = gitRetrying(
            ['worktree', 'add', '--detach', paths.tree, commit],
            from,
            exec,
          );
          if (added.error || added.status !== 0) return failure(added, 'git worktree add');
          const locked = exec(
            'git',
            ['worktree', 'lock', '--reason', LOCK_REASON, paths.tree],
            from,
          );
          if (locked.error || locked.status !== 0) return failure(locked, 'git worktree lock');
          return { detail: `added ${paths.tree} at ${commit}`, ok: true };
        }
        if (authenticatedAdminDir(from, paths.tree) === undefined) {
          return {
            detail: `${paths.tree} is not a registered worktree of ${from}: delete it (rush worktree-template --remove)`,
            ok: false,
          };
        }
        const drained = drainReaders(paths, options.readerTimeoutMs);
        if (!drained.ok) return drained;
        fs.rmSync(paths.stamp, { force: true });
        const moved = gitRetrying(
          ['checkout', '--quiet', '--detach', '--force', commit],
          paths.tree,
          exec,
        );
        if (moved.error || moved.status !== 0) return failure(moved, 'git checkout');
        return { detail: `moved to ${commit}`, ok: true };
      })
    ) {
      return result;
    }
    stage('share-store-and-cache', () => {
      const shared = linkSharedState(from, paths.tree, pluginOptions.share, 'template');
      result.share = shared.folders;
      return shared.outcome;
    });
    const started = Date.now();
    if (
      !stage('rush-install', () => {
        const run = runRushInstall(
          paths.tree,
          from,
          [],
          options.invokingRush,
          exec,
          pluginOptions.install,
        );
        result.install = run.report;
        return run.outcome;
      })
    ) {
      return result;
    }
    const installMs = Date.now() - started;
    stage('template-stamp', () => {
      const inspection = inspectInstallState(paths.tree);
      let flag: Record<string, unknown> = {};
      try {
        flag = JSON.parse(
          fs.readFileSync(path.join(tempFolderOf(paths.tree), 'last-install.flag'), 'utf8'),
        ) as Record<string, unknown>;
      } catch {
        // inspectInstallState reported it
      }
      const stamp: TemplateStamp = {
        schema: STAMP_SCHEMA,
        commit,
        ref,
        rushVersion: requestedRushVersion(paths.tree) ?? 'unknown',
        pnpmVersion:
          typeof flag.packageManagerVersion === 'string' ? flag.packageManagerVersion : 'unknown',
        node: typeof flag.node === 'string' ? flag.node : process.versions.node,
        lockfileSha256: lockfileSha256(paths.tree),
        hydratable: inspection.hydratable,
        ...(inspection.reason === undefined ? {} : { reason: inspection.reason }),
        installedAt: new Date().toISOString(),
        installMs,
      };
      writeStamp(paths, stamp);
      result.stamp = stamp;
      return {
        detail: inspection.hydratable
          ? `${paths.stamp} · new worktrees copy from it`
          : `${paths.stamp} · not copyable: ${inspection.reason}`,
        ok: true,
      };
    });
  } finally {
    if (lock?.ok) lock.release();
  }
  result.ok = stages.every((s) => s.ok);
  return result;
}

/** Deletes the template: the checkout goes to the recycler and is deleted in
 * the background, like a removed worktree. */
export function removeTemplate(
  sourceRoot: string,
  options: TemplateOptions = {},
  exec: ProcessRunner = runProcess,
): TemplateResult {
  const from = resolveSource(sourceRoot, options);
  const paths = templatePathsOf(from);
  if (paths === undefined) return noGitDir(from, 'remove');
  const stages: Stage[] = [];
  const stage = makeStageRunner(stages);
  const result: TemplateResult = { action: 'remove', templatePath: paths.tree, stages, ok: false };
  let lock: Acquired | undefined;
  if (
    !stage('template-lock', () => {
      lock = acquireWriterLock(paths);
      return lock.ok ? { detail: paths.lock, ok: true } : { detail: lock.detail, ok: false };
    })
  ) {
    return result;
  }
  try {
    stage('template-remove', () => {
      const drained = drainReaders(paths, options.readerTimeoutMs);
      if (!drained.ok) return drained;
      fs.rmSync(paths.stamp, { force: true });
      if (fs.lstatSync(paths.tree, { throwIfNoEntry: false }) === undefined) {
        return { detail: 'no template', ok: true };
      }
      if (authenticatedAdminDir(from, paths.tree) === undefined) {
        // Inside this plugin's own folder and not a worktree: leftovers.
        fs.rmSync(paths.tree, { recursive: true, force: true });
        return { detail: `deleted ${paths.tree} (not a registered worktree)`, ok: true };
      }
      exec('git', ['worktree', 'unlock', paths.tree], from);
      const recycled = recycleWorktree(from, paths.tree, exec);
      if (recycled.ok) {
        (options.backgroundDelete ?? spawnBackgroundDelete)(recycled.recyclerRoot, [recycled.name]);
        return { detail: `moved to ${recycled.entry}, deleting in the background`, ok: true };
      }
      const target = recycled.movedTo ?? paths.tree;
      const removed = exec('git', ['worktree', 'remove', '--force', target], from);
      if (removed.error || removed.status !== 0) return failure(removed, 'git worktree remove');
      return { detail: `removed ${target} (${recycled.detail})`, ok: true };
    });
  } finally {
    if (lock?.ok) lock.release();
  }
  result.ok = stages.every((s) => s.ok);
  return result;
}

export interface TemplateStatus {
  templatePath: string;
  exists: boolean;
  registered: boolean;
  stamp?: TemplateStamp;
  lock: LockState;
  log: string;
}

export function templateStatus(sourceRoot: string, options: TemplateOptions = {}): TemplateStatus {
  const from = resolveSource(sourceRoot, options);
  const paths = templatePathsOf(from);
  if (paths === undefined) {
    return { templatePath: '', exists: false, registered: false, lock: { held: false }, log: '' };
  }
  const exists = fs.lstatSync(paths.tree, { throwIfNoEntry: false }) !== undefined;
  const stamp = readStamp(paths);
  return {
    templatePath: paths.tree,
    exists,
    registered: exists && authenticatedAdminDir(from, paths.tree) !== undefined,
    ...(stamp === undefined ? {} : { stamp }),
    lock: readLock(paths),
    log: paths.log,
  };
}

export function formatTemplateReport(result: TemplateResult): string {
  return formatStageReport(`template ${result.action} → ${result.templatePath}`, {
    branch: '',
    stages: result.stages,
    ok: result.ok,
  });
}

export function formatTemplateStatus(status: TemplateStatus): string {
  if (status.templatePath === '') return 'no template: the source checkout has no .git directory\n';
  const lines = [`template ${status.templatePath}`];
  if (!status.exists) lines.push('  none yet: `rush worktree-template --refresh` builds it');
  else if (!status.registered)
    lines.push('  not a registered worktree: `rush worktree-template --remove` deletes it');
  const { stamp } = status;
  if (stamp === undefined) {
    if (status.exists)
      lines.push('  no stamp: no install has finished, so no create copies from it');
  } else {
    lines.push(
      `  commit ${stamp.commit} (${stamp.ref}), installed ${stamp.installedAt} in ${(stamp.installMs / 1000).toFixed(1)} s`,
      `  rush ${stamp.rushVersion} · pnpm ${stamp.pnpmVersion} · node ${stamp.node} · lockfile sha256 ${stamp.lockfileSha256?.slice(0, 12) ?? 'none'}`,
      stamp.hydratable
        ? '  new worktrees copy their install state from it'
        : `  not copyable: ${stamp.reason}`,
    );
  }
  lines.push(
    status.lock.held
      ? `  refresh: ${status.lock.detail} (log: ${status.log})`
      : `  refresh: idle (last log: ${status.log})`,
  );
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Background refresh.

/** A background refresh is not started again within this long of the last
 * one, so a refresh that keeps failing is not retried by every create. */
export const REFRESH_BACKOFF_MS = 10 * 60 * 1000;

/** Why a background refresh should not start now, or undefined when it
 * should. */
export function refreshBlocker(paths: TemplatePaths, now: number = Date.now()): string | undefined {
  const lock = readLock(paths, now);
  if (lock.held && !lock.stale) return `one is running (${lock.detail})`;
  const log = fs.statSync(paths.log, { throwIfNoEntry: false });
  if (log !== undefined && now - log.mtimeMs < REFRESH_BACKOFF_MS) {
    return `one ran ${Math.round((now - log.mtimeMs) / 1000)} s ago (log: ${paths.log})`;
  }
  return undefined;
}

/** Starts a refresh that outlives the caller. */
export type SpawnRefresh = (sourceRoot: string, logFile: string) => 'spawned' | 'unavailable';

/** The standalone bin, beside this module in the build. */
function cliEntry(): string | undefined {
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
  return fs.existsSync(entry) ? entry : undefined;
}

/** Default `SpawnRefresh`: the plugin's own bin, by `process.execPath`, in its
 * own process group so the caller's Ctrl-C does not reach it, writing to the
 * template's log. */
export const spawnBackgroundRefresh: SpawnRefresh = (sourceRoot, logFile) => {
  const cli = cliEntry();
  if (cli === undefined) return 'unavailable';
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'w');
  try {
    const child = spawn(process.execPath, [cli, 'template', '--refresh', '--from', sourceRoot], {
      cwd: sourceRoot,
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    child.on('error', () => {
      // the next create asks again
    });
    child.unref();
  } finally {
    fs.closeSync(fd);
  }
  return 'spawned';
};

// ---------------------------------------------------------------------------
// Hydrating a new worktree.

export interface Hydration {
  action: 'hydrated' | 'skipped';
  detail: string;
  /** The template the state came from, by physical path. */
  template?: string;
  commit?: string;
  stats?: CopiedState['stats'];
  /** Whether the template should be refreshed after this create. */
  refresh: boolean;
  /** Set by the post-install check. */
  leftover?: number;
}

export interface HydrateInput {
  sourceRoot: string;
  worktreePath: string;
  to: readonly string[];
  platform?: NodeJS.Platform;
  now?: number;
}

export interface Hydrated {
  hydration: Hydration;
  /** What to delete if the install fails on the copied state. */
  created: string[];
}

/**
 * Decides whether this create copies from the template, and copies. Never
 * fails the create: every outcome is a reason in the stage detail, and the
 * install that follows runs either way.
 */
function skip(detail: string, refresh = false): Hydrated {
  return { hydration: { action: 'skipped', detail, refresh }, created: [] };
}

export function hydrateFromTemplate(input: HydrateInput): Hydrated {
  if ((input.platform ?? process.platform) === 'win32') {
    return skip('not on Windows yet: pnpm links with junctions and absolute paths there');
  }
  if (input.to.length > 0) {
    return skip(
      'a filtered install (--to) always reinstalls from scratch, so a copy would be wasted',
    );
  }
  const paths = templatePathsOf(input.sourceRoot);
  if (paths === undefined)
    return skip('the source checkout has no .git directory to keep a template in');
  const worktree = physicalPath(input.worktreePath);
  const existing = existingInstallState(worktree);
  if (existing !== undefined) return skip(`the worktree already has install state (${existing})`);

  // Registered before the stamp is read, so a refresh cannot change the
  // template between this check and the copy.
  const reader = acquireReader(paths);
  if (!reader.ok) return skip(reader.detail);
  let stamp: TemplateStamp;
  let copied: CopiedState;
  try {
    const found = readStamp(paths);
    if (found === undefined) {
      return skip(
        fs.existsSync(paths.tree)
          ? 'the template has no stamp (its last install did not finish)'
          : 'there is no template yet',
        true,
      );
    }
    stamp = found;
    if (!stamp.hydratable) return skip(`the template cannot be copied: ${stamp.reason}`);
    const mismatches: string[] = [];
    const rushVersion = requestedRushVersion(worktree);
    if (rushVersion !== stamp.rushVersion)
      mismatches.push(`rush ${stamp.rushVersion} → ${rushVersion}`);
    const pnpmVersion = requestedPnpmVersion(worktree);
    if (pnpmVersion !== stamp.pnpmVersion)
      mismatches.push(`pnpm ${stamp.pnpmVersion} → ${pnpmVersion}`);
    if (process.versions.node !== stamp.node) {
      mismatches.push(`node ${stamp.node} → ${process.versions.node}`);
    }
    if (mismatches.length > 0) {
      return skip(
        `the template is stale (${mismatches.join(', ')}): Rush would reinstall from scratch`,
        true,
      );
    }
    const template = physicalPath(paths.tree);
    const inspection = inspectInstallState(template);
    if (!inspection.hydratable || inspection.storeDir === undefined) {
      return skip(`the template cannot be copied: ${inspection.reason}`, true);
    }
    const store = worktreeStoreFor(template, worktree, inspection.storeDir.written);
    if (store !== inspection.storeDir.physical) {
      return skip(
        `the worktree does not share the template's pnpm store (${inspection.storeDir.physical}); share-store-and-cache links it · a template made before share.pnpmStore changed keeps its old store: rebuild it (rush worktree-template --remove, then rush worktree-template --refresh)`,
      );
    }
    try {
      copied = copyInstallState(template, worktree, input.now ?? Date.now());
    } catch (err) {
      return skip(
        `the copy failed and was undone (${err instanceof Error ? err.message : String(err)})`,
        true,
      );
    }
  } finally {
    reader.release();
  }
  const lockfileChanged = lockfileSha256(worktree) !== stamp.lockfileSha256;
  const { dirs, files, links, rebased } = copied.stats;
  return {
    hydration: {
      action: 'hydrated',
      detail:
        `copied install state from the template at ${stamp.commit.slice(0, 12)}: ` +
        `${dirs} folders, ${files} files, ${links} links (${rebased} re-rooted)` +
        (lockfileChanged ? ' · lockfile differs, pnpm installs the difference' : ''),
      template: physicalPath(paths.tree),
      commit: stamp.commit,
      stats: copied.stats,
      refresh: lockfileChanged,
    },
    created: copied.created,
  };
}

export type TemplateRead<T> = { ok: true; value: T } | { ok: false; detail: string };

/**
 * Runs `read` on the template while registered as a reader, so no refresh
 * changes the template meanwhile. The hydrate stage's registration ends
 * before the install, because a refresh waits only so long for readers; the
 * check after the install registers again through this.
 */
export function readTemplate<T>(
  sourceRoot: string,
  read: (template: string) => T,
): TemplateRead<T> {
  const paths = templatePathsOf(sourceRoot);
  if (paths === undefined) {
    return { ok: false, detail: 'the source checkout has no .git directory' };
  }
  const reader = acquireReader(paths);
  if (!reader.ok) return { ok: false, detail: reader.detail };
  try {
    if (readStamp(paths) === undefined) {
      return { ok: false, detail: 'the template has no stamp' };
    }
    return { ok: true, value: read(physicalPath(paths.tree)) };
  } finally {
    reader.release();
  }
}

export { removeInstallState };
