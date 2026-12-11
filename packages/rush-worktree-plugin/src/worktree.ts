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
  isLockContention,
  resolveCommitOid,
  sleepMs,
  validateBranchName,
  worktreePathFor,
} from './gitWorktree.js';
import {
  loadPluginOptions,
  PLUGIN_OPTIONS_FILE,
  type ClaudeBootstrapOptions,
  type Layout,
} from './pluginOptions.js';
import {
  deregisterBlocking,
  spawnBackgroundDelete,
  sweepRecycler,
  type BackgroundDelete,
} from './recycler.js';
import { mainRootOf } from './rushRepo.js';
import { resolveRushEngine, type InvokingRush, type RushEngineKind } from './rushEngine.js';
import { isAuthenticatedLinkedWorktree } from './worktreeRegistration.js';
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

export interface CreateOptions {
  branch: string;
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
  /** Link the source's pnpm store + build cache into the worktree (B0-verified:
   * turns a cold 9.5s build into a 0.7s all-from-cache build on this box). */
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
}

export interface CreateResult {
  worktreePath: string;
  branch: string;
  layout: Layout;
  stages: Stage[];
  ok: boolean;
  /** True when the worktree already existed and this run repaired/completed
   * it instead of creating it (converge-by-default semantics). */
  converged: boolean;
  claudeSeed?: SeedResult;
  settingsCopy?: CopyResult;
  /** What a newly created branch was based on, and which input chose it.
   * Absent when no branch was created (converge, or an existing branch). */
  base?: CreatedBase;
  /** Which Rush ran `rush install`. Absent when no install ran. */
  engine?: { kind: RushEngineKind; detail: string };
}

export interface CreatedBase extends ResolvedBase {
  selectedBy: 'start-point' | 'base' | 'options-file' | 'default';
}

/** Normalize a user-supplied source path: relative spellings, trailing
 * slashes, and symlinked variants must all resolve to the one canonical
 * absolute path — the worktree location derives from it AND it is the exact
 * string key looked up in ~/.claude.json. A raw `--from .` would otherwise
 * create `.worktrees/` INSIDE the repo and seed from a key with no entry. */
