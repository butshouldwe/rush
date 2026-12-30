import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NativeEngine } from './engine.js';
import { FallowRushError } from './errors.js';
import {
  FALLOW_WORKTREE_LOCK,
  listOpenFiles,
  listUsageAsync,
  parseCpuTime,
  parseLinuxProcStat,
  parseProcessUsage,
  runProcessAsync,
  scanPooled,
  stallTracker,
  treeActivity,
  waitsOnFallowLock,
  type AsyncProcessRunner,
  type ProcessResult,
  type ProcessUsage,
  type ProcessRunner,
  type StalledRun,
  type UsageLister,
} from './scan.js';
import { noRepoConfig } from './testing/fallowConfig.js';
import { realTmpDir } from './testing/realTmpDir.js';
import type { RushRepo } from './types.js';

/**
 * The stall watch: a fallow run whose whole process tree sits idle is killed and started once
 * more, and a run that is slow but alive, in fallow or in a process it started, or queued on
 * fallow's worktree lock, is left alone.
 */

describe('parseCpuTime', () => {
  it.each([
    ['0:00.02', 0.02], // macOS: minutes and seconds, to the hundredth
    ['1563:09.80', 1563 * 60 + 9.8], // macOS: minutes past an hour stay minutes
    ['00:00:03', 3], // procps-ng: HH:MM:SS
    ['01:02:03', 3723],
    ['2-03:04:05', 2 * 86_400 + 3 * 3600 + 4 * 60 + 5], // procps-ng: DD-HH:MM:SS
  ])('reads %s as %d s', (text, seconds) => {
    expect(parseCpuTime(text)).toBeCloseTo(seconds, 6);
  });

  it.each(['', '-', 'TIME', '1:x', '1::2'])('rejects %j', (text) => {
    expect(parseCpuTime(text)).toBeUndefined();
  });
});

describe('parseProcessUsage', () => {
  it('reads pid, parent, state and CPU time, and skips a line without all four', () => {
    expect(
      parseProcessUsage(
        ['    1     0 Ss   108:02.37', '  542     1 R    00:00:07', 'garbage', '  9  1 S'].join(
          '\n',
        ),
      ),
    ).toEqual([
      { pid: 1, ppid: 0, state: 'Ss', cpuSeconds: 108 * 60 + 2.37 },
      { pid: 542, ppid: 1, state: 'R', cpuSeconds: 7 },
    ]);
  });
});

describe('parseLinuxProcStat', () => {
  it('parses /proc/<pid>/stat records including commands with spaces and nested parentheses', () => {
    const stat =
      '4242 (my (weird) worker) R 1000 1000 1000 0 -1 4194304 10 0 0 0 150 25 0 0 20 0 4 0 999 0 0';
    expect(parseLinuxProcStat(stat, 100)).toEqual({
      pid: 4242,
      ppid: 1000,
      state: 'R',
      cpuSeconds: 1.75,
    });
    expect(parseLinuxProcStat('malformed')).toBeUndefined();
  });
});

function table(entries: ProcessUsage[]): UsageLister {
  return () => entries;
}

describe('treeActivity', () => {
  const quiet: ProcessUsage[] = [
    { pid: 10, ppid: 1, state: 'S', cpuSeconds: 4 },
    { pid: 11, ppid: 10, state: 'S', cpuSeconds: 0.5 }, // the git child
    { pid: 12, ppid: 10, state: 'Z', cpuSeconds: 0 }, // exited, not reaped
    { pid: 20, ppid: 1, state: 'R', cpuSeconds: 99 }, // someone else's
  ];

  it('covers the root and every process it started, and nothing else', () => {
    expect(treeActivity(10, table(quiet))).toEqual({
      pids: [10, 11],
      fingerprint: '10:4 11:0.5',
      busy: false,
    });
  });

  it.each(['R', 'D', 'U', 'R+'])('is busy when a process in the tree is in state %s', (state) => {
    const entries = quiet.map((entry) => (entry.pid === 11 ? { ...entry, state } : entry));
    expect(treeActivity(10, table(entries))?.busy).toBe(true);
  });

  it('is undefined when the table cannot be read or the root is gone', () => {
    expect(treeActivity(10, () => undefined)).toBeUndefined();
    expect(treeActivity(77, table(quiet))).toBeUndefined();
  });
});

