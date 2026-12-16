import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { realTmpDir } from './testing/realTmpDir.js';

// Mocked so the mcp-resolution-failure test below can force `fallowMcpBin`
// to throw without needing a physically broken install (module resolution
// is tied to the calling file's real location on disk, which an in-process
// test can't relocate) — the fake stands in for a broken autoinstaller
// state, exercising cliMain's own catch/exit-2 path directly.
vi.mock('./fallowBin.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fallowBin.js')>();
  return { ...actual, fallowMcpBin: vi.fn(actual.fallowMcpBin) };
});

// Mocked so the generic-runtime-error test below can force `scanPooled` to throw a
// plain Error without needing a genuinely broken repo — the fake stands in
// for a scan/report crash, exercising cliMain's non-ScopeConflictError catch
// branch (exit 1) directly.
vi.mock('./scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./scan.js')>();
  return { ...actual, scanPooled: vi.fn(actual.scanPooled) };
});

import { REPORT_OPTIONS, run as runFallow, type RunContext } from './cliMain.js';
import type { NativeEngine } from './engine.js';
import { FallowRushError } from './errors.js';
import { fallowMcpBin } from './fallowBin.js';
import { scanPooled } from './scan.js';
import type { Finding, Rollup } from './types.js';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(pkgDir, 'dist', 'cli.mjs');

/** Captures writes into a string instead of a real stream — lets tests drive
 * `run` in-process, no dist build and no child process required. */
