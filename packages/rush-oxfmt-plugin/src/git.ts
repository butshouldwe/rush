import fs from 'node:fs';
import path from 'node:path';
import { chunkArgs } from './chunk.js';
import { DEFAULT_NAMES, optionsFileFor } from './names.js';
import { ExitCode, OxfmtPluginError, type ProcessRunner } from './types.js';

/** Regular files only: symlinks (120000) and submodules (160000) are never formatted. */
const REGULAR_FILE_MODES = new Set(['100644', '100755']);

/**
 * Comparing the working tree with the index stats every tracked file. With `core.preloadIndex`
 * on, git's default (git-config(1)), git runs those stats in parallel: one thread per 500 index
 * entries, at most 20 (preload-index.c). On a tree of about 39,000 files on macOS that cost
 * 0.50 s of CPU, almost all of it in the kernel, for a 68 ms diff; on one thread the same diff
 * took 0.08 s of CPU and 95 ms. A format check runs beside other work, so the CPU matters more
 * than the 27 ms. The setting changes how git stats the tree, not what a diff reports
 * (git.test.ts). Only the working-tree diffs take this.
 */
const ONE_STAT_THREAD = ['-c', 'core.preloadIndex=false'] as const;

export function isFile(root: string, file: string): boolean {
  try {
    return fs.lstatSync(path.join(root, file)).isFile();
  } catch {
    return false;
  }
}

/** One staged or changed entry: a repo-relative path plus its blob in the index. */
export interface IndexEntry {
  path: string;
  mode: string;
  /** Object id of the new side of the diff (the index blob for `--cached`). */
  oid: string;
}

/** A remote-tracking ref and the remote branch it follows. */
export interface TrackedBranch {
  remote: string;
  branch: string;
  /** The full ref, for example `refs/remotes/origin/main`. */
  ref: string;
}

/** What `--fetch` did: `error` is git's reason when the fetch failed. */
export interface FetchOutcome extends TrackedBranch {
  error: string | undefined;
}

/**
 * Thin, shell-free git client. Every call runs in the Rush repo root with
 * `--relative` (where git supports it), so paths are relative to `rush.json`
 * even when the Rush repo is a subfolder of the git working tree.
 */
export class Git {
  constructor(
    private readonly exec: ProcessRunner,
    readonly cwd: string,
  ) {}