describe('stallTracker', () => {
  const idle = { pids: [10, 11], fingerprint: '10:4 11:0.5', busy: false };

  it('answers how long the tree has looked the same and idle', () => {
    const quietFor = stallTracker();
    expect(quietFor(idle, 0)).toBe(0);
    expect(quietFor(idle, 999)).toBe(999);
    expect(quietFor(idle, 1000)).toBe(1000);
  });

  it('answers 0 again on CPU used, on a busy sample, and on a sample it could not read', () => {
    for (const interruption of [
      { pids: [10, 11], fingerprint: '10:4.01 11:0.5', busy: false },
      { ...idle, busy: true },
      undefined,
    ]) {
      const quietFor = stallTracker();
      expect(quietFor(idle, 0)).toBe(0);
      expect(quietFor(interruption, 600), JSON.stringify(interruption)).toBe(0);
      expect(quietFor(idle, 1200)).toBe(0);
      expect(quietFor(idle, 2200)).toBe(1000);
    }
  });
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return stat.stdout.trim() !== '' && !stat.stdout.trim().startsWith('Z');
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (isRunning(pid)) {
    if (Date.now() >= deadline) return false;
    // eslint-disable-next-line no-await-in-loop -- a poll: each check waits for the one before.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** The process table cut to this process's own children: a shell it runs, not what that starts. */
const shellOnly: UsageLister = () => {
  const listed = spawnSync(
    'ps',
    ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'state=', '-o', 'time='],
    {
      encoding: 'utf8',
    },
  );
  return parseProcessUsage(listed.stdout).filter((entry) => entry.ppid === process.pid);
};

/** Keeps one CPU busy for `ms`, then exits. */
const busyFor = (ms: number): string =>
  `const end = Date.now() + ${ms}; while (Date.now() < end) {}`;

describe.skipIf(process.platform === 'win32')(
  'runProcessAsync with a stall watch (real processes)',
  () => {
    it('kills a tree in which nothing runs, its children with it, long before the deadline', async () => {
      // A shell waiting on a child that sleeps: every process in the tree blocked, none using CPU.
      const started = Date.now();
      const result = await runProcessAsync(
        '/bin/sh',
        ['-c', 'sleep 60 & echo $!; wait'],
        os.tmpdir(),
        60_000,
        { stallMs: 1_500, pollMs: 250 },
      );
      expect(result.stalledAfterMs).toBe(1_500);
      expect(result.timedOutAfterMs).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(15_000);
      const sleeper = Number(result.stdout.trim());
      expect(sleeper).toBeGreaterThan(0);
      expect(await goneWithin(sleeper, 2_000), `sleep ${sleeper} outlived the killed run`).toBe(
        true,
      );
    });

    it('leaves alone a run that is slow but alive in a process it started', async () => {
      // The shell itself sits idle the whole time; only its child uses CPU, as fallow waits on git.
      const command = `"${process.execPath}" -e "${busyFor(4_000)}"; echo done`;
      const watched = await runProcessAsync('/bin/sh', ['-c', command], os.tmpdir(), 60_000, {
        stallMs: 1_500,
        pollMs: 250,
      });
      expect(watched.stalledAfterMs).toBeUndefined();
      expect(watched.status).toBe(0);
      expect(watched.stdout.trim()).toBe('done');

      // Control: the same run, watched through a table that hides what the shell started, is
      // killed. So it was the child's CPU that kept the run alive.
      const blind = await runProcessAsync('/bin/sh', ['-c', command], os.tmpdir(), 60_000, {
        stallMs: 1_500,
        pollMs: 250,
        usage: shellOnly,
      });
      expect(blind.stalledAfterMs).toBe(1_500);
      expect(blind.stdout).toBe('');
    });

    it('leaves alone a run that keeps a CPU busy for longer than the window', async () => {
      const result = await runProcessAsync(
        process.execPath,
        ['-e', `${busyFor(3_000)}; process.stdout.write('done')`],
        os.tmpdir(),
        60_000,
        { stallMs: 1_000, pollMs: 250 },
      );
      expect(result.stalledAfterMs).toBeUndefined();
      expect(result.stdout).toBe('done');
    });

    it("leaves alone a run with fallow's worktree lock open, and kills the same run without it", async () => {
      // fallow opens the lock file, then waits to lock it: an idle tree that is queued, not stuck.
      const dir = realTmpDir('fallow-stall-lock-');
      tmpDirs.push(dir);
      const idleWith = (file: string) =>
        runProcessAsync(
          '/bin/sh',
          ['-c', 'exec 3>"$1"; sleep 60 & echo $!; wait', 'sh', path.join(dir, file)],
          os.tmpdir(),
          5_000,
          { stallMs: 1_500, pollMs: 250 },
        );
      const queued = await idleWith(FALLOW_WORKTREE_LOCK);
      expect(queued.stalledAfterMs).toBeUndefined();
      expect(queued.timedOutAfterMs).toBe(5_000);

      // Control: the same tree, with another file open, is a stall.
      const stuck = await idleWith('other.lock');
      expect(stuck.stalledAfterMs).toBe(1_500);
      expect(await goneWithin(Number(stuck.stdout.trim()), 2_000)).toBe(true);
    });

    it('kills nothing when the open files cannot be read', async () => {
      const result = await runProcessAsync(
        '/bin/sh',
        ['-c', 'sleep 60 & echo $!; wait'],
        os.tmpdir(),
        4_000,
        { stallMs: 1_000, pollMs: 250, openFiles: () => undefined },
      );
      expect(result.stalledAfterMs).toBeUndefined();
      expect(result.timedOutAfterMs).toBe(4_000);
    });

    it('lists the files a process has open', () => {
      const dir = realTmpDir('fallow-open-files-');
      tmpDirs.push(dir);
      const fd = fs.openSync(path.join(dir, FALLOW_WORKTREE_LOCK), 'w');
      try {
        const files = listOpenFiles([process.pid]);
        expect(files?.map((file) => path.basename(file))).toContain(FALLOW_WORKTREE_LOCK);
        expect(waitsOnFallowLock([process.pid])).toBe(true);
      } finally {
        fs.closeSync(fd);
      }
      expect(waitsOnFallowLock([process.pid])).toBe(false);
    });

    it('multiplexes concurrent watched workers onto one shared process-table snapshot per tick', async () => {
      let tableReads = 0;
      const sharedUsage: UsageLister = () => {
        tableReads += 1;
        const listed = spawnSync(
          'ps',
          ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'state=', '-o', 'time='],
          { encoding: 'utf8' },
        );
        return parseProcessUsage(listed.stdout);
      };
      const workerCount = 12;
      const results = await Promise.all(
        Array.from({ length: workerCount }, () =>
          runProcessAsync('/bin/sh', ['-c', 'sleep 0.65; echo ok'], os.tmpdir(), 10_000, {
            stallMs: 5_000,
            pollMs: 250,
            usage: sharedUsage,
          }),
        ),
      );
      expect(results.every((r) => r.status === 0 && r.stdout.trim() === 'ok')).toBe(true);
      // 12 workers over ~650 ms at 250 ms pollMs share ~2-3 ticks total, never 12 * 2 = 24 reads.
      expect(tableReads).toBeGreaterThanOrEqual(1);
      expect(tableReads).toBeLessThanOrEqual(5);
    });

    it('reads the async process table without blocking and includes the current process', async () => {
      const entries = await listUsageAsync();
      expect(entries?.some((entry) => entry.pid === process.pid)).toBe(true);
    });
  },
);

/** A Rush repo on disk with one project. */
function oneProjectRepo(): RushRepo {
  const root = realTmpDir('fallow-stall-repo-');
  tmpDirs.push(root);
  fs.mkdirSync(path.join(root, 'projects', 'p0'), { recursive: true });
  return {
    rushJsonFolder: root,
    projects: [{ packageName: 'p0', projectFolder: 'projects/p0' }],
  } as RushRepo;
}

const STUB_ENGINE: NativeEngine = { command: 'fallow', prefixArgs: [], verification: 'verified' };
const gitExec: ProcessRunner = () => ({ status: 0, stdout: 'abc123\n', stderr: '' });

function answer(args: string[]): ProcessResult {
  const config = noRepoConfig(args);
  if (config) return config;
  return args[0] === 'dead-code'
    ? {
        status: 0,
        stdout: JSON.stringify({
          kind: 'dead-code',
          schema_version: 1,
          total_findings: 0,
          findings: [],
        }),
        stderr: '',
      }
    : {
        status: 0,
        stdout: JSON.stringify({
          kind: 'combined',
          schema_version: 1,
          dead_code: { schema_version: 1, total_findings: 0, findings: [] },
          architecture: { schema_version: 1, total_findings: 0, findings: [] },
        }),
        stderr: '',
      };
}

describe('scanPooled: a stalled run is started once more', () => {
  it('retries a project pass that stalled, says so, and keeps its second result', async () => {
    const repo = oneProjectRepo();
    let stalls = 0;
    const exec = vi.fn<AsyncProcessRunner>(async (_command, args, _cwd, _timeoutMs, watch) => {
      if (args[0] === 'dead-code' && stalls === 0) {
        stalls += 1;
        return {
          status: null,
          signal: 'SIGKILL',
          stdout: '',
          stderr: '',
          stalledAfterMs: watch!.stallMs,
        };
      }
      return answer(args);
    });
    const told: StalledRun[] = [];
    const rollup = await scanPooled(
      repo,
      {},
      {
        exec,
        gitExec,
        engine: STUB_ENGINE,
        concurrency: 1,
        stallMs: 5_000,
        onStall: (run) => told.push(run),
      },
    );
    expect(rollup.projects.map((p) => p.project)).toEqual(['p0']);
    expect(told).toEqual([
      {
        args: expect.arrayContaining(['dead-code']),
        cwd: path.join(repo.rushJsonFolder, 'projects', 'p0'),
        stallMs: 5_000,
      },
    ]);
    const deadCodeRuns = exec.mock.calls.filter(([, args]) => args[0] === 'dead-code');
    expect(deadCodeRuns).toHaveLength(2);
    // Every run is watched with the window it was given.
    expect(exec.mock.calls.every((call) => call[4]?.stallMs === 5_000)).toBe(true);
  });

  it('fails with FALLOW_RUSH_TIMEOUT when the second run stalls too', async () => {
    const repo = oneProjectRepo();
    const exec = vi.fn<AsyncProcessRunner>(async (_command, args, _cwd, _timeoutMs, watch) =>
      args[0] === 'dead-code'
        ? {
            status: null,
            signal: 'SIGKILL',
            stdout: '',
            stderr: '',
            stalledAfterMs: watch!.stallMs,
          }
        : answer(args),
    );
    const error = await scanPooled(
      repo,
      {},
      { exec, gitExec, engine: STUB_ENGINE, concurrency: 1, stallMs: 5_000 },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FallowRushError);
    expect((error as FallowRushError).code).toBe('FALLOW_RUSH_TIMEOUT');
    expect((error as FallowRushError).message).toMatch(
      /^fallow dead-code .* stopped making progress in .*projects\/p0 twice: each time, for 5 s,/,
    );
    expect(exec.mock.calls.filter(([, args]) => args[0] === 'dead-code')).toHaveLength(2);
  });

  it('watches nothing when the window is 0', async () => {
    const exec = vi.fn<AsyncProcessRunner>(async (_command, args) => answer(args));
    await scanPooled(oneProjectRepo(), {}, { exec, gitExec, engine: STUB_ENGINE, stallMs: 0 });
    expect(exec.mock.calls.every((call) => call[4] === undefined)).toBe(true);
  });

  it('reads package.json and resolves project directories only for selected projects on --project', async () => {
    const root = realTmpDir('fallow-scoped-io-');
    tmpDirs.push(root);
    const projects = [0, 1, 2, 3].map((i) => {
      const folder = `projects/p${i}`;
      const abs = path.join(root, folder);
      fs.mkdirSync(abs, { recursive: true });
      fs.writeFileSync(path.join(abs, 'package.json'), JSON.stringify({ name: `p${i}` }));
      return { packageName: `p${i}`, projectFolder: folder };
    });
    // Remove p3's folder on disk: an unscoped scan would fail on containedProjectDir('p3'),
    // proving a --project p0 scan never resolves or reads untouched sibling projects.
    fs.rmSync(path.join(root, 'projects/p3'), { recursive: true, force: true });
    const repo: RushRepo = { rushJsonFolder: root, projects } as RushRepo;
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      const exec = vi.fn<AsyncProcessRunner>(async (_command, args) => answer(args));
      const rollup = await scanPooled(
        repo,
        { projects: ['p0'] },
        { exec, gitExec, engine: STUB_ENGINE, stallMs: 0 },
      );
      expect(rollup.projects.map((p) => p.project)).toEqual(['p0']);
      const manifestReads = readSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((file) => file.startsWith(root) && file.endsWith('/package.json'));
      expect(manifestReads).toEqual([path.join(root, 'projects/p0/package.json')]);
    } finally {
      readSpy.mockRestore();
    }
  });
});
