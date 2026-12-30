import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type * as Fallow from 'fallow/types';
import { PROJECT_PASS_FILTER_ARGS } from './categories.js';
import { FallowRushError } from './errors.js';
import { compareOrdinal } from './order.js';
import { fallowBin, fallowVersion } from './fallowBin.js';
import { parseConcurrency, resolveNativeEngine, type NativeEngine } from './engine.js';
import {
  aggregateFindings,
  buildRollup,
  introducedCounts,
  projectPassNeedsRootFiles,
} from './rollup.js';
import {
  CONFIG_PATH_ARGS,
  RESOLVED_CONFIG_ARGS,
  repoConfigPath,
  resolvedFramework,
  writeRootPassConfig,
} from './rootPassConfig.js';
import {
  fallowAuditOutputSchema,
  fallowCombinedOutputSchema,
  fallowDeadCodeOutputSchema,
  fallowErrorOutputSchema,
  fallowProjectInfoFilesSchema,
} from './schemas.js';
import type {
  BaseComparison,
  BaseScope,
  FallowAuditOutput,
  FallowCheckSection,
  FallowCombinedOutput,
  FallowDeadCodeOutput,
  FallowEnvelope,
  FallowErrorOutput,
  FallowSkippedAnalysis,
  Rollup,
  RushProject,
  RushRepo,
  WorkspaceDiagnosticEntry,
} from './types.js';

/** spawnSync stdout cap. fallow JSON is KBs on small repos, MBs on huge ones;
 * 128 MiB keeps a pathological monorepo from truncating mid-document. */
const MAX_BUFFER = 128 * 1024 * 1024;

export interface ScanOptions {
  changedSince?: string;
  /**
   * Introduced-only run: report only the findings the working tree adds
   * relative to the merge base of this ref and HEAD. Every pass becomes a
   * `fallow audit` against that commit; findings the base already had are
   * counted as inherited. Cannot be combined with `changedSince`.
   */
  base?: string;
  /** Narrow to these Rush package names. */
  projects?: string[];
}

/** Injectable process runner (defaults to {@link runProcess}); unit tests
 * drive the two-pass orchestration without spawning real fallow binaries. */
export interface ProcessResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
  /** Set when the child was killed by a signal (status is then null). */
  signal?: NodeJS.Signals | null;
  /** Set when the runner killed the child at its deadline. */
  timedOutAfterMs?: number;
  /** Set when the runner killed the child because its process tree stopped making progress
   * for this long ({@link RunWatch}). */
  stalledAfterMs?: number;
}

export type ProcessRunner = (bin: string, args: string[], cwd: string) => ProcessResult;

/** The pooled scan's runner: like {@link ProcessRunner}, but asynchronous
 * and bounded by `timeoutMs`, after which the child is killed. */
export type AsyncProcessRunner = (
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  watch?: RunWatch,
) => Promise<ProcessResult>;

/**
 * Kill a run whose process tree stops making progress, instead of waiting out its deadline.
 *
 * A mitigation, not a fix: a fallow pass can deadlock on macOS with its worker blocked in a read
 * that no process will ever answer, beside an idle `git cat-file --batch` child. It then sits at
 * zero CPU until the pass timeout. The tree counts as stalled only when, for all of `stallMs`, no
 * process in it (fallow and every process it started) gained CPU time, none started or exited,
 * and none was running or waiting on a device. A pass that is slow but alive does one of those.
 *
 * One idle wait is not a stall: fallow holds {@link FALLOW_WORKTREE_LOCK} with a blocking lock
 * while it adds or removes a `--base` worktree, so a pass can sit at zero CPU behind the passes
 * that hold it. A tree with that file open is never judged stalled; the deadline still bounds it.
 * When the process table or the tree's open files cannot be read, nothing is killed.
 */
export interface RunWatch {
  stallMs: number;
  /** How often to look. Default: a tenth of `stallMs`, between 250 ms and 10 s. */
  pollMs?: number;
  /** Reads the process table. Default: `ps`. */
  usage?: UsageLister;
  /** Reads the files a tree has open. Default: `/proc` on Linux, `lsof` elsewhere. */
  openFiles?: OpenFileLister;
}

/**
 * The lock file, in the repository's git common directory, that fallow opens and then locks,
 * waiting, around each `git worktree add` and `remove` of a `--base` run. It stays open until the
 * lock is released, so a process with it open is waiting for the lock or holding it.
 */
export const FALLOW_WORKTREE_LOCK = 'fallow-worktrees.lock';

/** The paths of the files that `pids` have open, or undefined when they cannot be read. */
export type OpenFileLister = (pids: number[]) => string[] | undefined;

/** {@link OpenFileLister} from `/proc` on Linux, and from `lsof` elsewhere. A process that has
 * exited by the time it is read has no open files. */
export function listOpenFiles(pids: number[]): string[] | undefined {
  if (process.platform === 'linux') {
    const files: string[] = [];
    for (const pid of pids) {
      let fds: string[];
      try {
        fds = fs.readdirSync(`/proc/${pid}/fd`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return undefined;
      }
      for (const fd of fds) {
        try {
          files.push(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
        } catch {
          // The descriptor closed between the listing and the read.
        }
      }
    }
    return files;
  }
  // -F n prints each file's name on a line of its own, after an `n`. lsof exits 1 when one of the
  // pids has gone, and still lists the others.
  const result = spawnSync('lsof', ['-n', '-P', '-w', '-F', 'n', '-p', pids.join(',')], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) return undefined;
  return result.stdout
    .split('\n')
    .filter((line) => line.startsWith('n'))
    .map((line) => line.slice(1));
}

/** Whether any of `pids` has {@link FALLOW_WORKTREE_LOCK} open; undefined when that cannot be read. */
export function waitsOnFallowLock(
  pids: number[],
  list: OpenFileLister = listOpenFiles,
): boolean | undefined {
  const files = list(pids);
  return files?.some((file) => path.basename(file) === FALLOW_WORKTREE_LOCK);
}

function runProcess(bin: string, args: string[], cwd: string): ProcessResult {
  const result = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    env: process.env,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
    signal: result.signal,
  };
}

/** Keep at most this much of a child's stderr; it only appears in error messages. */
const MAX_STDERR = 1024 * 1024;

/** One row of the process table. */
export interface ProcessEntry {
  pid: number;
  ppid: number;
}

/** Reads the whole process table, or returns undefined when it cannot. */
export type ProcessLister = () => ProcessEntry[] | undefined;

/** Parse the output of `ps -A -o pid= -o ppid=`: one process per line, its pid
 * and its parent's pid. A line that is not two integers is skipped. */
export function parseProcessTable(text: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) entries.push({ pid: Number(match[1]), ppid: Number(match[2]) });
  }
  return entries;
}

/** The default {@link ProcessLister} (POSIX). `-A` selects every process and
 * `pid=` / `ppid=` empty the column headers, so `ps` prints no header line;
 * macOS and procps-ng `ps` read these flags the same way. */
function listProcesses(): ProcessEntry[] | undefined {
  const result = spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return undefined;
  return parseProcessTable(result.stdout);
}

/** Every descendant of `rootPid` in one snapshot of the process table, parents
 * before their children. Empty when the table cannot be read. */
export function descendantPids(rootPid: number, list: ProcessLister = listProcesses): number[] {
  const children = new Map<number, number[]>();
  for (const { pid, ppid } of list() ?? []) {
    const siblings = children.get(ppid);
    if (siblings) siblings.push(pid);
    else children.set(ppid, [pid]);
  }
  const found: number[] = [];
  const seen = new Set([rootPid]);
  let generation = [rootPid];
  while (generation.length > 0) {
    const next = generation
      .flatMap((parent) => children.get(parent) ?? [])
      .filter((pid) => !seen.has(pid));
    for (const pid of next) seen.add(pid);
    found.push(...next);
    generation = next;
  }
  return found;
}

/** One process's state and CPU time, from `ps`. */
export interface ProcessUsage extends ProcessEntry {
  /** `ps`'s state. Its first letter is R (running), S or I (sleeping), D or U (waiting on a
   * device), T (stopped) or Z (exited, not yet reaped). */
  state: string;
  /** CPU time used so far, user and system, in seconds. */
  cpuSeconds: number;
}

/** Reads every process's state and CPU time, or returns undefined when it cannot. */
export type UsageLister = () => ProcessUsage[] | undefined;

