import fs from 'node:fs';
import path from 'node:path';

function regularFile(filePath: string): boolean {
  return fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile() === true;
}

function directory(directoryPath: string): boolean {
  return fs.lstatSync(directoryPath, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** The source checkout's git directory, by real path, or undefined when the
 * source has no `.git` directory (a `.git` file, a bare repository). */
export function sourceGitDirOf(sourceRoot: string): string | undefined {
  try {
    const sourceGitPath = path.join(fs.realpathSync(sourceRoot), '.git');
    if (!directory(sourceGitPath)) return undefined;
    return fs.realpathSync(sourceGitPath);
  } catch {
    return undefined;
  }
}

/** Where git keeps one administrative directory per linked worktree. */
function worktreesDirOf(sourceGitDir: string): string {
  return path.join(sourceGitDir, 'worktrees');
}

/** The `.git` file an administrative directory's `gitdir` backlink names, or
 * undefined when the backlink is missing or empty. A relative backlink
 * resolves against the administrative directory, as git resolves it. */
function backlinkOf(adminDir: string): string | undefined {
  const backlinkFile = path.join(adminDir, 'gitdir');
  if (!regularFile(backlinkFile)) return undefined;
  const backlink = fs.readFileSync(backlinkFile, 'utf8').trim();
  if (!backlink) return undefined;
  return path.resolve(adminDir, backlink);
}

/** True when the administrative directory's `commondir` (or, without one,
 * its grandparent) is the source checkout's git directory. */
function ownedBy(adminDir: string, sourceGitDir: string): boolean {
  const commonDirFile = path.join(adminDir, 'commondir');
  const commonDirEntry = fs.lstatSync(commonDirFile, { throwIfNoEntry: false });
  let commonDir: string;
  if (commonDirEntry) {
    if (!commonDirEntry.isFile()) return false;
    const commonDirPointer = fs.readFileSync(commonDirFile, 'utf8').trim();
    if (!commonDirPointer) return false;
    commonDir = fs.realpathSync(path.resolve(adminDir, commonDirPointer));
  } else {
    commonDir = fs.realpathSync(path.dirname(path.dirname(adminDir)));
  }
  return commonDir === sourceGitDir;
}

/**
 * Authenticate Git's two-way linked-worktree registration and return its
 * administrative directory (`<source>/.git/worktrees/<id>`), or undefined.
 * A pointer into `.git/worktrees` is not proof by itself: the administrative
 * directory must be owned by the expected source repository and must point
 * back to this exact `.git` file.
 */
export function authenticatedAdminDir(
  sourceRoot: string,
  worktreeRoot: string,
): string | undefined {
  try {
    const sourceGitDir = sourceGitDirOf(sourceRoot);
    if (sourceGitDir === undefined) return undefined;

    const dotGit = path.join(worktreeRoot, '.git');
    if (!regularFile(dotGit)) return undefined;
    const dotGitPath = fs.realpathSync(dotGit);
    const pointer = fs.readFileSync(dotGit, 'utf8').trim();
    const match = /^gitdir:\s*(.+)$/.exec(pointer);
    if (!match) return undefined;

    const namedAdminDir = path.resolve(worktreeRoot, match[1]!);
    if (!directory(namedAdminDir)) return undefined;
    const adminDir = fs.realpathSync(namedAdminDir);
    const worktreesDir = fs.realpathSync(worktreesDirOf(sourceGitDir));
    if (path.dirname(adminDir) !== worktreesDir) return undefined;

    const backlink = backlinkOf(adminDir);
    if (backlink === undefined) return undefined;
    if (fs.realpathSync(backlink) !== dotGitPath) return undefined;

    return ownedBy(adminDir, sourceGitDir) ? adminDir : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Authenticate Git's two-way linked-worktree registration before any
 * path-keyed agent state is copied. See `authenticatedAdminDir`.
 */
export function isAuthenticatedLinkedWorktree(sourceRoot: string, worktreeRoot: string): boolean {
  return authenticatedAdminDir(sourceRoot, worktreeRoot) !== undefined;
}

/** A path compared the way the file system sees it: the deepest existing
 * ancestor by real path, plus the segments below it that do not exist. So
 * `/var/x/gone` and `/private/var/x/gone` compare equal on macOS. */
export function physicalPath(target: string): string {
  const resolved = path.resolve(target);
  const missing: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** One linked-worktree registration of the source checkout. */
export interface Registration {
  /** `<source>/.git/worktrees/<id>`, by real path. */
  adminDir: string;
  /** The working tree the backlink names (the backlink minus `/.git`). */
  worktreeRoot: string;
  /** git keeps a locked registration whatever else holds. */
  locked: boolean;
  /** The working tree's `.git` is gone: git's own `prune` would delete this
   * registration ("gitdir file points to non-existent location"). */
  stale: boolean;
}

/** Every registration under the source checkout's `.git/worktrees` whose
 * `commondir` names that same git directory. Entries git itself could not
 * read (no backlink) are left out: they are not this plugin's to judge. */
export function listRegistrations(sourceRoot: string): Registration[] {
  const sourceGitDir = sourceGitDirOf(sourceRoot);
  if (sourceGitDir === undefined) return [];
  const worktreesDir = worktreesDirOf(sourceGitDir);
  let names: string[];
  try {
    names = fs.readdirSync(worktreesDir);
  } catch {
    return [];
  }
  const registrations: Registration[] = [];
  for (const name of names) {
    const adminDir = path.join(worktreesDir, name);
    try {
      if (!directory(adminDir)) continue;
      const backlink = backlinkOf(adminDir);
      if (backlink === undefined || !ownedBy(adminDir, sourceGitDir)) continue;
      registrations.push({
        adminDir,
        worktreeRoot: path.dirname(backlink),
        locked: fs.existsSync(path.join(adminDir, 'locked')),
        stale: fs.lstatSync(backlink, { throwIfNoEntry: false }) === undefined,
      });
    } catch {
      // unreadable entry: git's prune decides about it, not this plugin
    }
  }
  return registrations;
}

/** git's lock on the registration of `worktreeRoot`, with the reason
 * `git worktree lock --reason` wrote, or undefined when that worktree is not
 * locked or not registered. A lock outlives the directory: it is how git is
 * told to keep a worktree whose disk is not mounted. */
export function lockOf(sourceRoot: string, worktreeRoot: string): { reason?: string } | undefined {
  const target = physicalPath(worktreeRoot);
  for (const registration of listRegistrations(sourceRoot)) {
    if (!registration.locked || physicalPath(registration.worktreeRoot) !== target) continue;
    let reason = '';
    try {
      reason = fs.readFileSync(path.join(registration.adminDir, 'locked'), 'utf8').trim();
    } catch {
      // unlocked since it was listed, or unreadable: a lock without a reason
    }
    return reason === '' ? {} : { reason };
  }
  return undefined;
}

/** How git reports a registration whose `commondir` it cannot read. */
const COMMONDIR_READ_FAILURE = /failed to read (.+?)[\\/]commondir(?=[:\s]|$)/m;

/** The administrative directory named in git's "failed to read
 * <dir>/commondir", resolved against the directory git ran in, or undefined
 * when `stderr` says something else. git dies this way when a `commondir`
 * exists but is empty (setup.c, `get_common_dir_noenv`), and every command
 * that lists worktrees reads them all, so one such entry fails every add. */
export function commondirReadFailure(stderr: string, cwd: string): string | undefined {
  const match = COMMONDIR_READ_FAILURE.exec(stderr);
  return match ? path.resolve(cwd, match[1]!) : undefined;
}

export type HalfWrittenOutcome =
  | { action: 'deleted'; detail: string }
  | { action: 'kept'; detail: string }
  | { action: 'none' };

/**
 * Delete a half-written registration (its `commondir` exists but is empty)
 * when git's own `prune` rule would delete it: it is not locked and the
 * working tree its `gitdir` names is gone. `git worktree add` writes `locked`
 * before `gitdir` and `commondir` (builtin/worktree.c), so an add that is
 * still writing one holds the lock and its entry is kept. Anything outside
 * the source checkout's `.git/worktrees` is never touched; `none` means there
 * is nothing half-written there any more.
 */
export function clearHalfWritten(sourceRoot: string, adminDir: string): HalfWrittenOutcome {
  try {
    const sourceGitDir = sourceGitDirOf(sourceRoot);
    if (sourceGitDir === undefined || !directory(adminDir)) return { action: 'none' };
    const real = fs.realpathSync(adminDir);
    if (path.dirname(real) !== fs.realpathSync(worktreesDirOf(sourceGitDir))) {
      return {
        action: 'kept',
        detail: `${adminDir} is not under ${sourceRoot}'s .git/worktrees; kept`,
      };
    }
    const commonDirFile = path.join(real, 'commondir');
    if (!regularFile(commonDirFile) || fs.statSync(commonDirFile).size > 0)
      return { action: 'none' };
    const half = `${real} is half-written (its commondir is empty)`;
    if (fs.existsSync(path.join(real, 'locked'))) {
      return {
        action: 'kept',
        detail: `${half} and locked: if no git worktree add is still running, delete that directory and re-run`,
      };
    }
    const backlink = backlinkOf(real);
    if (backlink === undefined) {
      return {
        action: 'kept',
        detail: `${half} and has no gitdir: delete that directory and re-run`,
      };
    }
    const registration: Registration = {
      adminDir: real,
      worktreeRoot: path.dirname(backlink),
      locked: false,
      stale: fs.lstatSync(backlink, { throwIfNoEntry: false }) === undefined,
    };
    if (!registration.stale) {
      return { action: 'kept', detail: `${half}, but ${registration.worktreeRoot} exists; kept` };
    }
    const gone = deregister(registration);
    return gone.ok
      ? { action: 'deleted', detail: `deleted the half-written registration ${real}` }
      : { action: 'kept', detail: `${half}: ${gone.detail}` };
  } catch (err) {
    return { action: 'kept', detail: err instanceof Error ? err.message : String(err) };
  }
}

export type Deregistration = { ok: true } | { ok: false; detail: string };

/**
 * Delete one registration's administrative directory, which is all
 * `git worktree prune` does for an entry it prunes. Checked again at the last
 * moment, because `git worktree add` holds `locked` while it initializes: a
 * registration that is locked now, or whose `.git` exists now, is kept unless
 * `expectedWorktreeRoot` says the caller moved that tree there itself.
 */
export function deregister(
  registration: Registration,
  options: { expectedWorktreeRoot?: string } = {},
): Deregistration {
  const { adminDir } = registration;
  try {
    if (fs.existsSync(path.join(adminDir, 'locked'))) {
      return { ok: false, detail: `${adminDir} is locked; kept` };
    }
    const backlink = backlinkOf(adminDir);
    if (backlink === undefined) return { ok: false, detail: `${adminDir} has no gitdir; kept` };
    const root = path.dirname(backlink);
    if (options.expectedWorktreeRoot !== undefined) {
      if (physicalPath(root) !== physicalPath(options.expectedWorktreeRoot)) {
        return { ok: false, detail: `${adminDir} now names ${root}; kept` };
      }
    } else if (fs.lstatSync(backlink, { throwIfNoEntry: false }) !== undefined) {
      return { ok: false, detail: `${root} exists again; kept` };
    }
    fs.rmSync(adminDir, { recursive: true, force: true });
    try {
      // git removes the worktrees directory once it is empty
      fs.rmdirSync(path.dirname(adminDir));
    } catch {
      // not empty, or already gone
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