export function canonicalSource(raw: string): string {
  const resolved = path.resolve(raw);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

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
function linkSharedState(sourceRoot: string, worktreePath: string): StageOutcome {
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

/**
 * The whole point of this plugin, in order (RUSH-WORKTREE-PRD §3.1, amended
 * by the 2026-07-23 hardening decisions):
 *  0. resolve the base, new branches only: the upstream remote's default
 *     branch, fetched first, unless --base, --start-point or base.ref says
 *     otherwise (see base.ts).
 *  1. git worktree add at the canonical path — or CONVERGE: an existing
 *     same-branch worktree is repaired/completed, never refused, so a re-run
 *     after any mid-flight failure is the whole recovery story.
 *  2. agent-state bootstrap (trust, permissions, MCP approvals,
 *     settings.local) — BEFORE dependency work, so agent state never depends
 *     on an install succeeding.
 *  3. dependency materialization (store/cache sharing + rush install,
 *     optionally filtered with --to).
 * Every stage is timed; the report is the product as much as the worktree.
 */
export function createWorktree(
  sourceRoot: string,
  options: CreateOptions,
  exec: ProcessRunner = runProcess,
): CreateResult {
  validateBranchName(options.branch);
  if (options.startPoint !== undefined && options.base !== undefined) {
    throw new UsageError('--base and --start-point are mutually exclusive');
  }
  // Resolve the effective source through canonicalSource + mainRootOf so a
  // relative/trailing-slash/symlinked `--from` — or a `--from <a linked
  // worktree>` — cannot derive a wrong path or seed from a key that has no
  // entry. Idempotent on an already-canonical main checkout.
  const from = mainRootOf(canonicalSource(options.from ?? sourceRoot));
  // Read before any mutation: a malformed options file is a usage error, and
  // the layout decides the path everything else derives from.
  const pluginOptions = loadPluginOptions(from);
  const layout = options.layout ?? pluginOptions.layout;
  const claude = options.claude ?? pluginOptions.claude;
  const worktreePath = worktreePathFor(from, options.branch, layout);
  const stages: Stage[] = [];
  const stage = makeStageRunner(stages);

  const result: CreateResult = {
    worktreePath,
    branch: options.branch,
    layout,
    stages,
    ok: false,
    converged: false,
  };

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
    exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${options.branch}`], from)
      .status === 0;
  const creating = !pathExists && !branchExists;

  // Checked before the base is resolved, so this refusal never costs a fetch.
  if (!pathExists && layout === 'in-repo') {
    const ignored = checkIgnored(from, worktreePath, exec);
    if (!ignored.ok) {
      stage('git-worktree-add', () => ignored);
      return result;
    }
  }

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

  let sweep: ReturnType<typeof sweepRecycler>;
  const created = stage('git-worktree-add', () => {
    if (pathExists) {
      const outcome = classifyExisting(from, worktreePath, options.branch, exec);
      result.converged = outcome.ok;
      if (outcome.ok) outcome.detail += notReapplied.join('');
      return outcome;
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
      branchExists ? `refs/heads/${options.branch}` : undefined,
      exec,
    );
    const cleared = [
      ...blocking.removed.map((root) => ` · deregistered the stale worktree at ${root}`),
      ...blocking.kept.map((root) => ` · kept the registration of ${root}`),
    ].join('');
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    // If the branch already exists (e.g. a previous worktree of it was
    // removed), check it out instead of -b creating it — converge semantics
    // extend to the branch, not just the directory.
    const addArgs = branchExists
      ? ['worktree', 'add', worktreePath, options.branch]
      : ['worktree', 'add', worktreePath, '-b', options.branch, creationOid!];
    let r = exec('git', addArgs, from);
    for (let attempt = 1; attempt < GIT_RETRY_ATTEMPTS; attempt += 1) {
      if (r.status === 0 || r.error || !isLockContention(r.stderr)) break;
      sleepMs(GIT_RETRY_DELAY_MS * attempt);
      r = exec('git', addArgs, from);
    }
    if (r.error) return { detail: String(r.error.message), ok: false };
    if (r.status !== 0) {
      return { detail: `${(r.stderr || r.stdout).trim().slice(0, 400)}${cleared}`, ok: false };
    }
    if (branchExists)
      return { detail: `${worktreePath}${notReapplied.join('')}${cleared}`, ok: true };
    // The new branch is NOT set to track its base (the OID, not the ref, was
    // passed), so `git push` never targets the default branch. The base goes
    // in git config instead, where remove and other tools can read it.
    const recorded = recordBase(from, options.branch, result.base!, exec);
    return {
      detail: `${
        recorded.ok
          ? `${worktreePath} · based on ${result.base!.ref} @ ${creationOid}`
          : `${worktreePath} · warning: base not recorded in git config (${recorded.detail})`
      }${cleared}`,
      ok: true,
    };
  });
  // Trees an earlier remove left in the recycler (its background delete was
  // stopped) are deleted now, in the background too.
  if (sweep !== undefined && sweep.names.length > 0) {
    (options.backgroundDelete ?? spawnBackgroundDelete)(sweep.recyclerRoot, sweep.names);
  }
  if (!created) return result;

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
      stage('share-store-and-cache', () => linkSharedState(from, worktreePath));
    }
    stage('rush-install', () => {
      const filters = (options.to ?? []).flatMap((project) => ['--to', project]);
      const args = ['install', '--bypass-policy', ...filters];
      // An engine already installed for this Rush version and this Node is
      // reused in place; only without one does install-run-rush.js install
      // it into the worktree with npm. process.execPath, not `node`: the
      // running binary is the one Node the caller chose, while a PATH lookup
      // can hit a version-manager shim that has vanished mid-session.
      const engine = resolveRushEngine({
        worktreePath,
        sourceRoot: from,
        ...(options.invokingRush === undefined ? {} : { invokingRush: options.invokingRush }),
      });
      result.engine = { kind: engine.kind, detail: engine.detail };
      const r = exec(
        engine.bin,
        [...engine.prefixArgs, ...args],
        worktreePath,
        engine.env === undefined ? undefined : { env: engine.env },
      );
      if (r.error) return { detail: String(r.error.message), ok: false };
      if (r.status !== 0) {
        const tail = (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ').slice(0, 400);
        return { detail: `${tail} · engine: ${engine.detail}`, ok: false };
      }
      return {
        detail: `${
          filters.length > 0
            ? `rush install ok (filtered: ${(options.to ?? []).join(', ')})`
            : 'rush install ok'
        } · engine: ${engine.detail}`,
        ok: true,
      };
    });
  }

  result.ok = stages.every((s) => s.ok);
  return result;
}

export function formatReport(result: CreateResult): string {
  const verb = result.converged ? 'converged' : 'worktree';
  return formatStageReport(`${verb} ${result.branch} → ${result.worktreePath}`, result);
}