/** Asynchronous non-blocking process-table reader used by the shared pool monitor. */
export type AsyncUsageLister = () =>
  | Promise<ProcessUsage[] | undefined>
  | ProcessUsage[]
  | undefined;

/** `ps`'s CPU time in seconds: `[DD-]HH:MM:SS` from procps-ng, `MMM:SS.cc` from macOS. */
export function parseCpuTime(text: string): number | undefined {
  const match = /^(?:(\d+)-)?(\d+(?::\d+)*(?:\.\d+)?)$/.exec(text.trim());
  if (!match) return undefined;
  const days = match[1] === undefined ? 0 : Number(match[1]);
  const clock = match[2]!.split(':').reduce((total, field) => total * 60 + Number(field), 0);
  return days * 86_400 + clock;
}

/** Parse one `/proc/<pid>/stat` record on Linux (`(<comm>)` may contain spaces or parentheses). */
export function parseLinuxProcStat(statLine: string, clkTck = 100): ProcessUsage | undefined {
  const open = statLine.indexOf('(');
  const close = statLine.lastIndexOf(')');
  if (open <= 0 || close <= open || close + 2 >= statLine.length) return undefined;
  const pid = Number(statLine.slice(0, open).trim());
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const fields = statLine
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const state = fields[0];
  const ppid = Number(fields[1]);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (
    !state ||
    !Number.isInteger(ppid) ||
    ppid < 0 ||
    !Number.isFinite(utime) ||
    !Number.isFinite(stime)
  ) {
    return undefined;
  }
  return { pid, ppid, state, cpuSeconds: (utime + stime) / clkTck };
}

/** Parse the output of `ps -A -o pid= -o ppid= -o state= -o time=`. A line that does not have
 * those four columns is skipped. */
export function parseProcessUsage(text: string): ProcessUsage[] {
  const entries: ProcessUsage[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/.exec(line);
    const cpuSeconds = match ? parseCpuTime(match[4]!) : undefined;
    if (match && cpuSeconds !== undefined) {
      entries.push({ pid: Number(match[1]), ppid: Number(match[2]), state: match[3]!, cpuSeconds });
    }
  }
  return entries;
}

/** The default synchronous {@link UsageLister} (POSIX), kept for synchronous callers of {@link treeActivity}. */
function listUsage(): ProcessUsage[] | undefined {
  const result = spawnSync(
    'ps',
    ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'state=', '-o', 'time='],
    {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0) return undefined;
  return parseProcessUsage(result.stdout);
}

function listUsageViaPsAsync(): Promise<ProcessUsage[] | undefined> {
  return new Promise((resolve) => {
    execFile(
      'ps',
      ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'state=', '-o', 'time='],
      { encoding: 'utf8', timeout: 5_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(undefined);
          return;
        }
        resolve(parseProcessUsage(stdout));
      },
    );
  });
}

/** Non-blocking process-table snapshot: reads `/proc` asynchronously on Linux, else async `ps`. */
export async function listUsageAsync(): Promise<ProcessUsage[] | undefined> {
  if (process.platform === 'linux') {
    try {
      const names = await fs.promises.readdir('/proc');
      const pids = names.filter((name) => /^\d+$/.test(name));
      const stats = await Promise.all(
        pids.map(async (pid) => {
          try {
            return parseLinuxProcStat(await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8'));
          } catch {
            return undefined;
          }
        }),
      );
      const entries = stats.filter((entry): entry is ProcessUsage => entry !== undefined);
      if (entries.length > 0) return entries;
    } catch {
      // Fall back to async ps if /proc is unavailable.
    }
  }
  return listUsageViaPsAsync();
}

/** Indexed snapshot of one process-table read, shared across all active pooled workers. */
export interface ProcessSnapshot {
  readonly byPid: ReadonlyMap<number, ProcessUsage>;
  readonly children: ReadonlyMap<number, readonly number[]>;
}

export function buildProcessSnapshot(table: readonly ProcessUsage[]): ProcessSnapshot {
  const byPid = new Map<number, ProcessUsage>();
  const children = new Map<number, number[]>();
  for (const entry of table) {
    byPid.set(entry.pid, entry);
    const list = children.get(entry.ppid);
    if (list) list.push(entry.pid);
    else children.set(entry.ppid, [entry.pid]);
  }
  return { byPid, children };
}

/** What a process tree is doing at one moment. */
export interface TreeActivity {
  /** Its live processes. */
  pids: number[];
  /** Its live processes and their CPU time: equal fingerprints mean no process started, exited
   * or used CPU in between, to `ps`'s precision. */
  fingerprint: string;
  /** Whether any of them is running or waiting on a device. */
  busy: boolean;
}

export function treeActivityFromSnapshot(
  snapshot: ProcessSnapshot,
  rootPid: number,
): TreeActivity | undefined {
  const root = snapshot.byPid.get(rootPid);
  if (!root) return undefined;
  const seen = new Set<number>([rootPid]);
  const treePids: number[] = [rootPid];
  let cursor = 0;
  while (cursor < treePids.length) {
    const parent = treePids[cursor++]!;
    for (const childPid of snapshot.children.get(parent) ?? []) {
      if (!seen.has(childPid)) {
        seen.add(childPid);
        treePids.push(childPid);
      }
    }
  }
  const live: ProcessUsage[] = [];
  for (const pid of treePids) {
    const entry = snapshot.byPid.get(pid);
    if (entry && !entry.state.startsWith('Z')) live.push(entry);
  }
  return {
    pids: live.map((entry) => entry.pid),
    fingerprint: live
      .map((entry) => `${entry.pid}:${entry.cpuSeconds}`)
      .toSorted()
      .join(' '),
    busy: live.some((entry) => /^[RDU]/.test(entry.state)),
  };
}

/** The activity of `rootPid` and every process it started, from one snapshot of the process
 * table. Exited processes not yet reaped are left out. Undefined when the table cannot be read or
 * has no `rootPid`. */
export function treeActivity(
  rootPid: number,
  list: UsageLister = listUsage,
): TreeActivity | undefined {
  const table = list();
  if (!table) return undefined;
  return treeActivityFromSnapshot(buildProcessSnapshot(table), rootPid);
}

/**
 * Judges a tree from successive samples: how long it has looked the same, with nothing running or
 * waiting on a device. A busy sample, a changed one, or one that could not be read is progress,
 * and answers 0.
 */
export function stallTracker(): (activity: TreeActivity | undefined, now: number) => number {
  let last: string | undefined;
  let quietSince = 0;
  return (activity, now) => {
    if (activity === undefined || activity.busy || activity.fingerprint !== last) {
      last = activity?.busy ? undefined : activity?.fingerprint;
      quietSince = now;
      return 0;
    }
    return now - quietSince;
  };
}

/**
 * Kill `child` and every process it started. `child.kill()` alone stops only
 * the child: fallow's own children, such as a `git worktree add` building a
 * `--base` snapshot, would keep running after the scan has failed.
 *
 * The child stays in this process's group, so a Ctrl-C at the terminal still
 * reaches the whole tree. The tree is therefore found from the process table:
 * the child is stopped, so it cannot start another process; its descendants
 * are listed while their parent links still lead to it; then the child and
 * each descendant get SIGKILL. A descendant that exited after the listing is
 * skipped. On Windows, `taskkill /T /F` walks the tree from the live child.
 */
export function killProcessTree(child: ChildProcess, list: ProcessLister = listProcesses): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    // taskkill ships in System32; start it from there by its full path.
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    const result = spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 10_000,
    });
    if (result.status !== 0) child.kill('SIGKILL');
    return;
  }
  sendSignal(pid, 'SIGSTOP');
  const descendants = descendantPids(pid, list);
  child.kill('SIGKILL');
  for (const descendant of descendants) sendSignal(descendant, 'SIGKILL');
}

/** Send `sig` to `pid`. A process that is gone (ESRCH), or that is no longer
 * one of ours (EPERM), is left alone. */
function sendSignal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // Gone since the listing, or not ours: nothing to stop.
  }
}

export function defaultPollMs(stallMs: number): number {
  return Math.min(10_000, Math.max(250, Math.floor(stallMs / 10)));
}

export interface ProcessMonitor {
  register(entry: {
    pid: number;
    stallMs: number;
    openFiles?: OpenFileLister;
    onStall: () => void;
  }): () => void;
}