function captureWriter(): { stream: Writable; text: () => string } {
  let text = '';
  const stream = new Writable({
    write(chunk, _enc, callback) {
      text += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => text };
}

async function runCliInProcess(
  args: string[],
  invokedFolder: string = process.cwd(),
  context: Partial<RunContext> = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  const stdout = captureWriter();
  const stderr = captureWriter();
  const status = await runFallow(args, {
    invokedFolder,
    ...context,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  return { status, stdout: stdout.text(), stderr: stderr.text() };
}

function cliRollup(options: {
  findings?: Finding[];
  unsupported?: Array<{ category: string; count: number }>;
}): Rollup {
  const findings = options.findings ?? [];
  return {
    generator: '@butshouldwe/rush-fallow-plugin',
    fallowVersion: '3.54.0',
    generatedAt: '2026-09-12T14:00:00.000Z',
    gitSha: 'a'.repeat(40),
    changedSince: null,
    base: null,
    projectsFilter: null,
    monorepo: {
      totalFindings: findings.length,
      byType: Object.fromEntries(findings.map((finding) => [finding.type, 1])),
      dupes: {},
      health: {},
      unsupported: options.unsupported ?? [],
      rushPlumbing: [],
      unattributed: [],
      accounting: {
        rootPass: { total: 0, mapped: 0, unsupported: 0, excluded: 0, inherited: 0 },
        projectPasses: { total: 0, mapped: 0, unsupported: 0, excluded: 0, inherited: 0 },
      },
    },
    projects:
      findings.length > 0
        ? [
            {
              project: 'web-app',
              projectFolder: 'projects/web-app',
              counts: {},
              findings,
            },
          ]
        : [],
  };
}

async function withRushRepo(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = realTmpDir('fallow-cli-');
  try {
    fs.writeFileSync(path.join(dir, 'rush.json'), JSON.stringify({ projects: [] }));
    await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('cli contract (in-process, no build required)', () => {
  it('--help exits 0 and documents every accepted flag', async () => {
    const { status, stdout } = await runCliInProcess(['--help']);
    expect(status).toBe(0);
    // Every option the CLI parses, read from the parser's own table, so a new one can't go undocumented.
    for (const flag of [...Object.keys(REPORT_OPTIONS).map((name) => `--${name}`), 'mcp']) {
      expect(stdout, flag).toContain(flag);
    }
    expect(stdout).toContain('Deprecated alias of --out');
    expect(stdout).toMatch(
      /Exit codes:\s+0 {2}ok\s+1 {2}fallow failed.*FALLOW_RUSH_ENGINE_ERROR.*FALLOW_RUSH_TIMEOUT.*FALLOW_RUSH_ACCOUNTING_MISMATCH.*\s+2 {2}usage\/config error.*FALLOW_RUSH_REF_NOT_APPLIED.*\s+3 {2}findings with --fail-on-findings/s,
    );
  });

  it('unknown flags exit 2 (usage error) with help on stderr', async () => {
    const { status, stderr } = await runCliInProcess(['--no-such-flag']);
    expect(status).toBe(2);
    expect(stderr).toContain('--no-such-flag');
    expect(stderr).toContain('Usage');
  });

  it('outside a Rush repo exits 2 with an actionable message', async () => {
    const tmp = realTmpDir('fallow-cli-');
    try {
      const { status, stderr } = await runCliInProcess([], tmp);
      expect(status).toBe(2);
      expect(stderr).toContain('rush.json');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('both --out and --report given exits 2 without running a scan', async () => {
    const tmp = realTmpDir('fallow-cli-');
    try {
      const { status, stderr } = await runCliInProcess(['--out', 'a', '--report', 'b'], tmp);
      expect(status).toBe(2);
      expect(stderr).toContain('cannot both be given');
      // proves it errored before findRushRepo ran (would otherwise be the
      // "outside a Rush repo" message, not the flag-conflict one)
      expect(stderr).not.toContain('Could not find rush.json');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('--base with --changed-since exits 2 without running a scan', async () => {
    const tmp = realTmpDir('fallow-cli-');
    try {
      const { status, stderr } = await runCliInProcess(
        ['--base', 'origin/main', '--changed-since', 'HEAD'],
        tmp,
      );
      expect(status).toBe(2);
      expect(stderr).toContain('--base and --changed-since cannot both be given');
      expect(stderr).not.toContain('Could not find rush.json');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('--report alone is still accepted (deprecated alias of --out)', async () => {
    const tmp = realTmpDir('fallow-cli-');
    try {
      const { status, stderr } = await runCliInProcess(['--report', 'somewhere'], tmp);
      // outside a Rush repo, so this still exits 2 - but via findRushRepo,
      // not the flag-conflict check, proving --report alone parses fine.
      expect(status).toBe(2);
      expect(stderr).toContain('rush.json');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('mcp with the fallow engine unresolvable exits 2 with autoinstaller guidance, no stack trace', async () => {
    vi.mocked(fallowMcpBin).mockImplementationOnce(() => {
      throw new Error("Cannot find module 'fallow/package.json'");
    });
    try {
      const { status, stderr } = await runCliInProcess(['mcp']);
      expect(status).toBe(2);
      expect(stderr).toContain("prepare the plugin's autoinstaller");
      expect(stderr).not.toContain('at ');
    } finally {
      vi.mocked(fallowMcpBin).mockClear();
    }
  });

  // Finding #15: the generic (non-ScopeConflictError) runtime branch at
  // cliMain.ts:185 had no test forcing it — a refactor could silently
  // mislabel a scan crash as exit 2 and nothing would catch it.
  it('a generic runtime error during scan (not a ScopeConflictError) exits 1', async () => {
    const tmp = realTmpDir('fallow-cli-');
    try {
      fs.writeFileSync(path.join(tmp, 'rush.json'), JSON.stringify({ projects: [] }));
      vi.mocked(scanPooled).mockImplementationOnce(() => {
        throw new Error('boom: unexpected scan failure');
      });
      const { status, stderr } = await runCliInProcess([], tmp);
      expect(status).toBe(1);
      expect(stderr).toContain('boom: unexpected scan failure');
    } finally {
      vi.mocked(scanPooled).mockClear();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a coded scan failure prints its code and exits with its exit code, gate or not', async () => {
    const tmp = realTmpDir('fallow-cli-');
    try {
      fs.writeFileSync(path.join(tmp, 'rush.json'), JSON.stringify({ projects: [] }));
      for (const [code, exitCode] of [
        ['FALLOW_RUSH_ENGINE_ERROR', 1],
        ['FALLOW_RUSH_ACCOUNTING_MISMATCH', 1],
        ['FALLOW_RUSH_REF_NOT_APPLIED', 2],
      ] as const) {
        for (const args of [[], ['--fail-on-findings']]) {
          vi.mocked(scanPooled).mockImplementationOnce(() => {
            throw new FallowRushError(code, 'what failed and what to do');
          });
          // eslint-disable-next-line no-await-in-loop -- each run consumes the next mocked scan.
          const { status, stdout, stderr } = await runCliInProcess(args, tmp);
          expect(status, `${code} ${args.join(' ')}`).toBe(exitCode);
          expect(stderr).toBe(`fallow-rush: ${code}: what failed and what to do\n`);
          expect(stdout).toBe('');
        }
      }
    } finally {
      vi.mocked(scanPooled).mockClear();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('passes --concurrency, --pass-timeout and --stall-timeout to the pooled scan, else RUSH_PARALLELISM and the defaults', async () => {
    try {
      await withRushRepo(async (dir) => {
        vi.mocked(scanPooled).mockResolvedValueOnce(cliRollup({}));
        const flagged = await runCliInProcess(
          ['--concurrency', '3', '--pass-timeout', '45', '--stall-timeout', '30'],
          dir,
          { parallelism: '1' },
        );
        expect(flagged.status).toBe(0);
        expect(vi.mocked(scanPooled).mock.lastCall?.[2]).toEqual({
          concurrency: 3,
          passTimeoutMs: 45_000,
          stallMs: 30_000,
          onStall: expect.any(Function),
          onEngine: expect.any(Function),
        });

        vi.mocked(scanPooled).mockResolvedValueOnce(cliRollup({}));
        expect((await runCliInProcess([], dir, { parallelism: 'max' })).status).toBe(0);
        expect(vi.mocked(scanPooled).mock.lastCall?.[2]).toEqual({
          concurrency: os.availableParallelism(),
          passTimeoutMs: 600_000,
          stallMs: 120_000,
          onStall: expect.any(Function),
          onEngine: expect.any(Function),
        });

        // 0 turns the watch off.
        vi.mocked(scanPooled).mockResolvedValueOnce(cliRollup({}));
        expect((await runCliInProcess(['--stall-timeout', '0'], dir)).status).toBe(0);
        expect(vi.mocked(scanPooled).mock.lastCall?.[2]?.stallMs).toBe(0);
      });
    } finally {
      vi.mocked(scanPooled).mockClear();
    }
  });

  it('refuses a scoped run onto a differently scoped report before it scans', async () => {
    try {
      await withRushRepo(async (dir) => {
        const reportDir = path.join(dir, 'common', 'temp', 'fallow-rush');
        fs.mkdirSync(reportDir, { recursive: true });
        fs.writeFileSync(
          path.join(reportDir, 'monorepo.json'),
          JSON.stringify({ projectsFilter: ['@x/a'] }),
        );
        vi.mocked(scanPooled).mockClear();
        // One after another: each run reads the same report folder.
        const projectRun = await runCliInProcess(['--project', '@x/b'], dir);
        const changedRun = await runCliInProcess(['--changed-since', 'HEAD~1'], dir);
        const baseRun = await runCliInProcess(['--base', 'main'], dir);
        for (const refused of [projectRun, changedRun, baseRun]) {
          expect(refused.status).toBe(2);
          expect(refused.stderr).toContain('this run is scoped to');
        }
        expect(vi.mocked(scanPooled)).not.toHaveBeenCalled();

        // The same scope, and an explicit --out, still reach the scan.
        vi.mocked(scanPooled).mockResolvedValueOnce(cliRollup({}));
        expect((await runCliInProcess(['--project', '@x/a'], dir)).status).toBe(0);
        vi.mocked(scanPooled).mockResolvedValueOnce(cliRollup({}));
        expect(
          (await runCliInProcess(['--project', '@x/b', '--out', 'elsewhere'], dir)).status,
        ).toBe(0);
        expect(vi.mocked(scanPooled)).toHaveBeenCalledTimes(2);
      });
    } finally {
      vi.mocked(scanPooled).mockClear();
    }
  });

  it('says on stderr which run stalled and was started again, and keeps the exit code', async () => {
    try {
      await withRushRepo(async (dir) => {
        vi.mocked(scanPooled).mockImplementationOnce(async (...args) => {
          args[2]?.onStall?.({
            args: ['dead-code', '--threads', '1', '--format', 'json', '--quiet'],
            cwd: '/repo/projects/lib\u001b[2J',
            stallMs: 120_000,
          });
          return cliRollup({});
        });
        const { status, stderr } = await runCliInProcess([], dir);
        expect(status).toBe(0);
        expect(stderr.split('\n').filter(Boolean)).toEqual([
          'fallow-rush: fallow dead-code --threads 1 --format json --quiet stopped making progress in ' +
            '/repo/projects/lib\\x1B[2J (no CPU in its process tree for 120 s); killed it and started it again',
        ]);
      });
    } finally {
      vi.mocked(scanPooled).mockClear();
    }
  });

  it('--timings prints each step on stderr, after a scan and after a failed one, and nothing without it', async () => {
    try {
      await withRushRepo(async (dir) => {
        const tell = (args: Parameters<typeof scanPooled>): void => {
          const onTiming = args[2]?.onTiming;
          onTiming?.({ step: 'git-scope', ms: 400 });
          onTiming?.({ step: 'root-pass', ms: 52_310, restarted: true });
          onTiming?.({ step: 'project-pass', ms: 1_500, project: '@x/fast' });
          onTiming?.({ step: 'project-pass', ms: 9_120, project: '@x/slow\u001b[2J' });
          onTiming?.({ step: 'project-passes', ms: 9_200, passes: 2, concurrency: 2 });
        };
        vi.mocked(scanPooled).mockImplementationOnce(async (...args) => {
          tell(args);
          return cliRollup({});
        });
        const timed = await runCliInProcess(['--timings'], dir);
        expect(timed.status).toBe(0);
        const lines = timed.stderr.split('\n').filter(Boolean);
        expect(lines.slice(0, 4)).toEqual([
          'fallow-rush: timings (wall time)',
          '  git scope        0.40 s',
          '  root pass        52.31 s (stalled once, started again)',
          '  project passes   9.20 s: 2 pass(es), at most 2 at once, 10.62 s summed; ' +
            'slowest: @x/slow\\x1B[2J 9.12 s, @x/fast 1.50 s',
        ]);
        expect(lines[4]).toMatch(/^ {2}reports written +\d+\.\d{2} s$/);
        expect(lines[5]).toMatch(/^ {2}total +\d+\.\d{2} s$/);
        expect(lines).toHaveLength(6);

        vi.mocked(scanPooled).mockImplementationOnce(async (...args) => {
          tell(args);
          throw new FallowRushError('FALLOW_RUSH_TIMEOUT', 'a pass did not finish');
        });
        const failed = await runCliInProcess(['--timings'], dir);
        expect(failed.status).toBe(1);
        expect(failed.stderr).toContain('fallow-rush: timings (wall time)\n  git scope');
        expect(failed.stderr).not.toContain('reports written');
        expect(failed.stderr).toContain('fallow-rush: FALLOW_RUSH_TIMEOUT: a pass did not finish');

        vi.mocked(scanPooled).mockImplementationOnce(async (...args) => {
          expect(args[2]?.onTiming).toBeUndefined();
          return cliRollup({});
        });
        const quiet = await runCliInProcess([], dir);
        expect(quiet.status).toBe(0);
        expect(quiet.stderr).toBe('');
      });
    } finally {
      vi.mocked(scanPooled).mockClear();
    }
  });

  it('--timings prints the steps in the scan’s order, and marks those that ran alongside the root pass', async () => {
    try {
      await withRushRepo(async (dir) => {
        vi.mocked(scanPooled).mockImplementationOnce(async (...args) => {
          const onTiming = args[2]?.onTiming;
          // A --base run: the listing and the pool end before the root pass does.
          onTiming?.({ step: 'git-scope', ms: 40 });
          onTiming?.({ step: 'changed-files', ms: 800, alongsideRootPass: true });
          onTiming?.({ step: 'project-pass', ms: 1_000, project: '@x/docs' });
          onTiming?.({
            step: 'project-passes',
            ms: 1_010,
            passes: 1,
            concurrency: 1,
            alongsideRootPass: true,
          });
          onTiming?.({ step: 'root-pass', ms: 5_200 });
          onTiming?.({ step: 'rollup', ms: 40 });
          return cliRollup({});
        });
        const timed = await runCliInProcess(['--timings'], dir);
        expect(timed.status).toBe(0);
        expect(timed.stderr.split('\n').filter(Boolean).slice(0, 6)).toEqual([
          'fallow-rush: timings (wall time)',
          '  git scope        0.04 s',
          '  root pass        5.20 s',
          '  changed files    0.80 s, alongside the root pass',
          '  project passes   1.01 s, alongside the root pass: 1 pass(es), at most 1 at once, 1.00 s summed; ' +
            'slowest: @x/docs 1.00 s',
          '  rollup           0.04 s',
        ]);
      });
    } finally {
      vi.mocked(scanPooled).mockClear();
    }
  });

  it('says on stderr which fallow build it used when it passed one over, and nothing otherwise', async () => {
    try {
      await withRushRepo(async (dir) => {
        const scanWith =
          (engine: NativeEngine) =>
          async (...args: Parameters<typeof scanPooled>) => {
            args[2]?.onEngine?.(engine);
            return cliRollup({});
          };
        vi.mocked(scanPooled).mockImplementationOnce(
          scanWith({
            command: '/x/fallow',
            prefixArgs: [],
            verification: 'verified',
            package: '@fallow-cli/linux-x64-musl',
            passedOver: [
              { pkg: '@fallow-cli/linux-x64-gnu', reason: 'needs glibc 2.30 or later\x1b[2J' },
            ],
          }),
        );
        const fellBack = await runCliInProcess([], dir);
        expect(fellBack.status).toBe(0);
        expect(fellBack.stderr).toBe(
          'fallow-rush: using @fallow-cli/linux-x64-musl: ' +
            '@fallow-cli/linux-x64-gnu needs glibc 2.30 or later\\x1B[2J\n',
        );

        vi.mocked(scanPooled).mockImplementationOnce(
          scanWith({
            command: '/x/fallow',
            prefixArgs: [],
            verification: 'verified',
            package: '@fallow-cli/linux-x64-gnu',
          }),
        );
        const direct = await runCliInProcess([], dir);
        expect(direct.status).toBe(0);
        expect(direct.stderr).toBe('');
      });
    } finally {
      vi.mocked(scanPooled).mockClear();
    }
  });

  it('a run from a subfolder writes the same default report as a run from the root', async () => {
    try {
      await withRushRepo(async (dir) => {
        const subfolder = path.join(dir, 'projects', 'app', 'src');
        fs.mkdirSync(subfolder, { recursive: true });
        const reportDir = path.join(dir, 'common', 'temp', 'fallow-rush');
        // The bin's shape (walk up from the invoked folder) and the plugin's
        // (Rush's repository root, whatever folder Rush was started from).
        for (const [invokedFolder, context] of [
          [dir, {}],
          [subfolder, {}],
          [subfolder, { repoRoot: dir }],
          [os.tmpdir(), { repoRoot: dir }],
        ] as const) {
          vi.mocked(scanPooled).mockResolvedValueOnce(cliRollup({}));
          // eslint-disable-next-line no-await-in-loop -- each run consumes the next mocked scan.
          const { status, stdout } = await runCliInProcess([], invokedFolder, context);
          expect(status, invokedFolder).toBe(0);
          expect(vi.mocked(scanPooled).mock.lastCall?.[0].rushJsonFolder).toBe(dir);
          expect(stdout).toContain(`reports: ${reportDir}\n`);
          expect(fs.existsSync(path.join(reportDir, 'monorepo.json'))).toBe(true);
          expect(fs.existsSync(path.join(subfolder, 'common'))).toBe(false);
          fs.rmSync(reportDir, { recursive: true });
        }
      });
    } finally {
      vi.mocked(scanPooled).mockClear();
    }
  });

  it.each([
    [['--concurrency', '0'], 'invalid concurrency "0"'],
    [['--concurrency', 'lots'], 'invalid concurrency "lots"'],
    [['--pass-timeout', '0'], 'invalid --pass-timeout "0"'],
    [['--pass-timeout', '1.5'], 'invalid --pass-timeout "1.5"'],
    [['--stall-timeout', '2.5'], 'invalid --stall-timeout "2.5"'],
    [['--stall-timeout', 'soon'], 'invalid --stall-timeout "soon"'],
  ])('%j is a usage error (exit 2) and runs no scan', async (args, message) => {
    await withRushRepo(async (dir) => {
      vi.mocked(scanPooled).mockClear();
      const { status, stderr } = await runCliInProcess(args, dir);
      expect(status).toBe(2);
      expect(stderr).toContain(message);
      expect(scanPooled).not.toHaveBeenCalled();
    });
  });

  it('an unresolved-import-only rollup exits 3 under --fail-on-findings', async () => {
    const unresolved: Finding = {
      type: 'unresolved-import',
      project: 'web-app',
      path: 'projects/web-app/src/index.ts',
      detail: 'import `./missing` cannot be resolved',
      source: 'root-pass',
    };
    await withRushRepo(async (dir) => {
      vi.mocked(scanPooled).mockResolvedValueOnce(cliRollup({ findings: [unresolved] }));
      const { status } = await runCliInProcess(['--fail-on-findings'], dir);
      expect(status).toBe(3);
    });
  });

  it('an unsupported-only rollup warns on stderr and exits 3 under --fail-on-findings', async () => {
    await withRushRepo(async (dir) => {
      vi.mocked(scanPooled).mockResolvedValueOnce(
        cliRollup({ unsupported: [{ category: 'policy_violations', count: 2 }] }),
      );
      const { status, stderr } = await runCliInProcess(['--fail-on-findings'], dir);
      expect(status).toBe(3);
      expect(stderr).toContain('unsupported Fallow finding categories: policy_violations (2)');
      expect(stderr.split('\n').filter(Boolean)).toHaveLength(1);
    });
  });

  it('warns on stderr where fallow reports a degraded analysis, and keeps the exit code', async () => {
    await withRushRepo(async (dir) => {
      const rollup = cliRollup({});
      rollup.monorepo.degraded = [
        {
          project: null,
          kind: 'malformed-tsconfig',
          path: 'tsconfig.json',
          message: 'Fix the JSONC.\u001b[2J',
        },
        {
          project: 'web-app',
          kind: 'node-modules-missing',
          path: 'apps/web/node_modules',
          message: "'node_modules' does not exist. Run pnpm install first.",
        },
      ];
      vi.mocked(scanPooled).mockResolvedValueOnce(rollup);
      const { status, stderr } = await runCliInProcess(['--fail-on-findings'], dir);
      // A degraded pass is reported, not failed: the exit code is still the findings'.
      expect(status).toBe(0);
      expect(stderr.split('\n').filter(Boolean)).toEqual([
        'fallow-rush: Fallow reports a degraded analysis in 2 place(s) (project passes: 1, root pass: 1):',
        "  web-app: node-modules-missing at apps/web/node_modules: 'node_modules' does not exist. Run pnpm install first.",
        '  root pass: malformed-tsconfig at tsconfig.json: Fix the JSONC.\\x1B[2J',
      ]);

      // Control: the same run with nothing degraded writes nothing to stderr.
      vi.mocked(scanPooled).mockResolvedValueOnce(cliRollup({}));
      const clean = await runCliInProcess(['--fail-on-findings'], dir);
      expect(clean.status).toBe(0);
      expect(clean.stderr).toBe('');
    });
  });

  it('lists at most ten degraded passes on stderr and points to the report for the rest', async () => {
    await withRushRepo(async (dir) => {
      const rollup = cliRollup({});
      rollup.monorepo.degraded = Array.from({ length: 12 }, (_, index) => ({
        project: `lib-${String(index).padStart(2, '0')}`,
        kind: 'node-modules-missing',
        path: `libs/${index}/node_modules`,
        message: 'Run pnpm install first.',
      }));
      vi.mocked(scanPooled).mockResolvedValueOnce(rollup);
      const { status, stderr } = await runCliInProcess([], dir);
      expect(status).toBe(0);
      const lines = stderr.split('\n').filter(Boolean);
      expect(lines[0]).toContain(
        'degraded analysis in 12 place(s) (project passes: 12, root pass: 0)',
      );
      expect(lines.slice(1, 11).map((line) => line.split(':')[0])).toEqual(
        Array.from({ length: 10 }, (_, index) => `  lib-${String(index).padStart(2, '0')}`),
      );
      expect(lines[11]).toBe(
        `  … and 2 more, listed in ${path.join(dir, 'common', 'temp', 'fallow-rush', 'monorepo.md')}`,
      );
      expect(lines).toHaveLength(12);
      // The report it points to lists all twelve.
      const md = fs.readFileSync(
        path.join(dir, 'common', 'temp', 'fallow-rush', 'monorepo.md'),
        'utf8',
      );
      expect(md.match(/^- project pass for /gm)).toHaveLength(12);
    });
  });

  it('lists a degraded project pass before the root pass, however many root-pass notes there are', async () => {
    await withRushRepo(async (dir) => {
      const rollup = cliRollup({});
      // A large repository's root pass carries dozens of notes on its own config on every run.
      const notes = Array.from({ length: 60 }, (_, index) => ({
        project: null,
        kind: 'glob-matched-no-package-json',
        path: `docs/d${String(index).padStart(2, '0')}`,
        message: 'Add a package.json, narrow the pattern, or ignore it.',
      }));
      rollup.monorepo.degraded = [
        ...notes,
        {
          project: 'dep-watch',
          kind: 'node-modules-missing',
          path: 'tools/dep-watch/node_modules',
          message: "'node_modules' does not exist.",
        },
      ];
      vi.mocked(scanPooled).mockResolvedValueOnce(rollup);
      const { status, stderr } = await runCliInProcess([], dir);
      expect(status).toBe(0);
      const lines = stderr.split('\n').filter(Boolean);
      expect(lines.slice(0, 2)).toEqual([
        'fallow-rush: Fallow reports a degraded analysis in 61 place(s) (project passes: 1, root pass: 60):',
        "  dep-watch: node-modules-missing at tools/dep-watch/node_modules: 'node_modules' does not exist.",
      ]);
      expect(lines.slice(2, 11).map((line) => line.split(':')[0])).toEqual(
        Array.from({ length: 9 }, () => '  root pass'),
      );
      expect(lines[11]).toBe(
        `  … and 51 more, listed in ${path.join(dir, 'common', 'temp', 'fallow-rush', 'monorepo.md')}`,
      );
      expect(lines).toHaveLength(12);
      // The report keeps fallow's own order, root pass first.
      expect(rollup.monorepo.degraded[0]?.project).toBeNull();
    });
  });

  it('escapes terminal control bytes in human-readable finding details', async () => {
    const finding: Finding = {
      type: 'unresolved-import',
      project: 'web-app',
      path: 'projects/web-app/src/index.ts',
      detail: 'poison\x1b[2Jstill visible',
      source: 'root-pass',
    };
    await withRushRepo(async (dir) => {
      vi.mocked(scanPooled).mockResolvedValueOnce(cliRollup({ findings: [finding] }));
      const { status, stdout } = await runCliInProcess([], dir);
      expect(status).toBe(0);
      expect(stdout).not.toContain('\x1b');
      expect(stdout).toContain('poison\\x1B[2Jstill visible');
    });
  });

  it('escapes C1 terminal controls (incl. CSI U+009B) in human-readable output', async () => {
    const finding: Finding = {
      type: 'unresolved-import',
      project: 'web-app',
      path: 'projects/web-app/src/index.ts',
      detail: 'poison\u009b2Kstill visible\u0085next',
      source: 'root-pass',
    };
    await withRushRepo(async (dir) => {
      vi.mocked(scanPooled).mockResolvedValueOnce(cliRollup({ findings: [finding] }));
      const { status, stdout } = await runCliInProcess([], dir);
      expect(status).toBe(0);
      expect(stdout).not.toContain('\u009b');
      expect(stdout).not.toContain('\u0085');
      expect(stdout).toContain('poison\\x9B2Kstill visible\\x85next');
    });
  });

  it('declares rush fallow-report serialized while leaving fallow-mcp simultaneous-safe', () => {
    const commandLine = JSON.parse(
      fs.readFileSync(path.join(pkgDir, 'command-line.json'), 'utf8'),
    ) as { commands: Array<{ name: string; safeForSimultaneousRushProcesses: boolean }> };
    expect(
      commandLine.commands.find((command) => command.name === 'fallow-report')
        ?.safeForSimultaneousRushProcesses,
    ).toBe(false);
    expect(
      commandLine.commands.find((command) => command.name === 'fallow-mcp')
        ?.safeForSimultaneousRushProcesses,
    ).toBe(true);
  });

  // Failure class: a consumer repo that already defines a `fallow` command
  // (commonly a phased per-project command) cannot load the plugin, because
  // Rush refuses duplicate command names. Every parameter must also follow
  // the rename, or Rush rejects the file for an unknown associated command.
  it('declares no command named fallow, and binds every parameter to a declared command', () => {
    const commandLine = JSON.parse(
      fs.readFileSync(path.join(pkgDir, 'command-line.json'), 'utf8'),
    ) as {
      commands: Array<{ name: string }>;
      parameters: Array<{ longName: string; associatedCommands: string[] }>;
    };
    const names = commandLine.commands.map((command) => command.name);
    expect(names).toEqual(['fallow-report', 'fallow-mcp']);
    for (const parameter of commandLine.parameters) {
      for (const command of parameter.associatedCommands) {
        expect(names, parameter.longName).toContain(command);
      }
    }
  });

  // One dist smoke per plugin, proving the built bin still works end to end.
  // Skips (rather than fails) when dist/ hasn't been built, so a build-free
  // `vitest run` still passes — see plan 004.
  describe.skipIf(!fs.existsSync(cliPath))('dist smoke', () => {
    function runCliDist(
      args: string[],
      cwd: string = pkgDir,
      env: NodeJS.ProcessEnv = {},
    ): { status: number | null; stdout: string; stderr: string } {
      const result = spawnSync(process.execPath, [cliPath, ...args], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, ...env },
      });
      return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    }

    it('--help exits 0 via the built dist/cli.mjs', () => {
      const { status, stdout } = runCliDist(['--help']);
      expect(status).toBe(0);
      expect(stdout).toContain('--fail-on-findings');
    });

    it('the bin looks for rush.json from RUSH_INVOKED_FOLDER when set, else its working directory', async () => {
      const elsewhere = realTmpDir('fallow-cli-');
      try {
        await withRushRepo(async (dir) => {
          // RUSH_INVOKED_FOLDER wins over the working directory (a Rush repo here).
          const invoked = runCliDist(['--project', 'none'], dir, {
            RUSH_INVOKED_FOLDER: elsewhere,
          });
          expect(invoked.status).toBe(2);
          expect(invoked.stderr).toContain(`Could not find rush.json in "${elsewhere}"`);
          // Without it, the working directory is the start.
          const env = { ...process.env };
          delete env.RUSH_INVOKED_FOLDER;
          const result = spawnSync(process.execPath, [cliPath], {
            cwd: elsewhere,
            encoding: 'utf8',
            env,
          });
          expect(result.status).toBe(2);
          expect(result.stderr).toContain('Could not find rush.json in');
          expect(result.stderr).toContain(path.basename(elsewhere));
        });
      } finally {
        fs.rmSync(elsewhere, { recursive: true, force: true });
      }
    });
  });
});
