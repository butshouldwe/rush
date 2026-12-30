import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { noRepoConfig, ROOT_PASS_CONFIG } from './testing/fallowConfig.js';
import { realTmpDir } from './testing/realTmpDir.js';

vi.mock('./engine.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./engine.js')>();
  return { ...actual, resolveNativeEngine: vi.fn(actual.resolveNativeEngine) };
});

import { PROJECT_PASS_FILTER_ARGS } from './categories.js';
import {
  locatePlatformPackage,
  parseConcurrency,
  resolveNativeEngine,
  type NativeEngine,
  type Verify,
} from './engine.js';
import { FallowRushError } from './errors.js';
import {
  descendantPids,
  killProcessTree,
  parseProcessTable,
  runPool,
  runProcessAsync,
  scan,
  scanPooled,
  type AsyncProcessRunner,
  type ProcessResult,
  type ProcessRunner,
  type StepTiming,
} from './scan.js';
import type { RushRepo } from './types.js';

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const dir = realTmpDir(prefix);
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A Rush repo on disk (project directories must exist) with `n` projects. */
function repoOf(n: number): RushRepo {
  const root = tmp('fallow-pool-repo-');
  const projects = Array.from({ length: n }, (_, i) => ({
    packageName: `p${i}`,
    projectFolder: `projects/p${i}`,
  }));
  for (const project of projects) {
    fs.mkdirSync(path.join(root, project.projectFolder), { recursive: true });
  }
  return { rushJsonFolder: root, projects } as RushRepo;
}

const STUB_ENGINE: NativeEngine = { command: 'fallow', prefixArgs: [], verification: 'verified' };

function combined(): string {
  return JSON.stringify({
    kind: 'combined',
    schema_version: 1,
    dead_code: { schema_version: 1, total_findings: 0, findings: [] },
    architecture: { schema_version: 1, total_findings: 0, findings: [] },
  });
}

/** Each project pass reports one unused dependency named after its project. */
function deadCode(cwd: string): string {
  const name = path.basename(cwd);
  return JSON.stringify({
    kind: 'dead-code',
    schema_version: 1,
    total_findings: 1,
    findings: [
      {
        rule: 'unused-dependency',
        details: { package_name: `dep-${name}`, path: 'package.json', line: 1 },
      },
    ],
  });
}

function resultFor(args: string[], cwd: string): ProcessResult {
  const config = noRepoConfig(args);
  if (config) return config;
  return args[0] === 'dead-code'
    ? { status: 1, stdout: deadCode(cwd), stderr: '' }
    : { status: 0, stdout: combined(), stderr: '' };
}

const gitExec: ProcessRunner = () => ({ status: 0, stdout: 'abc123\n', stderr: '' });

describe('runPool', () => {
  it('returns results in item order and never exceeds the bound', async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 20 }, (_, i) => i);
    const results = await runPool(items, 4, async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, (item * 7) % 5));
      inFlight -= 1;
      return item * 10;
    });
    expect(results).toEqual(items.map((item) => item * 10));
    expect(peak).toBe(4);
  });

  it('throws the earliest failure, as a serial loop would, and starts nothing after a failure', async () => {
    const started: number[] = [];
    const error = await runPool([0, 1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
      started.push(item);
      // Item 4 fails first in time; item 2 fails later but comes first in order.
      await new Promise((resolve) => setTimeout(resolve, item === 2 ? 30 : 1));
      if (item === 2 || item === 4) throw new Error(`item ${item}`);
      return item;
    }).catch((caught: unknown) => caught);
    expect(error).toEqual(new Error('item 2'));
    expect(started).not.toContain(7);
  });
});