interface MonitoredEntry {
  readonly id: number;
  readonly pid: number;
  readonly stallMs: number;
  readonly openFiles: OpenFileLister;
  readonly quietFor: ReturnType<typeof stallTracker>;
  readonly onStall: () => void;
}

/**
 * One shared process-table monitor across concurrent workers: snapshots the process table once
 * per `pollMs` asynchronously instead of spawning `concurrency` synchronous `ps -A` calls on the
 * Node event loop.
 */
export function createProcessMonitor(options: {
  pollMs: number;
  usage?: AsyncUsageLister;
  onEmpty?: () => void;
}): ProcessMonitor {
  const entries = new Map<number, MonitoredEntry>();
  const usage = options.usage ?? listUsageAsync;
  let nextId = 1;
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight = false;

  const stopIfEmpty = (): void => {
    if (entries.size > 0) return;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    options.onEmpty?.();
  };

  const tick = async (): Promise<void> => {
    if (inFlight || entries.size === 0) return;
    inFlight = true;
    try {
      const table = await usage();
      if (entries.size === 0) return;
      const now = Date.now();
      const snapshot = table ? buildProcessSnapshot(table) : undefined;
      for (const entry of Array.from(entries.values())) {
        if (!entries.has(entry.id)) continue;
        const activity = snapshot ? treeActivityFromSnapshot(snapshot, entry.pid) : undefined;
        if (entry.quietFor(activity, now) < entry.stallMs || !activity) continue;
        // Waiting for fallow's worktree lock, or holding it: not a stall. Unreadable: not judged.
        if (waitsOnFallowLock(activity.pids, entry.openFiles) !== false) continue;
        entries.delete(entry.id);
        entry.onStall();
      }
    } finally {
      inFlight = false;
      stopIfEmpty();
    }
  };

  return {
    register({ pid, stallMs, openFiles = listOpenFiles, onStall }) {
      const id = nextId++;
      entries.set(id, {
        id,
        pid,
        stallMs,
        openFiles,
        quietFor: stallTracker(),
        onStall,
      });
      if (timer === undefined) {
        timer = setInterval(() => {
          void tick();
        }, options.pollMs);
      }
      return () => {
        entries.delete(id);
        stopIfEmpty();
      };
    },
  };
}

const sharedMonitors = new WeakMap<AsyncUsageLister, Map<number, ProcessMonitor>>();

function acquireSharedMonitor(usage: AsyncUsageLister, pollMs: number): ProcessMonitor {
  let byPoll = sharedMonitors.get(usage);
  if (!byPoll) {
    byPoll = new Map();
    sharedMonitors.set(usage, byPoll);
  }
  let monitor = byPoll.get(pollMs);
  if (!monitor) {
    monitor = createProcessMonitor({
      pollMs,
      usage,
      onEmpty: () => {
        byPoll?.delete(pollMs);
      },
    });
    byPoll.set(pollMs, monitor);
  }
  return monitor;
}

/** The default {@link AsyncProcessRunner}: spawn the binary directly, collect
 * stdout up to {@link MAX_BUFFER}, and at its deadline, or once `watch` finds
 * it stalled, kill the child and every process it started
 * ({@link killProcessTree}). Concurrent runs sharing a poll interval and usage
 * reader multiplex onto one shared {@link ProcessMonitor}. */
export function runProcessAsync(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  watch?: RunWatch,
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let overflow = false;
    let timedOut = false;
    let spawnError: Error | undefined;
    let killed = false;
    const kill = (): void => {
      if (killed) return;
      killed = true;
      killProcessTree(child);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    let stalled = false;
    const pid = child.pid;
    let unregisterWatch: (() => void) | undefined;
    if (watch && pid !== undefined && process.platform !== 'win32') {
      const pollMs = watch.pollMs ?? defaultPollMs(watch.stallMs);
      const monitor = acquireSharedMonitor(watch.usage ?? listUsageAsync, pollMs);
      unregisterWatch = monitor.register({
        pid,
        stallMs: watch.stallMs,
        openFiles: watch.openFiles,
        onStall: () => {
          if (killed) return;
          stalled = true;
          kill();
        },
      });
    }
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_BUFFER) {
        overflow = true;
        kill();
      } else {
        stdout.push(chunk);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes < MAX_STDERR) stderr.push(chunk);
      stderrBytes += chunk.length;
    });
    child.on('error', (error) => {
      spawnError = error;
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      unregisterWatch?.();
      resolve({
        status,
        signal,
        stdout: overflow ? '' : Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        error:
          spawnError ??
          (overflow ? new Error(`its output exceeded ${MAX_BUFFER} bytes`) : undefined),
        ...(timedOut ? { timedOutAfterMs: timeoutMs } : {}),
        ...(stalled && watch ? { stalledAfterMs: watch.stallMs } : {}),
      });
    });
  });
}

function clip(text: string, max = 400): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

/** fallow's `--format json` failure document, per its output contract. */
function isErrorDocument(
  value: Record<string, unknown>,
): value is Record<string, unknown> & FallowErrorOutput {
  return value.error === true;
}

/**
 * The schema version of each report kind and section this build reads.
 * `satisfies` ties the numbers to fallow/types, so an engine bump that changes
 * a version fails to compile here, and a report from a different engine fails
 * at run time.
 */
export const SCHEMA_VERSIONS = {
  combined: 1 satisfies Fallow.CombinedSchemaVersion,
  'dead-code': 1 satisfies Fallow.CheckSchemaVersion,
  architecture: 1 satisfies Fallow.ArchitectureSchemaVersion,
  audit: 1 satisfies Fallow.AuditSchemaVersion,
} as const;

type ReportKind = 'combined' | 'dead-code' | 'audit';

/** Every fallow JSON call ends with these: one JSON document on stdout, no
 * progress output. */
const JSON_ARGS = ['--format', 'json', '--quiet'];

/** Analysis collection passes add `--report-only` so bare `fallow`, `dead-code`,
 * and `audit` emit their full report and gate verdicts without exiting 1 on
 * findings prematurely; invalid configs and unapplied comparisons still exit 2. */
export const REPORT_ONLY_ARGS: readonly string[] = ['--report-only'];

/** Run fallow through its Node launcher (the serial path), and interpret the
 * result with {@link interpretFallowResult}. */
function runFallowJson(
  exec: ProcessRunner,
  args: string[],
  cwd: string,
  kind: ReportKind | undefined,
): Record<string, unknown> {
  // fallow's own bin is a `#!/usr/bin/env node` launcher script (not a native
  // binary — see fallowBin.ts). Shebangs are a POSIX mechanism; spawning the
  // script directly with shell:false fails on Windows. Launching it through
  // this process's own node (process.execPath) works identically on every
  // platform and needs no shell.
  const result = exec(process.execPath, [fallowBin(), ...args, ...JSON_ARGS], cwd);
  return interpretFallowResult(result, args, cwd, kind);
}

function hasUnappliedRequest(document: Record<string, unknown>): boolean {
  const outcomes = document.request_outcomes;
  if (typeof outcomes !== 'object' || outcomes === null || Array.isArray(outcomes)) return false;
  return Object.values(outcomes as Record<string, unknown>).some(
    (outcome) =>
      typeof outcome === 'object' &&
      outcome !== null &&
      (outcome as { status?: unknown }).status !== 'applied',
  );
}

/**
 * Return fallow's JSON document, or throw. A result is accepted only when the
 * run finished in time, printed a JSON object that is not fallow's error
 * document, exited 0 or 1 (or exited 2 with a structured unapplied-request /
 * skipped-snapshot report that the caller turns into FALLOW_RUSH_REF_NOT_APPLIED),
 * and, when `kind` is given, is that kind of report at the schema version this
 * build reads.
 */