  run(args: readonly string[], input?: Buffer): Buffer {
    const result = this.exec('git', args, { cwd: this.cwd, input });
    if (result.error) {
      throw new OxfmtPluginError(`git could not run: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const detail = result.stderr.toString('utf8').trim();
      throw new OxfmtPluginError(
        `git ${subcommand(args)} failed (exit ${result.status ?? 'signal'})${detail ? `: ${detail}` : ''}`,
      );
    }
    return result.stdout;
  }

  /** Like `run`, but returns `undefined` instead of throwing on a non-zero exit. */
  tryRun(args: readonly string[]): string | undefined {
    const result = this.exec('git', args, { cwd: this.cwd });
    if (result.error || result.status !== 0) return undefined;
    return result.stdout.toString('utf8').trim();
  }

  assertWorkTree(): void {
    if (this.tryRun(['rev-parse', '--is-inside-work-tree']) !== 'true') {
      throw new OxfmtPluginError(`${this.cwd} is not inside a git working tree.`);
    }
  }

  /** Staged additions and modifications (renames count as additions). */
  stagedEntries(): IndexEntry[] {
    return parseRawDiff(
      this.run([
        'diff',
        '--cached',
        '--raw',
        '-z',
        '--relative',
        '--no-renames',
        '--diff-filter=AM',
        '--no-ext-diff',
      ]),
    );
  }

  /**
   * Those of `paths` whose working-tree content differs from the index. The diff is limited to
   * `paths`, so git stats those files and not every tracked file: a commit that stages a few
   * files in a large tree no longer pays for the rest. Literal pathspecs, so a file named
   * `*.ts` or `:(glob)x` names only itself. No paths, no git call.
   */
  unstagedPaths(paths: readonly string[]): Set<string> {
    const unstaged = new Set<string>();
    for (const chunk of chunkArgs(paths)) {
      const out = this.run([
        ...ONE_STAT_THREAD,
        '--literal-pathspecs',
        'diff',
        '--name-only',
        '-z',
        '--relative',
        '--no-ext-diff',
        '--',
        ...chunk,
      ]);
      for (const file of splitNul(out)) unstaged.add(file);
    }
    return unstaged;
  }

  /**
   * Files that differ between the working tree and `base`, added or modified.
   *
   * Plumbing `git diff-index`, not porcelain `git diff`. To leave out a file whose stat data
   * changed but whose content did not, porcelain reads that file's blob at `base`
   * (`diff.autoRefreshIndex`, git-config(1)). In a partial clone the blob may be missing, and
   * git before 2.53.0 can crash fetching it (git commit 56d388e6ad9e, "diff: avoid segfault with
   * freed entries"). `diff-index` reads no file content (git-diff-index(1)): it reports such a
   * file as modified, with an all-zero new object id. Hashing the working-tree copy and dropping
   * it when it still matches `base` gives porcelain's answer without reading any blob, so a
   * partial clone fetches nothing, and without writing the index.
   */
  changedEntries(base: string): IndexEntry[] {
    const unhashed: Unhashed[] = [];
    const entries = parseRawDiff(
      this.run([
        ...ONE_STAT_THREAD,
        'diff-index',
        '--raw',
        '-z',
        '--relative',
        '--no-renames',
        '--diff-filter=AM',
        '--no-ext-diff',
        base,
        '--',
      ]),
      unhashed,
    );
    if (unhashed.length === 0) return entries;
    const dropped = new Set<number>();
    const hashable: Unhashed[] = [];
    for (const candidate of unhashed) {
      if (isFile(this.cwd, entries[candidate.index]!.path)) hashable.push(candidate);
      else dropped.add(candidate.index);
    }
    if (hashable.length > 0) {
      const oids = this.hashFiles(hashable.map(({ index }) => entries[index]!.path));
      for (let i = 0; i < hashable.length; i++) {
        if (oids[i] === hashable[i]!.baseOid) dropped.add(hashable[i]!.index);
      }
    }
    return dropped.size === 0 ? entries : entries.filter((_, i) => !dropped.has(i));
  }

  /**
   * The blob id `git add` would give each working-tree file, with the clean filters and
   * end-of-line conversion its attributes choose (git-hash-object(1)). Writes no object.
   */
  hashFiles(paths: readonly string[]): string[] {
    const oids: string[] = [];
    for (const chunk of chunkArgs(paths)) {
      oids.push(...splitLines(this.run(['hash-object', '--', ...chunk])));
    }
    if (oids.length !== paths.length) {
      throw new OxfmtPluginError(
        `git hash-object returned ${oids.length} object id(s) for ${paths.length} file(s).`,
      );
    }
    return oids;
  }

  /**
   * Tracked entries deleted from the working tree (`D`) or replaced by a directory or symlink
   * (`T`), read from git's index stat cache in one pass rather than per-file `lstat` calls.
   */
  missingWorktreeFiles(): Set<string> {
    return new Set(
      splitNul(
        this.run([
          ...ONE_STAT_THREAD,
          'diff-files',
          '--name-only',
          '-z',
          '--relative',
          '--diff-filter=DT',
          '--no-ext-diff',
        ]),
      ),
    );
  }

  /** Tracked regular files plus untracked regular files that git does not ignore. */
  allFiles(): string[] {
    const tracked = splitNul(this.run(['ls-files', '-z', '--stage']))
      .map((record) => {
        // "<mode> <oid> <stage>\t<path>"
        const tab = record.indexOf('\t');
        return { mode: record.slice(0, 6), path: record.slice(tab + 1) };
      })
      .filter((entry) => REGULAR_FILE_MODES.has(entry.mode))
      .map((entry) => entry.path);
    const untracked = splitNul(
      this.run(['ls-files', '-z', '--others', '--exclude-standard']),
    ).filter((file) => isFile(this.cwd, file));
    return [...new Set([...tracked, ...untracked])];
  }

  /**
   * The merge base of `HEAD` and the base ref. The base is `--base`, else the
   * configured `baseRef`, else the remote default branch that `origin/HEAD`
   * points at. Touches the network only when `fetch` is set: then it first
   * fetches the base's branch, and a failed fetch leaves the local ref as it
   * was (`fetched.error` says why).
   */
  mergeBase(
    explicit: string | undefined,
    optionsFile: string = optionsFileFor(DEFAULT_NAMES.pluginName),
    fetch = false,
  ): { base: string; mergeBase: string; fetched?: FetchOutcome } {
    const base = explicit ?? this.tryRun(['rev-parse', '--abbrev-ref', 'origin/HEAD']);
    if (!base || base === 'origin/HEAD') {
      throw new OxfmtPluginError(
        `No base ref for --changed. Pass --base <ref>, set "baseRef" in ${optionsFile}, or run ` +
          '`git remote set-head origin --auto`.',
      );
    }
    let fetched: FetchOutcome | undefined;
    if (fetch) {
      const tracked = this.remoteBranchOf(base);
      if (!tracked) {
        throw new OxfmtPluginError(
          `--fetch needs a remote-tracking base such as origin/main, and ${base} is not one. ` +
            'Pass --base <remote>/<branch>, or drop --fetch.',
        );
      }
      fetched = { ...tracked, error: this.fetchBranch(tracked) };
    }
    const mergeBase = this.tryRun(['merge-base', 'HEAD', base]);
    if (!mergeBase) {
      throw new OxfmtPluginError(
        `No merge base between HEAD and ${base}. If this is a shallow clone, fetch ` +
          'enough history (for example `fetch-depth: 0` in GitHub Actions).',
        ExitCode.Usage,
      );
    }
    return { base, mergeBase, fetched };
  }

  /**
   * The remote and branch that `base` tracks, when git resolves it to a
   * remote-tracking ref (`origin/main`, `remotes/origin/main`, `origin/HEAD`).
   * `undefined` for a local branch, a tag, a commit, an expression such as
   * `origin/main~2`, or a name git finds ambiguous.
   */
  remoteBranchOf(base: string): TrackedBranch | undefined {
    if (base.startsWith('-')) return undefined;
    const ref = this.tryRun(['rev-parse', '--verify', '--quiet', '--symbolic-full-name', base]);
    if (!ref?.startsWith('refs/remotes/')) return undefined;
    // Remote names may contain `/`. `git remote add` refuses one name that is a prefix of another,
    // but a hand-edited config can hold both, so take the longest remote whose namespace holds it.
    const remote = (this.tryRun(['remote']) ?? '')
      .split('\n')
      .filter((name) => name.length > 0 && ref.startsWith(`refs/remotes/${name}/`))
      .toSorted((a, b) => b.length - a.length)[0];
    if (!remote) return undefined;
    const branch = ref.slice(`refs/remotes/${remote}/`.length);
    if (!branch || branch === 'HEAD') return undefined;
    return { remote, branch, ref };
  }

  /**
   * Fetch one branch into the remote-tracking ref the merge base is taken
   * from. Returns git's reason on failure, `undefined` on success.
   */
  fetchBranch({ remote, branch, ref }: TrackedBranch): string | undefined {
    const result = this.exec(
      'git',
      ['fetch', '--no-tags', '--quiet', remote, `+refs/heads/${branch}:${ref}`],
      { cwd: this.cwd },
    );
    if (result.error) return result.error.message;
    if (result.status === 0) return undefined;
    const detail = result.stderr.toString('utf8').trim().split('\n').at(-1);
    return detail || `git fetch exited ${result.status ?? 'on a signal'}`;
  }

  readBlob(oid: string): Buffer {
    return this.run(['cat-file', 'blob', oid]);
  }

  /** Write `content` as a blob and point the index entry for `path` at it. */
  replaceIndexBlob(entry: IndexEntry, content: Buffer): void {
    const oid = this.run(['hash-object', '-w', '--stdin', '--no-filters'], content)
      .toString('utf8')
      .trim();
    this.run(['update-index', '--cacheinfo', `${entry.mode},${oid},${entry.path}`]);
  }

  /** Re-stage paths. Literal pathspecs, so a file named `:(glob)*` is just a file. */
  add(paths: readonly string[]): void {
    for (const chunk of chunkArgs(paths)) {
      this.run(['--literal-pathspecs', 'add', '--', ...chunk]);
    }
  }
}

/** The subcommand in a git argument list: past `-c <name>=<value>` pairs and global options. */
export function subcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c') i++;
    else if (!args[i]!.startsWith('-')) return args[i]!;
  }
  return args[0] ?? '';
}

export function splitNul(buffer: Buffer): string[] {
  return buffer
    .toString('utf8')
    .split('\0')
    .filter((part) => part.length > 0);
}

function splitLines(buffer: Buffer): string[] {
  return buffer
    .toString('utf8')
    .split('\n')
    .filter((line) => line.length > 0);
}

/** An object id of zeros: git has not hashed that side (git-diff-index(1)). */
const NULL_OID = /^0+$/;

/** A modification git reported without hashing the working-tree side: entry `index`, base blob. */
interface Unhashed {
  index: number;
  baseOid: string;
}

/**
 * Parse `git diff --raw -z --no-renames` (or `diff-index`): each record is
 * `:<old mode> <new mode> <old oid> <new oid> <status>\0<path>\0`.
 * Entries that are not regular files on the new side are dropped.
 *
 * With `unhashed`, also collects each modification whose new side is an all-zero object id and
 * whose mode did not change. An addition or a mode change is a change whatever the bytes are, so
 * git's own check keeps those without reading them (`diff_filespec_check_stat_unmatch`, diff.c).
 */
export function parseRawDiff(buffer: Buffer, unhashed?: Unhashed[]): IndexEntry[] {
  const parts = buffer.toString('utf8').split('\0');
  const entries: IndexEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = parts[i]!;
    const path = parts[i + 1]!;
    if (!header.startsWith(':')) continue;
    const fields = header.slice(1).split(' ');
    const newMode = fields[1];
    const newOid = fields[3];
    if (!newMode || !newOid || !REGULAR_FILE_MODES.has(newMode)) continue;
    const baseOid = fields[2];
    if (
      unhashed &&
      baseOid &&
      fields[4] === 'M' &&
      fields[0] === newMode &&
      NULL_OID.test(newOid)
    ) {
      unhashed.push({ index: entries.length, baseOid });
    }
    entries.push({ path, mode: newMode, oid: newOid });
  }
  return entries;
}