describe('scanPooled', () => {
  it('builds the same rollup as the serial scan, with passes in rush.json order', async () => {
    const repo = repoOf(9);
    const serialExec: ProcessRunner = (bin, args, cwd) =>
      bin === 'git' ? gitExec(bin, args, cwd) : resultFor(args.slice(1), cwd);
    const pooledExec: AsyncProcessRunner = async (_command, args, cwd) => {
      // Finish out of order: later projects return first.
      const project = /^p(\d+)$/.exec(path.basename(cwd))?.[1];
      await new Promise((resolve) =>
        setTimeout(resolve, project === undefined ? 0 : 20 - Number(project) * 2),
      );
      return resultFor(args, cwd);
    };
    const serial = scan(repo, {}, serialExec);
    const pooled = await scanPooled(
      repo,
      {},
      { concurrency: 3, engine: STUB_ENGINE, exec: pooledExec, gitExec },
    );
    pooled.generatedAt = serial.generatedAt;
    expect(JSON.stringify(pooled)).toBe(JSON.stringify(serial));
    expect(pooled.projects.map((p) => p.project)).toEqual(repo.projects.map((p) => p.packageName));
  });

  it('runs each project pass with one thread and no cache, and the root pass without', async () => {
    const repo = repoOf(2);
    const calls: Array<{ command: string; args: string[]; timeoutMs: number }> = [];
    const exec: AsyncProcessRunner = async (command, args, cwd, timeoutMs) => {
      calls.push({ command, args, timeoutMs });
      return resultFor(args, cwd);
    };
    await scanPooled(
      repo,
      {},
      { concurrency: 2, passTimeoutMs: 1234, engine: STUB_ENGINE, exec, gitExec },
    );
    // The root pass asks fallow for the repository's config first, then
    // loads it through the config it adds (rootPassConfig.ts).
    expect(calls[0]).toEqual({
      command: 'fallow',
      args: ['config', 'show', '--path'],
      timeoutMs: 1234,
    });
    expect(calls[1]).toEqual({
      command: 'fallow',
      args: [
        '--report-only',
        '--config',
        expect.stringMatching(ROOT_PASS_CONFIG),
        '--format',
        'json',
        '--quiet',
      ],
      timeoutMs: 1234,
    });
    for (const call of calls.slice(2)) {
      expect(call.args).toEqual([
        'dead-code',
        ...PROJECT_PASS_FILTER_ARGS,
        '--report-only',
        '--threads',
        '1',
        '--no-cache',
        '--format',
        'json',
        '--quiet',
      ]);
      expect(call.timeoutMs).toBe(1234);
    }
    expect(calls).toHaveLength(4);
  });

  it('resolves and verifies the engine once, before any pass, and runs nothing when that fails', async () => {
    const exec = vi.fn<AsyncProcessRunner>();
    vi.mocked(resolveNativeEngine).mockImplementationOnce(() => {
      throw new FallowRushError('FALLOW_RUSH_ENGINE_ERROR', 'failed verification');
    });
    await expect(scanPooled(repoOf(3), {}, { exec, gitExec })).rejects.toThrow(
      'failed verification',
    );
    expect(exec).not.toHaveBeenCalled();
    expect(resolveNativeEngine).toHaveBeenCalledTimes(1);
  });

  it('tells onTiming how long each step took, in order, a restarted run included', async () => {
    const repo = repoOf(2);
    let now = 0;
    const clock = (): number => (now += 5);
    let rootTries = 0;
    const exec: AsyncProcessRunner = async (_command, args, cwd) => {
      // The root pass (`--report-only --config <file> …`) stalls once; the watch starts it again.
      if (args.includes('--config') && rootTries++ === 0) {
        return { status: null, stdout: '', stderr: '', stalledAfterMs: 120_000 };
      }
      return resultFor(args, cwd);
    };
    const timings: StepTiming[] = [];
    await scanPooled(
      repo,
      {},
      {
        concurrency: 4,
        engine: STUB_ENGINE,
        exec,
        gitExec,
        clock,
        onTiming: (timing) => timings.push(timing),
      },
    );
    expect(timings.map(({ step }) => step)).toEqual([
      'git-scope',
      'engine',
      'config-path',
      'root-pass',
      'project-pass',
      'project-pass',
      'project-passes',
      'rollup',
    ]);
    expect(timings.every(({ ms }) => ms > 0)).toBe(true);
    expect(timings.find(({ step }) => step === 'root-pass')?.restarted).toBe(true);
    expect(timings.filter(({ restarted }) => restarted)).toHaveLength(1);
    expect(
      timings
        .filter(({ step }) => step === 'project-pass')
        .map(({ project }) => project)
        .toSorted(),
    ).toEqual(['p0', 'p1']);
    // The pool's own entry says how many passes ran and at most how many at once.
    expect(timings.find(({ step }) => step === 'project-passes')).toMatchObject({
      passes: 2,
      concurrency: 2,
    });
  });

  it('still times a pass that fails, before the failure reaches the caller', async () => {
    const repo = repoOf(2);
    const exec: AsyncProcessRunner = async (_command, args, cwd) => {
      if (path.basename(cwd) === 'p1') throw new Error('spawn failed');
      return resultFor(args, cwd);
    };
    const timings: StepTiming[] = [];
    await expect(
      scanPooled(
        repo,
        {},
        {
          concurrency: 1,
          engine: STUB_ENGINE,
          exec,
          gitExec,
          onTiming: (timing) => timings.push(timing),
        },
      ),
    ).rejects.toThrow('spawn failed');
    expect(
      timings.filter(({ step }) => step === 'project-pass').map(({ project }) => project),
    ).toEqual(['p0', 'p1']);
    expect(timings.at(-1)?.step).toBe('project-passes');
  });

  it('kills a pass that runs past its deadline and fails with FALLOW_RUSH_TIMEOUT', async () => {
    const repo = repoOf(1);
    // Stands in for a hung engine: node, sleeping for a minute. `--` keeps
    // node from reading fallow's flags as its own.
    const sleeper: NativeEngine = {
      command: process.execPath,
      prefixArgs: ['-e', 'setTimeout(() => {}, 60000)', '--'],
      verification: 'verified',
    };
    const started = Date.now();
    const error = await scanPooled(
      repo,
      {},
      { concurrency: 1, passTimeoutMs: 300, engine: sleeper, gitExec },
    ).catch((caught: unknown) => caught);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(error).toBeInstanceOf(FallowRushError);
    expect((error as FallowRushError).code).toBe('FALLOW_RUSH_TIMEOUT');
    expect((error as FallowRushError).exitCode).toBe(1);
    expect((error as FallowRushError).message).toContain(
      `did not finish within 0.3 s in ${repo.rushJsonFolder}`,
    );
  });
});