function interpretFallowResult(
  result: ProcessResult,
  args: string[],
  cwd: string,
  kind: ReportKind | undefined,
): Record<string, unknown> {
  const what = `fallow ${args.join(' ')}`.trim();
  if (result.timedOutAfterMs !== undefined) {
    throw new FallowRushError(
      'FALLOW_RUSH_TIMEOUT',
      `${what} did not finish within ${result.timedOutAfterMs / 1000} s in ${cwd} and was killed. ` +
        'Raise --pass-timeout if this repository needs longer.',
    );
  }
  if (result.stalledAfterMs !== undefined) {
    throw new FallowRushError(
      'FALLOW_RUSH_TIMEOUT',
      `${what} stopped making progress in ${cwd} twice: each time, for ${result.stalledAfterMs / 1000} s, ` +
        'no process in its tree used CPU and none was running, so it was killed. ' +
        'Raise --stall-timeout if this repository has passes that wait that long, or set it to 0.',
    );
  }
  if (result.error) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} could not run in ${cwd}: ${result.error.message}`,
      { cause: result.error },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    parsed = undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} produced no JSON (exit ${String(result.status)}) in ${cwd}: ${clip(result.stderr)}`,
    );
  }
  const document = parsed as Record<string, unknown>;
  if (isErrorDocument(document)) {
    const validated = fallowErrorOutputSchema.safeParse(document);
    const errDoc = validated.success ? validated.data : document;
    const code = typeof errDoc.code === 'string' ? ` [${errDoc.code}]` : '';
    const help = typeof errDoc.help === 'string' ? ` ${errDoc.help}` : '';
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} failed in ${cwd} (exit ${String(errDoc.exit_code ?? result.status)})${code}: ` +
        `${String(errDoc.message)}${help}`,
    );
  }
  const deferredRefFailure =
    result.status === 2 &&
    (hasUnappliedRequest(document) ||
      (kind === 'audit' && document.kind === 'audit' && document.base_snapshot_skipped === true));
  if (result.status !== 0 && result.status !== 1 && !deferredRefFailure) {
    const how =
      result.status === null
        ? `was killed${result.signal ? ` by ${result.signal}` : ''}`
        : `exited ${result.status}`;
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} ${how} in ${cwd}; only exit codes 0 and 1 carry a result. ${clip(result.stderr)}`,
    );
  }
  if (kind !== undefined && document.kind !== kind) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} returned a ${JSON.stringify(document.kind ?? null)} document in ${cwd}; expected "${kind}"`,
    );
  }
  if (kind !== undefined && document.schema_version !== SCHEMA_VERSIONS[kind]) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} returned a "${kind}" report at schema_version ` +
        `${JSON.stringify(document.schema_version ?? null)} in ${cwd}; this build reads ` +
        `${SCHEMA_VERSIONS[kind]}. Check that the installed fallow matches the version this plugin pins.`,
    );
  }
  return document;
}

/**
 * fallow reports in `request_outcomes` what it did with each request, and
 * keeps going when it cannot apply one: an unknown `--changed-since` ref (or
 * a shallow clone) makes it analyse everything (exiting 2 in fallow 4). A
 * report labelled with the ref would then claim a scope it does not have, so
 * refuse it.
 */
function assertRequestsApplied(
  document: FallowEnvelope,
  changedSince: string | undefined,
  where: string,
): void {
  const outcomes = document.request_outcomes ?? {};
  for (const [name, outcome] of Object.entries(outcomes)) {
    if (outcome.status === 'applied') continue;
    const reason = outcome.reason ? ` (${outcome.reason})` : '';
    const says = outcome.message ? ` fallow: ${outcome.message}` : '';
    if (name === 'changed-since') {
      throw new FallowRushError(
        'FALLOW_RUSH_REF_NOT_APPLIED',
        `--changed-since ${JSON.stringify(outcome.requested)} was not applied${reason}, so the ${where} ` +
          'analysed the whole repository, not the files changed since that ref. No report was written. ' +
          `Fetch the ref (a shallow clone needs full history) or drop --changed-since.${says}`,
      );
    }
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the ${where} did not apply the "${name}" request${reason}.${says}`,
    );
  }
  if (changedSince !== undefined && outcomes['changed-since'] === undefined) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the ${where} did not report whether --changed-since was applied, so the scope of its result is unknown`,
    );
  }
}

function assertNotSkipped(
  skipped: FallowSkippedAnalysis[] | undefined,
  required: ReadonlyArray<'dead-code' | 'architecture'>,
  where: string,
): void {
  if (!Array.isArray(skipped)) return;
  for (const name of required) {
    const found = skipped.find((entry) => entry?.analysis === name);
    if (found) {
      const via = found.config_key
        ? ` (${found.reason}: ${found.config_key})`
        : ` (${found.reason})`;
      throw new FallowRushError(
        'FALLOW_RUSH_ENGINE_ERROR',
        `the ${where} skipped the ${name} analysis${via}, so it has nothing to attribute`,
      );
    }
  }
}

function assertSectionSchema(
  section: unknown,
  sectionKind: 'dead-code' | 'architecture',
  where: string,
): asserts section is FallowCheckSection {
  const expected = SCHEMA_VERSIONS[sectionKind];
  const actual =
    typeof section === 'object' && section !== null
      ? (section as { schema_version?: unknown }).schema_version
      : undefined;
  if (typeof section !== 'object' || section === null || actual !== expected) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the ${where} returned a ${sectionKind} section at schema_version ` +
        `${JSON.stringify(actual ?? null)}; this build reads ${expected}. ` +
        'Check that the installed fallow matches the version this plugin pins.',
    );
  }
}

/**
 * What every pass of one scan asks fallow for: a report (optionally scoped
 * with `--changed-since`), or for an introduced-only run, an audit of the
 * change against `base.mergeBase`.
 */
interface PassPlan {
  changedSince: string | undefined;
  base: BaseComparison | undefined;
  /** A run narrowed with `--project` (and not `--base`): the root pass runs dead-code and architecture only. */
  deadCodeOnly: boolean;
}

/**
 * The audit arguments of an introduced-only pass. `--gate new-only` is
 * passed even though it is fallow's default, because a repository config can
 * set `audit.gate: "all"`, and fallow then compares nothing against the base.
 */
function auditArgs(mergeBase: string, onlyAnalyses: string): string[] {
  return [
    'audit',
    '--base',
    mergeBase,
    '--gate',
    'new-only',
    '--only-analyses',
    onlyAnalyses,
    ...REPORT_ONLY_ARGS,
  ];
}

/**
 * What a narrowed root pass asks fallow for. Duplication and health are monorepo-wide and attributed to no
 * project, and health is most of a cold root pass's cost: its hotspots, targets and change coupling read the git
 * history. A narrowed run reports on its projects, so it leaves both out, as an introduced-only run does, while
 * keeping both `dead-code` and `architecture` (cycles and boundaries) over the whole repo.
 */
export const DEAD_CODE_ONLY_ARGS: readonly string[] = ['--only-analyses', 'dead-code,architecture'];

function rootPassArgs(plan: PassPlan): string[] {
  if (plan.base) return auditArgs(plan.base.mergeBase, 'dead-code,architecture');
  return [
    ...(plan.deadCodeOnly ? DEAD_CODE_ONLY_ARGS : []),
    ...(plan.changedSince ? ['--changed-since', plan.changedSince] : []),
    ...REPORT_ONLY_ARGS,
  ];
}

function rootPassKind(plan: PassPlan): ReportKind {
  return plan.base ? 'audit' : 'combined';
}

/**
 * Read an introduced-only pass's audit document and return its merged
 * dead-code + architecture findings section (empty when no file changed). It
 * must have compared against the merge base it was given, with the new-only
 * gate and a base snapshot, and fallow's own introduced and inherited counts
 * must match its entries.
 */
function checkAuditPass(
  document: Record<string, unknown>,
  mergeBase: string,
  where: string,
  requireArchitecture: boolean,
): FallowDeadCodeOutput {
  const audit = document as unknown as FallowAuditOutput;
  if (audit.base_ref !== mergeBase) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the ${where} compared against ${JSON.stringify(audit.base_ref ?? null)}, not the merge base ` +
        `${mergeBase} it was given`,
    );
  }
  if (audit.base_snapshot_skipped === true) {
    throw new FallowRushError(
      'FALLOW_RUSH_REF_NOT_APPLIED',
      `the ${where} skipped its base snapshot at ${mergeBase}, so it could not tell the findings this ` +
        'change introduced from the ones the base already had. No report was written.',
    );
  }
  const gate = audit.attribution?.gate;
  if (gate !== 'new-only') {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the ${where} gated ${JSON.stringify(gate ?? null)} instead of "new-only", so its findings ` +
        'were not compared with the base',
    );
  }
  if (audit.summary?.dead_code_skipped === true) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the ${where} skipped the dead-code analysis, so it has nothing to attribute`,
    );
  }
  assertNotSkipped(
    audit.skipped,
    requireArchitecture ? ['dead-code', 'architecture'] : ['dead-code'],
    where,
  );
  const deadCode = audit.dead_code;
  const architecture = audit.architecture;
  if (deadCode === undefined || deadCode === null) {
    if (audit.changed_files_count === 0) {
      const validatedEmpty = fallowAuditOutputSchema.safeParse(document);
      if (!validatedEmpty.success) {
        throw new FallowRushError(
          'FALLOW_RUSH_ENGINE_ERROR',
          `the ${where} returned an invalid audit document: ${validatedEmpty.error.issues[0]?.message ?? 'invalid schema'}`,
        );
      }
      return {
        total_findings: 0,
        findings: [],
        ...(audit.workspace_diagnostics
          ? { workspace_diagnostics: audit.workspace_diagnostics }
          : {}),
      };
    }
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the ${where} returned no dead-code section for ${String(audit.changed_files_count)} changed ` +
        'file(s), so there is nothing to attribute',
    );
  }
  assertSectionSchema(deadCode, 'dead-code', where);
  if (architecture === undefined || architecture === null) {
    if (requireArchitecture) {
      throw new FallowRushError(
        'FALLOW_RUSH_ENGINE_ERROR',
        `the ${where} returned no architecture section for ${String(audit.changed_files_count)} changed ` +
          'file(s), so cycles and boundaries cannot be attributed',
      );
    }
  } else {
    assertSectionSchema(architecture, 'architecture', where);
  }
  const validated = fallowAuditOutputSchema.safeParse(document);
  if (!validated.success) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the ${where} returned an invalid audit document: ${validated.error.issues[0]?.message ?? 'invalid schema'}`,
    );
  }
  const diagnostics: WorkspaceDiagnosticEntry[] = [
    ...(audit.workspace_diagnostics ?? []),
    ...(deadCode.workspace_diagnostics ?? []),
    ...(architecture?.workspace_diagnostics ?? []),
  ];
  const merged: FallowDeadCodeOutput = {
    total_findings: deadCode.total_findings + (architecture?.total_findings ?? 0),
    findings:
      architecture && architecture.findings.length > 0
        ? [...deadCode.findings, ...architecture.findings]
        : deadCode.findings,
    ...(diagnostics.length > 0 ? { workspace_diagnostics: diagnostics } : {}),
  };
  const counted = introducedCounts(merged, `the ${where}`);
  const attribution = audit.attribution;
  if (
    counted.introduced !== attribution.dead_code_introduced ||
    counted.inherited !== attribution.dead_code_inherited
  ) {
    throw new FallowRushError(
      'FALLOW_RUSH_ACCOUNTING_MISMATCH',
      `the ${where}: fallow attributes ${String(attribution.dead_code_introduced)} introduced and ` +
        `${String(attribution.dead_code_inherited)} inherited dead-code finding(s), but its entries ` +
        `hold ${counted.introduced} and ${counted.inherited}. A report built from what is readable ` +
        'would be incomplete, so none was written.',
    );
  }
  return merged;
}

