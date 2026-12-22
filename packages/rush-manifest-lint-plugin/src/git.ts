import fs from 'node:fs';
import path from 'node:path';
import { chunkArgs } from './chunk.js';
import { ExitCode, ManifestPluginError, type ProcessRunner } from './types.js';

/** Regular files only: symlinks (120000) and submodules (160000) are never workspace manifests. */
const REGULAR_FILE_MODES = new Set(['100644', '100755']);

/** Keep git's index stat scan single-threaded so hooks alongside other tools do not spike kernel CPU. */
const ONE_STAT_THREAD = ['-c', 'core.preloadIndex=false'] as const;

export interface IndexEntry {
  path: string;
  mode: string;
  oid: string;
}

export interface TrackedBranch {
  remote: string;
  branch: string;
  ref: string;
}

export interface FetchOutcome extends TrackedBranch {
  error: string | undefined;
}

/**
 * Shell-free git client rooted at `rushJsonFolder`. Uses `--relative` so all
 * reported paths are relative to the Rush workspace root even when `rush.json`
 * lives inside a subdirectory of a larger git repository.
 */
export class Git {
  private indexPathPrefix?: string;

  constructor(
    private readonly exec: ProcessRunner,
    readonly cwd: string,
  ) {}

  run(args: readonly string[], input?: Buffer): Buffer {
    const result = this.exec('git', args, { cwd: this.cwd, input });
    if (result.error) {
      throw new ManifestPluginError(`git could not run: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const detail = result.stderr.toString('utf8').trim();
      if (result.status === 128 && /not a git repository/i.test(detail)) {
        throw new ManifestPluginError(`${this.cwd} is not inside a git working tree.`);
      }
      throw new ManifestPluginError(
        `git ${subcommand(args)} failed (exit ${result.status ?? 'signal'})${detail ? `: ${detail}` : ''}`,
      );
    }
    return result.stdout;
  }

  tryRun(args: readonly string[]): string | undefined {
    const result = this.exec('git', args, { cwd: this.cwd });
    if (result.error || result.status !== 0) return undefined;
    return result.stdout.toString('utf8').trim();
  }

  assertWorkTree(): void {
    if (this.tryRun(['rev-parse', '--is-inside-work-tree']) !== 'true') {
      throw new ManifestPluginError(`${this.cwd} is not inside a git working tree.`);
    }
  }

  /**
   * Staged additions, modifications, and deletions? Note: we include `D` in `allPaths` so a
   * staged deletion or modification of `rush.json` or the plugin options file is detected on the
   * single `git diff --cached` call without spawning a second git process!
   */
  stagedSnapshot(): { entries: IndexEntry[]; touchedPaths: Set<string> } {
    const raw = this.run([
      'diff',
      '--cached',
      '--raw',
      '-z',
      '--relative',
      '--no-renames',
      '--diff-filter=AMD',
      '--no-ext-diff',
    ]);
    return parseRawDiffWithTouched(raw);
  }

  /** Stage-zero regular files only. Paths and records are NUL-delimited by Git. */
  indexEntries(paths: readonly string[]): IndexEntry[] {
    const entries: IndexEntry[] = [];
    const wanted = new Set(paths);
    for (const chunk of chunkArgs(paths)) {
      for (const record of splitNul(
        this.run(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...chunk]),
      )) {
        const tab = record.indexOf('\t');
        const file = record.slice(tab + 1);
        const [mode, oid, stage] = record.slice(0, tab).split(' ');
        if (stage === '0' && mode && oid && REGULAR_FILE_MODES.has(mode) && wanted.has(file)) {
          entries.push({ path: file, mode, oid });
        }
      }
    }
    return entries;
  }

  /** Those of `paths` whose working-tree content differs from the index. */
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
   * Files changed between the working tree and `base`, using `git diff-index` + `git hash-object`
   * so partial/blobless clones never fetch base blobs on racy-clean stat mismatches.
   */
  changedSnapshot(base: string): { entries: IndexEntry[]; touchedPaths: Set<string> } {
    const unhashed: Unhashed[] = [];
    const parsed = parseRawDiffWithTouched(
      this.run([
        ...ONE_STAT_THREAD,
        'diff-index',
        '--raw',
        '-z',
        '--relative',
        '--no-renames',
        '--diff-filter=AMD',
        '--no-ext-diff',
        base,
        '--',
      ]),
      unhashed,
    );
    if (unhashed.length === 0) return parsed;

    // Filter out non-regular files on disk before hashing so a directory/FIFO replacement cannot crash git hash-object.
    const hashable = unhashed.filter(({ index }) =>
      isRegularFile(this.cwd, parsed.entries[index]!.path),
    );
    const nonRegularIndices = new Set(
      unhashed
        .filter(({ index }) => !isRegularFile(this.cwd, parsed.entries[index]!.path))
        .map(({ index }) => index),
    );
    const unchanged = new Set<number>(nonRegularIndices);
    if (hashable.length > 0) {
      const oids = this.hashFiles(hashable.map(({ index }) => parsed.entries[index]!.path));
      for (let i = 0; i < hashable.length; i++) {
        const candidate = hashable[i]!;
        if (oids[i] === candidate.baseOid) {
          unchanged.add(candidate.index);
          parsed.touchedPaths.delete(parsed.entries[candidate.index]!.path);
        }
      }
    }
    if (unchanged.size === 0) return parsed;
    return {
      entries: parsed.entries.filter((_, i) => !unchanged.has(i)),
      touchedPaths: parsed.touchedPaths,
    };
  }

  hashFiles(paths: readonly string[]): string[] {
    const oids: string[] = [];
    for (const chunk of chunkArgs(paths)) {
      oids.push(...splitLines(this.run(['hash-object', '--', ...chunk])));
    }
    if (oids.length !== paths.length) {
      throw new ManifestPluginError(
        `git hash-object returned ${oids.length} object id(s) for ${paths.length} file(s).`,
      );
    }
    return oids;
  }

  mergeBase(
    explicit: string | undefined,
    optionsFile: string,
    fetch = false,
  ): { base: string; mergeBase: string; fetched?: FetchOutcome } {
    this.assertWorkTree();
    const base = explicit ?? this.tryRun(['rev-parse', '--abbrev-ref', 'origin/HEAD']);
    if (!base || base === 'origin/HEAD') {
      throw new ManifestPluginError(
        `No base ref for --changed. Pass --base <ref>, set "baseRef" in ${optionsFile}, or run ` +
          '`git remote set-head origin --auto`.',
        ExitCode.Usage,
      );
    }
    let fetched: FetchOutcome | undefined;
    if (fetch) {
      const tracked = this.remoteBranchOf(base);
      if (!tracked) {
        throw new ManifestPluginError(
          `--fetch needs a remote-tracking base such as origin/main, and ${base} is not one. ` +
            'Pass --base <remote>/<branch>, or drop --fetch.',
          ExitCode.Usage,
        );
      }
      fetched = { ...tracked, error: this.fetchBranch(tracked) };
    }
    const mergeBase = this.tryRun(['merge-base', 'HEAD', base]);
    if (!mergeBase) {
      throw new ManifestPluginError(
        `No merge base between HEAD and ${base}. If this is a shallow clone, fetch ` +
          'enough history (for example `fetch-depth: 0` in GitHub Actions).',
        ExitCode.Usage,
      );
    }
    return { base, mergeBase, fetched };
  }

  remoteBranchOf(base: string): TrackedBranch | undefined {
    if (base.startsWith('-')) return undefined;
    const ref = this.tryRun(['rev-parse', '--verify', '--quiet', '--symbolic-full-name', base]);
    if (!ref?.startsWith('refs/remotes/')) return undefined;
    const remote = (this.tryRun(['remote']) ?? '')
      .split('\n')
      .filter((name) => name.length > 0 && ref.startsWith(`refs/remotes/${name}/`))
      .toSorted((a, b) => b.length - a.length)[0];
    if (!remote) return undefined;
    const branch = ref.slice(`refs/remotes/${remote}/`.length);
    if (!branch || branch === 'HEAD') return undefined;
    return { remote, branch, ref };
  }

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

  replaceIndexBlob(entry: IndexEntry, content: Buffer, { prefixFromCwd = false } = {}): void {
    const prefix = prefixFromCwd
      ? (this.indexPathPrefix ??= this.run(['rev-parse', '--show-prefix'])
          .toString('utf8')
          .replace(/\r?\n$/, ''))
      : '';
    const oid = this.run(['hash-object', '-w', '--stdin', '--no-filters'], content)
      .toString('utf8')
      .trim();
    this.run(['update-index', '--cacheinfo', `${entry.mode},${oid},${prefix}${entry.path}`]);
  }

  add(paths: readonly string[]): void {
    for (const chunk of chunkArgs(paths)) {
      this.run(['--literal-pathspecs', 'add', '--', ...chunk]);
    }
  }
}

function isRegularFile(root: string, file: string): boolean {
  try {
    return fs.lstatSync(path.join(root, file)).isFile();
  } catch {
    return false;
  }
}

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

const NULL_OID = /^0+$/;

interface Unhashed {
  index: number;
  baseOid: string;
}

export function parseRawDiffWithTouched(
  buffer: Buffer,
  unhashed?: Unhashed[],
): { entries: IndexEntry[]; touchedPaths: Set<string> } {
  const parts = buffer.toString('utf8').split('\0');
  const entries: IndexEntry[] = [];
  const touchedPaths = new Set<string>();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = parts[i]!;
    const filePath = parts[i + 1]!;
    if (!header.startsWith(':')) continue;
    touchedPaths.add(filePath);
    const fields = header.slice(1).split(' ');
    const newMode = fields[1];
    const newOid = fields[3];
    const status = fields[4];
    if (!newMode || !newOid || status === 'D' || !REGULAR_FILE_MODES.has(newMode)) continue;
    const baseOid = fields[2];
    if (unhashed && baseOid && status === 'M' && fields[0] === newMode && NULL_OID.test(newOid)) {
      unhashed.push({ index: entries.length, baseOid });
    }
    entries.push({ path: filePath, mode: newMode, oid: newOid });
  }
  return { entries, touchedPaths };
}