describe('runProcessAsync', () => {
  it('returns stdout, stderr and the exit code of a child that finishes in time', async () => {
    const result = await runProcessAsync(
      process.execPath,
      ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(1)'],
      os.tmpdir(),
      10_000,
    );
    expect(result).toEqual({ status: 1, signal: null, stdout: 'out', stderr: 'err' });
  });

  it('reports a spawn failure as an error, not as output', async () => {
    const result = await runProcessAsync(
      path.join(os.tmpdir(), 'no-such-fallow-binary'),
      [],
      os.tmpdir(),
      10_000,
    );
    expect(result.error).toBeInstanceOf(Error);
    expect(result.stdout).toBe('');
  });
});

describe('the process tree of a killed pass', () => {
  it('parses ps -A -o pid= -o ppid= and skips lines that are not two integers', () => {
    expect(
      parseProcessTable('    1     0\n  542     1\n\nPID PPID\n 43 x\n 7 1 9\n10\t542\n'),
    ).toEqual([
      { pid: 1, ppid: 0 },
      { pid: 542, ppid: 1 },
      { pid: 10, ppid: 542 },
    ]);
  });

  it('finds every descendant, parents before children, and nothing outside the tree', () => {
    const table = [
      { pid: 1, ppid: 0 },
      { pid: 100, ppid: 1 },
      { pid: 103, ppid: 101 },
      { pid: 101, ppid: 100 },
      { pid: 102, ppid: 100 },
      { pid: 104, ppid: 103 },
      { pid: 200, ppid: 1 },
      { pid: 201, ppid: 200 },
    ];
    expect(descendantPids(100, () => table)).toEqual([101, 102, 103, 104]);
    expect(descendantPids(104, () => table)).toEqual([]);
  });

  it('stops at a pid it has already seen, and returns nothing when the table cannot be read', () => {
    const loop = [
      { pid: 101, ppid: 100 },
      { pid: 100, ppid: 101 },
    ];
    expect(descendantPids(100, () => loop)).toEqual([101]);
    expect(descendantPids(100, () => undefined)).toEqual([]);
  });

  it('still kills the child when the table cannot be read', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
      stdio: 'ignore',
    });
    const closed = new Promise<NodeJS.Signals | null>((resolve) => {
      child.on('close', (_status, signal) => resolve(signal));
    });
    killProcessTree(child, () => undefined);
    expect(await closed).toBe('SIGKILL');
  });

  /** Whether `pid` still runs. A killed process its new parent has not reaped yet (a zombie) does
   * not. */
  function isRunning(pid: number): boolean {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
      encoding: 'utf8',
    }).stdout.trim();
    return stat !== '' && !stat.startsWith('Z');
  }

  it.skipIf(process.platform === 'win32')(
    'at the deadline, runProcessAsync kills the processes its child started, not just the child',
    async () => {
      const dir = tmp('fallow-tree-');
      const pidFile = path.join(dir, 'grandchild.pid');
      // The child starts a grandchild that ends its own wait after 20 s, records the grandchild's
      // pid, and then hangs. The grandchild's stdio is not the child's, as git's is not fallow's.
      const grandchild = 'setTimeout(() => {}, 20000)';
      const childScript = [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        `const g = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
        'setTimeout(() => {}, 20000);',
      ].join('\n');
      const result = await runProcessAsync(process.execPath, ['-e', childScript], dir, 2_000);
      expect(result.timedOutAfterMs).toBe(2_000);
      expect(fs.existsSync(pidFile), 'the child never started its grandchild').toBe(true);
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      const deadline = Date.now() + 2_000;
      while (isRunning(pid) && Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop -- a poll: each check waits for the one before.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(isRunning(pid), `grandchild ${pid} outlived its killed parent`).toBe(false);
    },
  );
});

// Two tests here run fallow's real verifier over the whole native binary (about 50 MB). On a Node
// without ML-DSA-65 in node:crypto (Node 22), fallow checks that signature with its bundled
// pure-JS verifier, about four times slower: one of the reasons the family test budget in
// vitest.config.ts is 30 s. The verifier is synchronous, so no timeout can interrupt it.
describe('resolveNativeEngine', () => {
  it('returns the verified native binary of the pinned fallow', () => {
    const engine = resolveNativeEngine();
    expect(fs.existsSync(engine.command)).toBe(true);
    expect(path.basename(engine.command)).toMatch(/^fallow(\.exe)?$/);
    expect(['verified', 'cached']).toContain(engine.verification);
  });

  it('fails closed, naming fallow’s code, when verification does not pass', () => {
    const verify = vi.fn<Verify>(() => ({ ok: false, code: 'digest-mismatch', message: 'bad' }));
    expect(() => resolveNativeEngine(locatePlatformPackage, verify)).toThrow(
      /failed verification \[digest-mismatch\]: bad\. No pass was run/,
    );
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('fails closed on a binary with one byte changed (fallow’s own verifier)', () => {
    const real = locatePlatformPackage();
    const copy = tmp('fallow-tamper-');
    for (const entry of fs.readdirSync(real.platformPkgDir)) {
      // Leave fallow's verification sentinel behind, so the copy is checked in full.
      if (entry.startsWith('.')) continue;
      fs.copyFileSync(path.join(real.platformPkgDir, entry), path.join(copy, entry));
    }
    const binary = path.join(copy, process.platform === 'win32' ? 'fallow.exe' : 'fallow');
    fs.chmodSync(binary, 0o755);
    const located = () => ({
      pkg: real.pkg,
      manifestPath: path.join(copy, 'package.json'),
      platformPkgDir: copy,
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FALLOW_VERIFY_CACHE_DIR: tmp('fallow-verify-cache-'),
    };
    delete env.FALLOW_SKIP_BINARY_VERIFY;

    // Positive control: the untouched copy verifies.
    expect(resolveNativeEngine(located, undefined, env).verification).toBe('verified');

    const bytes = fs.readFileSync(binary);
    bytes[Math.floor(bytes.length / 2)]! ^= 0xff;
    fs.writeFileSync(binary, bytes);
    for (const entry of fs.readdirSync(copy)) {
      if (entry.startsWith('.')) fs.rmSync(path.join(copy, entry), { force: true });
    }
    expect(() =>
      resolveNativeEngine(located, undefined, {
        ...env,
        FALLOW_VERIFY_CACHE_DIR: tmp('fallow-verify-cache-'),
      }),
    ).toThrow(/failed verification/);
  });
});

describe('parseConcurrency (Rush --parallelism semantics)', () => {
  it.each([
    ['4', 4],
    [' 2 ', 2],
    ['max', 16],
    ['50%', 8],
    ['1%', 1],
    ['100%', 16],
  ])('%j with 16 cores is %i', (raw, expected) => {
    expect(parseConcurrency(raw, 16, 'linux')).toBe(expected);
  });

  it('defaults to the core count, less one on Windows', () => {
    expect(parseConcurrency(undefined, 16, 'linux')).toBe(16);
    expect(parseConcurrency(undefined, 16, 'win32')).toBe(15);
    expect(parseConcurrency('', 1, 'win32')).toBe(1);
  });

  it.each(['0', '-1', '1.5', 'abc', '0%', '101%', 'max2'])('rejects %j', (raw) => {
    expect(() => parseConcurrency(raw, 16, 'linux')).toThrow(RangeError);
  });
});