function checkRootPass(document: Record<string, unknown>, plan: PassPlan): FallowCombinedOutput {
  if (plan.base) {
    // An introduced-only root pass reads only the audit's dead-code and
    // architecture sections; duplication and health are not computed in this mode.
    return {
      kind: 'audit',
      dead_code: checkAuditPass(document, plan.base.mergeBase, 'root pass', true),
      architecture: null,
      duplication: null,
      health: null,
    };
  }
  const combined = document as FallowCombinedOutput;
  assertRequestsApplied(combined, plan.changedSince, 'root pass');
  assertNotSkipped(combined.skipped, ['dead-code', 'architecture'], 'root pass');
  if (combined.dead_code === null || typeof combined.dead_code !== 'object') {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      'the root pass returned no dead-code section ("dead_code"), so there is nothing to attribute',
    );
  }
  assertSectionSchema(combined.dead_code, 'dead-code', 'root pass');
  if (combined.architecture === null || typeof combined.architecture !== 'object') {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      'the root pass returned no architecture section ("architecture"), so cycles and boundaries cannot be attributed',
    );
  }
  assertSectionSchema(combined.architecture, 'architecture', 'root pass');
  const validated = fallowCombinedOutputSchema.safeParse(document);
  if (!validated.success) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the root pass returned an invalid combined document: ${validated.error.issues[0]?.message ?? 'invalid schema'}`,
    );
  }
  // A narrowed root pass asked for dead-code and architecture only; it reports no duplication or health.
  return plan.deadCodeOnly ? { ...combined, duplication: null, health: null } : combined;
}

/**
 * Write the root pass's config (see rootPassConfig.ts): the repository's own
 * config, as fallow finds it at the Rush root, plus test files as entry
 * points. Serial path; the pooled scan does the same through its runner.
 */
function prepareRootPassConfig(exec: ProcessRunner, root: string): string {
  const found = repoConfigPath(
    exec(process.execPath, [fallowBin(), ...CONFIG_PATH_ARGS], root),
    root,
  );
  const framework =
    found === undefined
      ? []
      : resolvedFramework(runFallowJson(exec, [...RESOLVED_CONFIG_ARGS], root, undefined), root);
  return writeRootPassConfig(root, found, framework);
}

function runRootPass(exec: ProcessRunner, root: string, plan: PassPlan): FallowCombinedOutput {
  const config = prepareRootPassConfig(exec, root);
  return checkRootPass(
    runFallowJson(exec, [...rootPassArgs(plan), '--config', config], root, rootPassKind(plan)),
    plan,
  );
}

function projectPassArgs(plan: PassPlan): string[] {
  // `fallow audit` takes no `--only-rules` filters; the rules the project
  // pass does not own are excluded and counted in the rollup either way.
  if (plan.base) return auditArgs(plan.base.mergeBase, 'dead-code');
  return [
    'dead-code',
    ...PROJECT_PASS_FILTER_ARGS,
    ...(plan.changedSince ? ['--changed-since', plan.changedSince] : []),
    ...REPORT_ONLY_ARGS,
  ];
}

function projectPassKind(plan: PassPlan): ReportKind {
  return plan.base ? 'audit' : 'dead-code';
}

function checkProjectPass(
  document: Record<string, unknown>,
  plan: PassPlan,
  packageName: string,
): FallowDeadCodeOutput {
  const where = `project pass for "${packageName}"`;
  if (plan.base) return checkAuditPass(document, plan.base.mergeBase, where, false);
  const deadCode = document as FallowDeadCodeOutput;
  assertRequestsApplied(deadCode, plan.changedSince, where);
  const validated = fallowDeadCodeOutputSchema.safeParse(document);
  if (!validated.success) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the ${where} returned an invalid dead-code document: ${validated.error.issues[0]?.message ?? 'invalid schema'}`,
    );
  }
  return deadCode;
}

function runProjectPass(
  exec: ProcessRunner,
  projectDir: string,
  packageName: string,
  plan: PassPlan,
): FallowDeadCodeOutput {
  return checkProjectPass(
    runFallowJson(exec, projectPassArgs(plan), projectDir, projectPassKind(plan)),
    plan,
    packageName,
  );
}

/** A full commit id, as `git merge-base` prints it (SHA-1 or SHA-256). */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Resolve `--base` to the commit an introduced-only run compares against:
 * `git merge-base <ref> HEAD`, so commits that landed on the base branch
 * after this branch forked are not read as this change's. A ref git cannot
 * resolve, or a history too shallow to hold the merge base, exits 2 before
 * any pass runs.
 */
function resolveBase(exec: ProcessRunner, root: string, ref: string): BaseComparison {
  const refuse = (why: string): never => {
    throw new FallowRushError(
      'FALLOW_RUSH_REF_NOT_APPLIED',
      `--base ${JSON.stringify(ref)} ${why}, so there is nothing to compare the change with. ` +
        'No report was written. Fetch the ref with enough history to reach the commit this branch ' +
        'started from (a shallow clone needs full history), or pass a different --base.',
    );
  };
  if (ref.trim() === '') refuse('is empty');
  if (ref.startsWith('-')) refuse('is not a git ref (it starts with "-")');
  const result = exec('git', ['merge-base', ref, 'HEAD'], root);
  const mergeBase = result.stdout.trim();
  if (result.error || result.status !== 0 || !COMMIT_ID.test(mergeBase)) {
    const said = clip(result.stderr || result.error?.message || '');
    refuse(`has no merge base with HEAD${said ? ` (git: ${said})` : ''}`);
  }
  return { ref, mergeBase };
}

