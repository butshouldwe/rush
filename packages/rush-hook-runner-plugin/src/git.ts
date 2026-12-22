import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { OPTIONS_FILE } from './options.js';
import { compareOrdinal } from './order.js';
import {
  ExitCode,
  HookRunnerError,
  type HookGitSummary,
  type Io,
  type ProcessResult,
  type ProcessRunner,
} from './types.js';

const REGULAR_FILE_MODES = new Set(['100644', '100755']);
const ONE_STAT_THREAD = ['-c', 'core.preloadIndex=false'] as const;
const NULL_OID = /^0+$/;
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

function subcommand(args: readonly string[]): string {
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

export class Git {
  constructor(
    private readonly exec: ProcessRunner,
    readonly cwd: string,
  ) {}

  run(args: readonly string[], input?: Buffer): Buffer {
    const result = this.exec('git', args, { cwd: this.cwd, input });
    if (result.error) {
      throw new HookRunnerError(`git could not run: ${result.error.message}`, ExitCode.StepFailed);
    }
    if (result.status !== 0) {
      const detail = result.stderr.toString('utf8').trim();
      throw new HookRunnerError(
        `git ${subcommand(args)} failed (exit ${result.status ?? 'signal'})${detail ? `: ${detail}` : ''}`,
        ExitCode.StepFailed,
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
      throw new HookRunnerError(`${this.cwd} is not inside a git working tree.`, ExitCode.Usage);
    }
  }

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

  changedFiles(mergeBase: string): string[] {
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
      throw new HookRunnerError(
        `git hash-object returned ${oids.length} object id(s) for ${paths.length} file(s).`,
        ExitCode.StepFailed,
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
      throw new HookRunnerError(
        `No base ref for changed-file predicate. Pass --base <ref>, set "baseRef" in ${OPTIONS_FILE}, ` +
          'or run `git remote set-head origin --auto`.',
        ExitCode.Usage,
      );
    }

    let fetched: FetchOutcome | undefined;
    if (fetch) {
      const tracked = this.remoteBranchOf(base);
      if (!tracked) {
        throw new HookRunnerError(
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
      throw new HookRunnerError(
        `No merge base between HEAD and ${base}. If this is a shallow clone, fetch enough history.`,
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

/**
 * Memoizes `stagedFiles` and `changedFiles` across every step of a hook run so
 * git is queried at most once per scope (unless a mutating step opts in to
 * `refreshGitAfter: true`).
 */
export class SharedGitContext {
  private stagedCache: readonly string[] | undefined;
  private changedCache: readonly string[] | undefined;
  private resolvedBase: { base: string; mergeBase: string; fetched?: FetchOutcome } | undefined;
  private checkedWorkTree = false;
  private fetchedOnce = false;

  constructor(
    private readonly git: Git,
    private readonly explicitBase: string | undefined,
    private readonly rushDefaultRemoteBranch: string | undefined,
    private readonly fetchRequested: boolean,
    private readonly io: Io,
    private readonly logPrefix: string,
  ) {}

  private ensureWorkTree(): void {
    if (!this.checkedWorkTree) {
      this.git.assertWorkTree();
      this.checkedWorkTree = true;
    }
  }

  stagedFiles(): readonly string[] {
    if (this.stagedCache === undefined) {
      this.ensureWorkTree();
      this.stagedCache = this.git.stagedFiles();
    }
    return this.stagedCache;
  }

  private ensureBase(): { base: string; mergeBase: string; fetched?: FetchOutcome } {
    if (this.resolvedBase === undefined) {
      this.ensureWorkTree();
      const shouldFetch = this.fetchRequested && !this.fetchedOnce;
      const resolved = this.git.mergeBase(
        this.explicitBase,
        this.rushDefaultRemoteBranch,
        shouldFetch,
      );
      this.fetchedOnce = true;
      if (resolved.fetched?.error !== undefined) {
        this.io.err(
          `${this.logPrefix}: warning: could not fetch ${resolved.fetched.remote}/${resolved.fetched.branch} ` +
            `(${resolved.fetched.error}); using local ${resolved.base}.`,
        );
      }
      this.resolvedBase = resolved;
    }
    return this.resolvedBase;
  }

  changedFiles(): readonly string[] {
    if (this.changedCache === undefined) {
      const { mergeBase } = this.ensureBase();
      this.changedCache = this.git.changedFiles(mergeBase);
    }
    return this.changedCache;
  }

  baseInfo(): { base?: string; mergeBase?: string } {
    return {
      ...(this.resolvedBase?.base === undefined ? {} : { base: this.resolvedBase.base }),
      ...(this.resolvedBase?.mergeBase === undefined
        ? {}
        : { mergeBase: this.resolvedBase.mergeBase }),
    };
  }

  invalidate(): void {
    this.stagedCache = undefined;
    this.changedCache = undefined;
  }

  summary(): HookGitSummary {
    return {
      queriedStaged: this.stagedCache !== undefined,
      stagedFileCount: this.stagedCache?.length ?? 0,
      queriedChanged: this.changedCache !== undefined,
      changedFileCount: this.changedCache?.length ?? 0,
      ...(this.resolvedBase?.base === undefined ? {} : { baseRef: this.resolvedBase.base }),
      ...(this.resolvedBase?.mergeBase === undefined
        ? {}
        : { mergeBase: this.resolvedBase.mergeBase }),
      ...(this.resolvedBase?.fetched === undefined ? {} : { fetched: this.resolvedBase.fetched }),
    };
  }
}
