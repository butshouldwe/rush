import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { OPTIONS_FILE } from './options.js';
import { compareOrdinal } from './order.js';
import { ExitCode, ImpactPluginError, type ProcessResult, type ProcessRunner } from './types.js';

const REGULAR_FILE_MODES = new Set(['100644', '100755']);
const ONE_STAT_THREAD = ['-c', 'core.preloadIndex=false'] as const;
const NULL_OID = /^0+$/;
/** Keep argv chunks well below POSIX/Windows command-line limits. */
const MAX_ARG_CHARS = 24_000;

export interface TrackedBranch {
  readonly remote: string;
  readonly branch: string;
  readonly ref: string;
}

export interface FetchOutcome extends TrackedBranch {
  readonly error?: string;
}

export const defaultExec: ProcessRunner = (bin, args, { cwd, input }): ProcessResult => {
  const result = spawnSync(bin, args, {
    cwd,
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr ?? Buffer.alloc(0),
    ...(result.error ? { error: result.error } : {}),
  };
};

function chunkPaths(paths: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const item of paths) {
    if (current.length > 0 && chars + item.length + 1 > MAX_ARG_CHARS) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += item.length + 1;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function isRegularFileOnDisk(cwd: string, relPath: string): boolean {
  try {
    return fs.lstatSync(path.join(cwd, relPath)).isFile();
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

export interface RawDiffCandidate {
  readonly path: string;
  readonly unhashedBaseOid?: string;
}

/**
 * Parse `git diff-index --raw -z --no-renames`:
 * `:<old mode> <new mode> <old oid> <new oid> <status>\0<path>\0`.
 *
 * Unlike a formatter, impact analysis cares about deletions (`D`), additions (`A`),
 * type changes (`T`), and modifications (`M`). Only a modification (`M`) whose mode
 * stayed a regular file and whose working-tree OID is all zeros might be stat-dirty
 * with identical content; those carry `unhashedBaseOid` so `Git.workingTreeFiles`
 * can verify their hash without reading `<base>` blobs (safe in partial clones).
 */
export function parseRawDiffCandidates(buffer: Buffer): RawDiffCandidate[] {
  const parts = buffer.toString('utf8').split('\0');
  const out: RawDiffCandidate[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = parts[i]!;
    const filePath = parts[i + 1]!;
    if (!header.startsWith(':') || filePath.length === 0) continue;
    const fields = header.slice(1).split(' ');
    const oldMode = fields[0];
    const newMode = fields[1];
    const baseOid = fields[2];
    const newOid = fields[3];
    const status = fields[4];
    if (!oldMode || !newMode || !baseOid || !newOid || !status) continue;
    if (
      status === 'M' &&
      oldMode === newMode &&
      REGULAR_FILE_MODES.has(newMode) &&
      NULL_OID.test(newOid)
    ) {
      out.push({ path: filePath, unhashedBaseOid: baseOid });
    } else {
      out.push({ path: filePath });
    }
  }
  return out;
}

/**
 * Shell-free git client rooted at `rushConfiguration.rushJsonFolder`.
 * Uses `--relative` so all returned paths are `/` relative to `rush.json`.
 */
export class Git {
  constructor(
    private readonly exec: ProcessRunner,
    readonly cwd: string,
  ) {}

  run(args: readonly string[], input?: Buffer): Buffer {
    const result = this.exec('git', args, { cwd: this.cwd, input });
    if (result.error) {
      throw new ImpactPluginError(
        `git could not run: ${result.error.message}`,
        ExitCode.RuntimeError,
      );
    }
    if (result.status !== 0) {
      const detail = result.stderr.toString('utf8').trim();
      throw new ImpactPluginError(
        `git ${subcommand(args)} failed (exit ${result.status ?? 'signal'})${detail ? `: ${detail}` : ''}`,
        ExitCode.RuntimeError,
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
      throw new ImpactPluginError(`${this.cwd} is not inside a git working tree.`, ExitCode.Usage);
    }
  }

  /** Staged additions, modifications, deletions, and type changes (renames decomposed). */
  stagedFiles(): string[] {
    const paths = splitNul(
      this.run([
        'diff',
        '--cached',
        '--name-only',
        '-z',
        '--relative',
        '--no-renames',
        '--no-ext-diff',
      ]),
    );
    return [...new Set(paths)].toSorted(compareOrdinal);
  }

  /** Committed changes between `mergeBase` and `HEAD` (renames decomposed into delete + add). */
  committedFiles(mergeBase: string): string[] {
    const paths = splitNul(
      this.run([
        'diff',
        '--name-only',
        '-z',
        '--relative',
        '--no-renames',
        '--no-ext-diff',
        mergeBase,
        'HEAD',
        '--',
      ]),
    );
    return [...new Set(paths)].toSorted(compareOrdinal);
  }

  /**
   * Working-tree + staged changes since `mergeBase`, plus untracked non-ignored files.
   * Uses `git diff-index` + `git hash-object` on regular-file stat-dirty candidates so
   * blobless partial clones never fetch historical blobs or segfault on older git.
   */
  workingTreeFiles(mergeBase: string): string[] {
    const candidates = parseRawDiffCandidates(
      this.run([
        ...ONE_STAT_THREAD,
        'diff-index',
        '--raw',
        '-z',
        '--relative',
        '--no-renames',
        '--no-ext-diff',
        mergeBase,
        '--',
      ]),
    );

    const changed = new Set<string>();
    const toHash: Array<{ path: string; baseOid: string }> = [];
    for (const candidate of candidates) {
      if (candidate.unhashedBaseOid === undefined) {
        changed.add(candidate.path);
      } else if (!isRegularFileOnDisk(this.cwd, candidate.path)) {
        // Replaced on disk by a missing entry, symlink, or folder: definitely changed.
        changed.add(candidate.path);
      } else {
        toHash.push({ path: candidate.path, baseOid: candidate.unhashedBaseOid });
      }
    }

    if (toHash.length > 0) {
      const oids = this.hashFiles(toHash.map((item) => item.path));
      for (let i = 0; i < toHash.length; i++) {
        if (oids[i] !== toHash[i]!.baseOid) {
          changed.add(toHash[i]!.path);
        }
      }
    }

    const untracked = splitNul(this.run(['ls-files', '-z', '--others', '--exclude-standard']));
    for (const file of untracked) changed.add(file);

    return [...changed].toSorted(compareOrdinal);
  }

  hashFiles(paths: readonly string[]): string[] {
    const oids: string[] = [];
    for (const chunk of chunkPaths(paths)) {
      oids.push(...splitLines(this.run(['hash-object', '--', ...chunk])));
    }
    if (oids.length !== paths.length) {
      throw new ImpactPluginError(
        `git hash-object returned ${oids.length} object id(s) for ${paths.length} file(s).`,
        ExitCode.RuntimeError,
      );
    }
    return oids;
  }

  mergeBase(
    explicit: string | undefined,
    rushDefaultRemoteBranch: string | undefined,
    fetch = false,
  ): { base: string; mergeBase: string; fetched?: FetchOutcome } {
    let base = explicit;
    if (!base) {
      const originHead = this.tryRun(['rev-parse', '--abbrev-ref', 'origin/HEAD']);
      if (originHead && originHead !== 'origin/HEAD') {
        base = originHead;
      } else if (
        rushDefaultRemoteBranch &&
        this.tryRun(['rev-parse', '--verify', '--quiet', rushDefaultRemoteBranch])
      ) {
        base = rushDefaultRemoteBranch;
      }
    }
    if (!base || base === 'origin/HEAD') {
      throw new ImpactPluginError(
        `No base ref for impact analysis. Pass --base <ref>, set "baseRef" in ${OPTIONS_FILE}, ` +
          'or run `git remote set-head origin --auto`.',
        ExitCode.Usage,
      );
    }

    let fetched: FetchOutcome | undefined;
    if (fetch) {
      const tracked = this.remoteBranchOf(base);
      if (!tracked) {
        throw new ImpactPluginError(
          `--fetch needs a remote-tracking base such as origin/main, and ${base} is not one. ` +
            'Pass --base <remote>/<branch>, or drop --fetch.',
          ExitCode.Usage,
        );
      }
      const error = this.fetchBranch(tracked);
      fetched = error === undefined ? tracked : { ...tracked, error };
    }

    const resolvedMergeBase = this.tryRun(['merge-base', 'HEAD', base]);
    if (!resolvedMergeBase) {
      throw new ImpactPluginError(
        `No merge base between HEAD and ${base}. If this is a shallow clone, fetch ` +
          'enough history (for example `fetch-depth: 0` in GitHub Actions).',
        ExitCode.Usage,
      );
    }
    return {
      base,
      mergeBase: resolvedMergeBase,
      ...(fetched === undefined ? {} : { fetched }),
    };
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
}