/** The listings only read, so they start no fsmonitor hook; fallow runs its own git children
 * with the same setting. */
const NO_FSMONITOR = ['-c', 'core.fsmonitor=false'];

/**
 * What every changed-file listing shares: NUL-separated paths, relative to the Rush root and
 * limited to it, both paths of a rename, and no external diff or colour from the user's config.
 */
const DIFF_NAMES = [
  ...NO_FSMONITOR,
  'diff',
  '--name-only',
  '-z',
  '--no-renames',
  '--relative',
  '--no-ext-diff',
  '--no-color',
];

/**
 * The files an introduced-only run's change touches, relative to the Rush root and sorted. These
 * are the sets fallow's own audit reads as changed: the commits since the merge base, the working
 * tree against HEAD (staged and unstaged), and untracked files. Both paths of a rename are kept,
 * so a file the change moves out of a project still counts for that project. A listing git cannot
 * produce fails the run: without it no project pass can be skipped safely.
 */
export function changedFiles(exec: ProcessRunner, root: string, mergeBase: string): string[] {
  const listings = [
    [...DIFF_NAMES, mergeBase, 'HEAD', '--'],
    [...DIFF_NAMES, 'HEAD', '--'],
    [...NO_FSMONITOR, 'ls-files', '-z', '--others', '--exclude-standard'],
  ];
  const files = new Set<string>();
  for (const args of listings) {
    const result = exec('git', args, root);
    if (result.error || result.status !== 0) {
      const said = clip(result.stderr || result.error?.message || `exit ${String(result.status)}`);
      throw new FallowRushError(
        'FALLOW_RUSH_ENGINE_ERROR',
        `git ${args.join(' ')} failed in ${root}, so the files this change touches are unknown and ` +
          `no project pass could be chosen. No report was written. git: ${said}`,
      );
    }
    for (const file of result.stdout.split('\0')) {
      if (file !== '') files.add(file.replaceAll('\\', '/'));
    }
  }
  return [...files].toSorted(compareOrdinal);
}

/** The Rush-root-relative folders a project's files can sit under: the folder rush.json names,
 * and where it resolves to inside the repository when that is a link. A folder that does not
 * resolve holds no file git lists, so it adds nothing. */
function projectFolders(repo: RushRepo, realRoot: string, project: RushProject): string[] {
  const declared = path.posix.normalize(project.projectFolder.replaceAll('\\', '/'));
  const folders = [declared.replace(/\/+$/, '')];
  try {
    const resolved = path
      .relative(realRoot, fs.realpathSync(path.resolve(repo.rushJsonFolder, project.projectFolder)))
      .replaceAll('\\', '/');
    if (
      resolved !== '' &&
      resolved !== '..' &&
      !resolved.startsWith('../') &&
      !path.isAbsolute(resolved)
    ) {
      folders.push(resolved);
    }
  } catch {
    // Not there: nothing under it can have changed.
  }
  return [...new Set(folders)];
}

/**
 * Which of the `selected` projects a change touches, and which changed files no project holds.
 * A file counts for every project whose folder holds it, so a file in a nested project counts for
 * the outer one too. A file in a project that `--project` left out is claimed, not unclaimed.
 */
export function baseScope(
  repo: RushRepo,
  selected: readonly RushProject[],
  files: readonly string[],
): BaseScope {
  if (files.length === 0) {
    return { changedFiles: 0, projectPasses: [], unclaimedFiles: [] };
  }
  const realRoot = fs.realpathSync(repo.rushJsonFolder);
  const byFolder = new Map<string, string[]>();
  let maxSegments = 0;
  let rootProjects: string[] | undefined;
  for (const project of repo.projects) {
    for (const folder of projectFolders(repo, realRoot, project)) {
      if (folder === '.' || folder === '') {
        rootProjects ??= [];
        rootProjects.push(project.packageName);
        continue;
      }
      const list = byFolder.get(folder);
      if (list) list.push(project.packageName);
      else byFolder.set(folder, [project.packageName]);
      let segs = 1;
      for (let i = 0; i < folder.length; i++) if (folder.charCodeAt(i) === 47) segs += 1;
      if (segs > maxSegments) maxSegments = segs;
    }
  }
  const touched = new Set<string>();
  const unclaimedFiles: string[] = [];
  for (const file of files) {
    let claimed = false;
    if (rootProjects) {
      claimed = true;
      for (const name of rootProjects) touched.add(name);
    }
    let cursor = 0;
    let segs = 0;
    while (segs < maxSegments && cursor <= file.length) {
      const slash = file.indexOf('/', cursor);
      const end = slash === -1 ? file.length : slash;
      segs += 1;
      const names = byFolder.get(file.slice(0, end));
      if (names) {
        claimed = true;
        for (const name of names) touched.add(name);
      }
      if (slash === -1) break;
      cursor = slash + 1;
    }
    if (!claimed) unclaimedFiles.push(file);
  }
  return {
    changedFiles: files.length,
    projectPasses: selected.filter((p) => touched.has(p.packageName)).map((p) => p.packageName),
    unclaimedFiles,
  };
}

/** The projects that get a project pass: every selected one, or with `--base` only those the
 * change touches (see {@link BaseScope}). */
function passProjects(
  selected: RushRepo['projects'],
  scope: BaseScope | undefined,
): RushRepo['projects'] {
  if (scope === undefined) return selected;
  const scanned = new Set(scope.projectPasses);
  return selected.filter((project) => scanned.has(project.packageName));
}

function passPlan(
  exec: ProcessRunner,
  root: string,
  options: ScanOptions,
  narrowed: boolean,
): PassPlan {
  if (options.base !== undefined && options.changedSince !== undefined) {
    throw new RangeError('--base and --changed-since cannot be combined');
  }
  return {
    changedSince: options.changedSince,
    base: options.base === undefined ? undefined : resolveBase(exec, root, options.base),
    deadCodeOnly: narrowed && options.base === undefined,
  };
}

const LIST_FILES_ARGS = ['project', 'info', '--files'];

/** The files the root pass discovers, which honour the root config's
 * ignores (`fallow project info --files`; kind "project-info"). */
function listRootFiles(exec: ProcessRunner, root: string): Set<string> {
  return rootFileSet(runFallowJson(exec, LIST_FILES_ARGS, root, undefined));
}

function rootFileSet(document: Record<string, unknown>): Set<string> {
  const parsed = fallowProjectInfoFilesSchema.safeParse(document);
  if (!parsed.success) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      'fallow project info --files returned no "files" array at the repository root',
    );
  }
  return new Set(parsed.data.files.map((file) => file.replaceAll('\\', '/')));
}

function gitSha(exec: ProcessRunner, dir: string): string {
  const result = exec('git', ['rev-parse', 'HEAD'], dir);
  return result.status === 0 ? result.stdout.trim() : 'unknown';
}

/** Cap an enumeration in an error message so 500-project repos stay legible. */
function listSome(names: string[], max = 15): string {
  return names.length <= max
    ? names.join(', ')
    : `${names.slice(0, max).join(', ')}, … (${names.length - max} more)`;
}

function containedProjectDir(
  repoDir: string,
  project: RushRepo['projects'][number],
  realRepo = fs.realpathSync(repoDir),
): string {
  const candidate = path.resolve(repoDir, project.projectFolder);
  let realProject: string;
  try {
    realProject = fs.realpathSync(candidate);
  } catch (error) {
    throw new Error(
      `cannot scan Rush project "${project.packageName}": project directory "${candidate}" cannot be resolved: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (realProject !== realRepo && !realProject.startsWith(`${realRepo}${path.sep}`)) {
    throw new Error(
      `cannot scan Rush project "${project.packageName}": project directory "${candidate}" resolves outside ` +
        `the Rush repository to "${realProject}"`,
    );
  }
  return realProject;
}

/** Validate `--project` names and return the selected projects, in rush.json
 * order. */
function selectProjects(
  repo: RushRepo,
  options: ScanOptions,
): { narrowed: boolean; selected: RushRepo['projects'] } {
  const narrowed = options.projects !== undefined && options.projects.length > 0;
  if (options.projects) {
    const known = new Set(repo.projects.map((p) => p.packageName));
    for (const name of options.projects) {
      if (!known.has(name)) {
        throw new Error(
          `--project "${name}" is not a Rush project (known: ${listSome(repo.projects.map((p) => p.packageName))})`,
        );
      }
    }
  }
  const wanted = narrowed ? new Set(options.projects) : undefined;
  const selected = wanted ? repo.projects.filter((p) => wanted.has(p.packageName)) : repo.projects;
  return { narrowed, selected };
}

/** Build the rollup from the passes; shared by the serial and pooled scans so
 * they cannot drift apart. */
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

/** The scanned projects whose package.json declares no dependency in any field. A package.json that
 * cannot be read or parsed counts as declaring some, so its diagnostics are kept. */
function projectsWithoutDependencies(
  rushJsonFolder: string,
  projects: readonly RushProject[],
): Set<string> {
  const names = new Set<string>();
  for (const project of projects) {
    let manifest: unknown;
    try {
      manifest = JSON.parse(
        fs.readFileSync(path.join(rushJsonFolder, project.projectFolder, 'package.json'), 'utf8'),
      );
    } catch {
      continue;
    }
    if (typeof manifest !== 'object' || manifest === null) continue;
    const declared = DEPENDENCY_FIELDS.some((field) => {
      const value = (manifest as Record<string, unknown>)[field];
      return typeof value === 'object' && value !== null && Object.keys(value).length > 0;
    });
    if (!declared) names.add(project.packageName);
  }
  return names;
}

function finishRollup(
  repo: RushRepo,
  options: ScanOptions,
  narrowed: boolean,
  passes: {
    gitSha: string;
    plan: PassPlan;
    scope: BaseScope | undefined;
    rootPass: FallowCombinedOutput;
    projectPasses: Map<string, FallowDeadCodeOutput>;
    rootFiles: Set<string> | undefined;
  },
): Rollup {
  const { base } = passes.plan;
  const scannedProjects = repo.projects.filter((p) => passes.projectPasses.has(p.packageName));
  const rollup = buildRollup({
    fallowVersion: fallowVersion(),
    gitSha: passes.gitSha,
    changedSince: options.changedSince ?? null,
    base: base && passes.scope ? { ...base, scope: passes.scope } : null,
    projectsFilter: narrowed ? [...options.projects!].toSorted() : null,
    projects: repo.projects,
    rootPass: passes.rootPass,
    projectPasses: passes.projectPasses,
    rootFiles: passes.rootFiles,
    projectsWithoutDependencies: projectsWithoutDependencies(repo.rushJsonFolder, scannedProjects),
  });

  if (narrowed) {
    // Narrowing scopes the project rollups and the aggregate finding counts.
    // Monorepo-wide sections (dupes, health, rushPlumbing, unattributed) are
    // not project-attributed and stay as computed — projectsFilter marks the
    // document as a partial view.
    const wanted = new Set(options.projects);
    rollup.projects = rollup.projects.filter((p) => wanted.has(p.project));
    const aggregate = aggregateFindings(rollup.projects.flatMap((p) => p.findings));
    rollup.monorepo.totalFindings = aggregate.totalFindings;
    rollup.monorepo.byType = aggregate.byType;
  }

  return rollup;
}

/**
 * The two-pass scan (verified necessary in the testbed):
 *
 *  Pass 1 — fallow at the repo root: monorepo-aware reachability. This is the
 *  only pass that can correctly judge exports ("is this imported anywhere?")
 *  and cross-package cycles. It always scans the whole repo; `--project`
 *  narrows reporting and the per-project pass, and leaves out duplication and
 *  health, which it would not report on (DEAD_CODE_ONLY_ARGS). It loads the
 *  repository's own config plus test files as entry points, so code that
 *  only tests use is reachable (rootPassConfig.ts).
 *
 *  Pass 2 — `fallow dead-code` per project, restricted to package.json
 *  dependency hygiene (unused, unlisted, dev-in-prod), which a root run
 *  without a root package.json (the Rush layout) does not compute. A lone
 *  project cannot see its consumers, so reachability is left to pass 1.
 *  Findings outside the project under the root config are excluded and
 *  counted (see rollup.ts).
 *
 *  Every engine response is validated (see interpretFallowResult), and every
 *  pass must account for fallow's own total (see rollup.ts), so a broken run
 *  fails instead of reporting zero findings.
 *
 * This is the serial reference: one pass at a time, each through fallow's
 * Node launcher, with no deadline. The CLI runs {@link scanPooled}, which
 * must produce the same rollup.
 */
export function scan(
  repo: RushRepo,
  options: ScanOptions = {},
  exec: ProcessRunner = runProcess,
): Rollup {
  const { narrowed, selected } = selectProjects(repo, options);
  const plan = passPlan(exec, repo.rushJsonFolder, options, narrowed);
  const scope = plan.base
    ? baseScope(repo, selected, changedFiles(exec, repo.rushJsonFolder, plan.base.mergeBase))
    : undefined;

  const rootPass = runRootPass(exec, repo.rushJsonFolder, plan);

  const projectPasses = new Map<string, FallowDeadCodeOutput>();
  const toRun = passProjects(selected, scope);
  const realRepo = toRun.length > 0 ? fs.realpathSync(repo.rushJsonFolder) : undefined;
  for (const project of toRun) {
    const projectDir = containedProjectDir(repo.rushJsonFolder, project, realRepo);
    projectPasses.set(
      project.packageName,
      runProjectPass(exec, projectDir, project.packageName, plan),
    );
  }
  // Root-config fidelity needs the root's file set only when some project
  // pass points at a source file; most runs never pay for this listing.
  const rootFiles = [...projectPasses.values()].some(projectPassNeedsRootFiles)
    ? listRootFiles(exec, repo.rushJsonFolder)
    : undefined;

  return finishRollup(repo, options, narrowed, {
    gitSha: gitSha(exec, repo.rushJsonFolder),
    plan,
    scope,
    rootPass,
    projectPasses,
    rootFiles,
  });
}

/** Default deadline for each fallow run in a pooled scan. */
export const DEFAULT_PASS_TIMEOUT_MS = 600_000;

/** Default {@link RunWatch} window for each fallow run in a pooled scan. */
export const DEFAULT_STALL_MS = 120_000;

/** A fallow run the watch killed and started again. */
export interface StalledRun {
  /** fallow's arguments, without the engine's own prefix. */
  args: string[];
  cwd: string;
  stallMs: number;
}

/** A step of a pooled scan, in the order the scan takes them. */
export type ScanStep =
  | 'git-scope'
  | 'engine'
  | 'config-path'
  | 'resolved-config'
  | 'root-pass'
  | 'changed-files'
  | 'project-pass'
  | 'project-passes'
  | 'list-files'
  | 'rollup';

/** How long one step of a pooled scan took. */
export interface StepTiming {
  step: ScanStep;
  /** Wall time in milliseconds. For a fallow run the watch restarted, both tries. */
  ms: number;
  /** The project, for one `project-pass`. */
  project?: string;
  /** The stall watch killed the first try and this time includes the second. */
  restarted?: boolean;
  /** For `project-passes`: how many passes the pool ran, and at most how many at once. */
  passes?: number;
  concurrency?: number;
  /** For `changed-files` and `project-passes`: the step ran while the root pass did. */
  alongsideRootPass?: boolean;
}

/** Pooled project passes each get one thread (the pool supplies the
 * parallelism) and no incremental cache, which would otherwise write a
 * `.fallow/` directory into every project and gave no speedup. */
const POOLED_PROJECT_ARGS = ['--threads', '1', '--no-cache'];

export interface PoolOptions {
  /** Project passes run at once. Default: {@link parseConcurrency}'s. */
  concurrency?: number;
  /** Deadline for each fallow run, in milliseconds. */
  passTimeoutMs?: number;
  /** How long a fallow run's process tree may make no progress before the run is killed and
   * started once more ({@link RunWatch}); a second stall fails the scan. 0 turns the watch off.
   * Default: {@link DEFAULT_STALL_MS}. */
  stallMs?: number;
  /** Told about each run the watch killed, before it starts again. */
  onStall?: (run: StalledRun) => void;
  /** The engine to spawn. Default: {@link resolveNativeEngine}, which verifies
   * fallow's binary once, before any pass runs. */
  engine?: NativeEngine;
  /** Told which engine the scan resolved, before any pass runs. */
  onEngine?: (engine: NativeEngine) => void;
  /** Told how long each step took, as it ends; a fallow run that fails is told too. */
  onTiming?: (timing: StepTiming) => void;
  /** Milliseconds from an arbitrary origin, for {@link onTiming}. Default: `performance.now`. */
  clock?: () => number;
  exec?: AsyncProcessRunner;
  /** Runs `git rev-parse HEAD` for the rollup's gitSha. */
  gitExec?: ProcessRunner;
}

/**
 * Run `work` over `items` with at most `concurrency` in flight, and return
 * the results in item order. After a failure no new item starts; once the
 * items in flight settle, the failure of the earliest item is thrown. Items
 * start in order, so that is the failure a serial loop would have hit first.
 */
export async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  const failures: Array<{ index: number; error: unknown }> = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (failures.length === 0 && next < items.length) {
      const index = next++;
      try {
        // eslint-disable-next-line no-await-in-loop -- each worker runs its items one at a time; the pool is the parallelism.
        results[index] = await work(items[index]!);
      } catch (error) {
        failures.push({ index, error });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker),
  );
  if (failures.length > 0) {
    throw failures.reduce((first, failure) => (failure.index < first.index ? failure : first))
      .error;
  }
  return results;
}

/**
 * The scan the CLI runs: the same passes and the same rollup as
 * {@link scan}, with three differences in how fallow is started.
 *
 *  - fallow's native binary is verified once, up front, with fallow's own
 *    verifier, instead of by the Node launcher on every pass.
 *  - Project passes run in a bounded pool, in rush.json order, each with one
 *    thread and no incremental cache. The root pass runs alone first.
 *  - Every run has a deadline; a run past it is killed and the scan fails
 *    with FALLOW_RUSH_TIMEOUT. A run whose process tree stops making
 *    progress is killed sooner and started once more ({@link RunWatch}).
 */
export async function scanPooled(
  repo: RushRepo,
  options: ScanOptions = {},
  pool: PoolOptions = {},
): Promise<Rollup> {
  const { narrowed, selected: all } = selectProjects(repo, options);
  const realRepo = fs.realpathSync(repo.rushJsonFolder);
  const dirs = new Map<string, string>();
  const resolveDirs = (projects: readonly RushProject[]): void => {
    for (const project of projects) {
      if (!dirs.has(project.packageName)) {
        dirs.set(project.packageName, containedProjectDir(repo.rushJsonFolder, project, realRepo));
      }
    }
  };
  // When --project is set (or no --base narrows the list later), verify the selected project
  // directories up front before spawning the root pass; on --base without --project, wait until
  // baseScope picks the touched projects so untouched projects are not stat'ed.
  if (narrowed || options.base === undefined) {
    resolveDirs(all);
  }
  const gitExec = pool.gitExec ?? runProcess;
  const clock = pool.clock ?? (() => performance.now());
  // Each step tells onTiming how long it took when it ends, whether or not it throws.
  const tell = (step: ScanStep, started: number, extra?: () => Partial<StepTiming>): void =>
    pool.onTiming?.({ step, ms: clock() - started, ...extra?.() });
  const timedSync = <T>(step: ScanStep, work: () => T, extra?: () => Partial<StepTiming>): T => {
    const started = clock();
    try {
      return work();
    } finally {
      tell(step, started, extra);
    }
  };
  const timed = async <T>(
    step: ScanStep,
    work: () => Promise<T>,
    extra?: () => Partial<StepTiming>,
  ): Promise<T> => {
    const started = clock();
    try {
      return await work();
    } finally {
      tell(step, started, extra);
    }
  };
  // A --base fallow could not compare with refuses before the engine is
  // verified or any pass runs.
  const plan = timedSync('git-scope', () =>
    passPlan(gitExec, repo.rushJsonFolder, options, narrowed),
  );
  // A scoped run (--base or --project) usually has few project passes, and none of them needs the root
  // pass's result, so they run while it does, and so does --base's listing of the changed files,
  // which picks them. A full or --changed-since run, hundreds of passes, waits for the root pass,
  // so the root pass and the pool never hold memory at the same time.
  const alongside = plan.base !== undefined || narrowed;
  const engine = timedSync('engine', () => pool.engine ?? resolveNativeEngine());
  pool.onEngine?.(engine);
  const exec = pool.exec ?? runProcessAsync;
  const timeoutMs = pool.passTimeoutMs ?? DEFAULT_PASS_TIMEOUT_MS;
  const concurrency = pool.concurrency ?? parseConcurrency(undefined);
  const stallMs = pool.stallMs ?? DEFAULT_STALL_MS;
  const watch = stallMs > 0 ? { stallMs } : undefined;
  // A stalled run is killed and started once more; the second result stands.
  const watched = async (
    args: string[],
    cwd: string,
    step: ScanStep,
    project?: string,
  ): Promise<ProcessResult> => {
    const argv = [...engine.prefixArgs, ...args];
    let restarted = false;
    return timed(
      step,
      async () => {
        const first = await exec(engine.command, argv, cwd, timeoutMs, watch);
        if (first.stalledAfterMs === undefined) return first;
        restarted = true;
        pool.onStall?.({ args, cwd, stallMs });
        return exec(engine.command, argv, cwd, timeoutMs, watch);
      },
      () => ({
        ...(project === undefined ? {} : { project }),
        ...(restarted ? { restarted } : {}),
      }),
    );
  };
  const run = async (
    args: string[],
    cwd: string,
    kind: ReportKind | undefined,
    step: ScanStep,
    project?: string,
  ): Promise<Record<string, unknown>> =>
    interpretFallowResult(
      await watched([...args, ...JSON_ARGS], cwd, step, project),
      args,
      cwd,
      kind,
    );

  const root = repo.rushJsonFolder;
  const found = repoConfigPath(await watched([...CONFIG_PATH_ARGS], root, 'config-path'), root);
  const framework =
    found === undefined
      ? []
      : resolvedFramework(
          await run([...RESOLVED_CONFIG_ARGS], root, undefined, 'resolved-config'),
          root,
        );
  const config = writeRootPassConfig(root, found, framework);
  // The root pass starts here; an async function runs up to its first await, so fallow is
  // spawned before the next line. The no-op handler keeps a failure that lands while the project
  // passes run from counting as unhandled; the result is awaited below either way.
  const rootRun = run(
    [...rootPassArgs(plan), '--config', config],
    root,
    rootPassKind(plan),
    'root-pass',
  ).then((document) => checkRootPass(document, plan));
  rootRun.catch(() => undefined);
  const rootFirst = alongside ? undefined : await rootRun;
  const marked = (): Partial<StepTiming> => (alongside ? { alongsideRootPass: true } : {});

  let scope: BaseScope | undefined;
  let selected: RushRepo['projects'];
  let outputs: FallowDeadCodeOutput[];
  try {
    scope = plan.base
      ? timedSync(
          'changed-files',
          () => baseScope(repo, all, changedFiles(gitExec, root, plan.base!.mergeBase)),
          marked,
        )
      : undefined;
    const chosen = passProjects(all, scope);
    selected = chosen;
    resolveDirs(chosen);
    outputs = await timed(
      'project-passes',
      () =>
        runPool(chosen, concurrency, async (project) =>
          checkProjectPass(
            await run(
              [...projectPassArgs(plan), ...POOLED_PROJECT_ARGS],
              dirs.get(project.packageName)!,
              projectPassKind(plan),
              'project-pass',
              project.packageName,
            ),
            plan,
            project.packageName,
          ),
        ),
      () => ({
        passes: chosen.length,
        concurrency: Math.min(concurrency, chosen.length),
        ...marked(),
      }),
    );
  } catch (error) {
    // The root pass is not left running behind a failed listing or project pass. Its own
    // failure, the earlier step, is the one reported.
    if (alongside) await rootRun;
    throw error;
  }
  const rootPass = rootFirst ?? (await rootRun);
  const projectPasses = new Map<string, FallowDeadCodeOutput>();
  for (const [index, project] of selected.entries()) {
    projectPasses.set(project.packageName, outputs[index]!);
  }
  const rootFiles = outputs.some(projectPassNeedsRootFiles)
    ? rootFileSet(await run(LIST_FILES_ARGS, root, undefined, 'list-files'))
    : undefined;

  return timedSync('rollup', () =>
    finishRollup(repo, options, narrowed, {
      gitSha: gitSha(gitExec, root),
      plan,
      scope,
      rootPass,
      projectPasses,
      rootFiles,
    }),
  );
}
