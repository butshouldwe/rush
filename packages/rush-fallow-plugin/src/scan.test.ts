import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scan, type ProcessRunner } from './scan.js';
import { PROJECT_PASS_FILTER_ARGS } from './categories.js';
import { FallowRushError } from './errors.js';
import { fallowBin } from './fallowBin.js';
import type { RushRepo } from './types.js';
import { realTmpDir } from './testing/realTmpDir.js';

const projects = [
  { packageName: 'lib-c', projectFolder: 'projects/lib-c' },
  { packageName: 'lib-d', projectFolder: 'projects/lib-d' },
  { packageName: 'web-app', projectFolder: 'projects/web-app' },
];

const tmpDirs: string[] = [];
function tmp(): string {
  const dir = realTmpDir('fallow-scan-');
  tmpDirs.push(dir);
  return dir;
}

function repoFixture(): RushRepo {
  const rushJsonFolder = tmp();
  for (const project of projects) {
    fs.mkdirSync(path.join(rushJsonFolder, project.projectFolder), { recursive: true });
  }
  return { rushJsonFolder, projects };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Fake fallow: root pass reports a cross-package cycle + one unused export;
 * per-project passes report one unused dependency for web-app only. */
const fakeExec: ProcessRunner = (bin, args, cwd) => {
  if (bin === 'git') return { status: 0, stdout: 'c'.repeat(40), stderr: '' };
  // fallow's own bin is a Node-shebang launcher script; on Windows a direct
  // shell:false spawn of it fails (shebangs are POSIX-only), so runFallow
  // launches it through node itself: bin becomes process.execPath and the
  // launcher script path is prepended to args.
  expect(bin).toBe(process.execPath);
  expect(args[0]).toBe(fallowBin());
  if (args[1] === 'dead-code') {
    const isWebApp = cwd.endsWith('web-app');
    return {
      status: isWebApp ? 1 : 0,
      stdout: JSON.stringify({
        kind: 'dead-code',
        schema_version: 11,
        total_issues: isWebApp ? 1 : 0,
        summary: {},
        unused_files: [],
        unused_exports: [],
        unused_dependencies: isWebApp
          ? [{ package_name: 'mri', path: 'package.json', location: 'dependencies' }]
          : [],
        circular_dependencies: [],
      }),
      stderr: '',
    };
  }
  return {
    status: 0,
    stdout: JSON.stringify({
      kind: 'combined',
      schema_version: 16,
      check: {
        total_issues: 2,
        summary: {},
        unused_files: [],
        unused_exports: [{ path: 'projects/lib-c/src/index.js', export_name: 'dead' }],
        unused_dependencies: [],
        circular_dependencies: [
          {
            files: ['projects/lib-c/src/index.js', 'projects/lib-d/src/index.js'],
            is_cross_package: true,
          },
        ],
      },
      dupes: { stats: { clone_groups: 2, duplication_percentage: 12.5 } },
      health: {
        summary: { files_analyzed: 9, coverage_model: 'static_estimated', max_crap_threshold: 30 },
      },
    }),
    stderr: '',
  };
};

describe('scan (orchestration via injected runner)', () => {
  it('full run: distinct-problem aggregates, real dupes/health shapes, null filter', () => {
    const rollup = scan(repoFixture(), {}, fakeExec);
    expect(rollup.projectsFilter).toBeNull();
    // 1 unused export + 1 cycle (distinct) + 1 unused dep
    expect(rollup.monorepo.totalFindings).toBe(3);
    expect(rollup.monorepo.byType['circular-dependency']).toBe(1);
    expect(rollup.monorepo.dupes).toEqual({ 'clone-groups': 2, 'duplication-percentage': 12.5 });
    expect(rollup.monorepo.health).toEqual({ 'files-analyzed': 9 });
    expect(rollup.gitSha).toBe('c'.repeat(40));
  });

  it('narrowed run records the filter, narrows counts, keeps monorepo-wide sections', () => {
    const rollup = scan(repoFixture(), { projects: ['web-app'] }, fakeExec);
    expect(rollup.projectsFilter).toEqual(['web-app']);
    expect(rollup.projects.map((p) => p.project)).toEqual(['web-app']);
    expect(rollup.monorepo.totalFindings).toBe(1);
    expect(rollup.monorepo.byType).toEqual({ 'unused-dependency': 1 });
    // monorepo-wide sections are not project-attributed and survive narrowing
    expect(rollup.monorepo.dupes['clone-groups']).toBe(2);
    expect(rollup.monorepo.health['files-analyzed']).toBe(9);
  });

  it('narrowed to both cycle members still counts the cycle once in aggregates', () => {
    const rollup = scan(repoFixture(), { projects: ['lib-c', 'lib-d'] }, fakeExec);
    expect(rollup.monorepo.byType['circular-dependency']).toBe(1);
    const cycles = rollup.projects
      .flatMap((p) => p.findings)
      .filter((f) => f.type === 'circular-dependency');
    expect(cycles).toHaveLength(2); // per-project attribution intact
  });

  it('rejects unknown --project names with a capped known-project list', () => {
    const bigRepo: RushRepo = {
      rushJsonFolder: '/repo',
      projects: Array.from({ length: 40 }, (_, i) => ({
        packageName: `pkg-${String(i).padStart(2, '0')}`,
        projectFolder: `projects/pkg-${i}`,
      })),
    };
    let message = '';
    try {
      scan(bigRepo, { projects: ['nope'] }, fakeExec);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('--project "nope" is not a Rush project');
    expect(message).toContain('(25 more)');
    expect(message.length).toBeLessThan(500);
  });

  it('surfaces a legible error when fallow emits no JSON', () => {
    const brokenExec: ProcessRunner = (bin) =>
      bin === 'git'
        ? { status: 0, stdout: 'c'.repeat(40), stderr: '' }
        : { status: 3, stdout: '', stderr: 'fallow: catastrophic failure' };
    expect(() => scan(repoFixture(), {}, brokenExec)).toThrow(
      /produced no JSON \(exit 3\).*catastrophic/s,
    );
  });

  it('runs a normal nested Rush project from its real contained directory', () => {
    const repo = repoFixture();
    const seen: string[] = [];
    const exec: ProcessRunner = (bin, args, cwd) => {
      seen.push(cwd);
      return fakeExec(bin, args, cwd);
    };
    scan(repo, { projects: ['web-app'] }, exec);
    expect(seen).toContain(fs.realpathSync(path.join(repo.rushJsonFolder, 'projects/web-app')));
  });

  it('refuses a project folder that resolves through .. to a sibling directory', () => {
    const base = tmp();
    const rushJsonFolder = path.join(base, 'repo');
    fs.mkdirSync(rushJsonFolder);
    fs.mkdirSync(path.join(base, 'sibling'));
    const traversalRepo: RushRepo = {
      rushJsonFolder,
      projects: [{ packageName: 'escape', projectFolder: '../sibling' }],
    };
    expect(() => scan(traversalRepo, {}, fakeExec)).toThrow(
      /project "escape".*resolves outside the Rush repository/s,
    );
  });

  it('refuses a symlinked project directory that resolves outside the repository', () => {
    const base = tmp();
    const rushJsonFolder = path.join(base, 'repo');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(rushJsonFolder, 'projects'), { recursive: true });
    fs.mkdirSync(outside);
    fs.symlinkSync(
      outside,
      path.join(rushJsonFolder, 'projects', 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const symlinkRepo: RushRepo = {
      rushJsonFolder,
      projects: [{ packageName: 'linked', projectFolder: 'projects/linked' }],
    };
    expect(() => scan(symlinkRepo, {}, fakeExec)).toThrow(
      /project "linked".*resolves outside the Rush repository/s,
    );
  });

  it('names the project and path when its directory is missing', () => {
    const rushJsonFolder = tmp();
    const missingRepo: RushRepo = {
      rushJsonFolder,
      projects: [{ packageName: 'missing', projectFolder: 'projects/missing' }],
    };
    expect(() => scan(missingRepo, {}, fakeExec)).toThrow(
      /project "missing".*projects[/\\]missing.*cannot be resolved/s,
    );
  });
});

/** A runner whose root pass returns `root` and whose project passes run the
 * default fake; git answers as usual. */
function rootReturns(root: ReturnType<ProcessRunner>): ProcessRunner {
  return (bin, args, cwd) =>
    bin === 'git' || args[1] === 'dead-code' ? fakeExec(bin, args, cwd) : root;
}

function scanError(run: () => unknown): FallowRushError {
  try {
    run();
  } catch (error) {
    if (error instanceof FallowRushError) return error;
    throw error;
  }
  throw new Error('expected the scan to fail');
}

describe('scan fails closed on what fallow reports', () => {
  it('rejects fallow’s error document instead of reading it as zero findings', () => {
    const error = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({
          status: 2,
          stdout: JSON.stringify({
            error: true,
            message: 'invalid type: integer, expected a sequence in /repo/.fallowrc.json',
            exit_code: 2,
            code: 'FALLOW_CONFIG_INVALID',
            help: 'Fix the config.',
          }),
          stderr: '',
        }),
      ),
    );
    expect(error.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(error.exitCode).toBe(1);
    expect(error.message).toMatch(
      /failed in .* \(exit 2\) \[FALLOW_CONFIG_INVALID\]: invalid type/,
    );
    expect(error.message).toContain('Fix the config.');
  });

  it('rejects an error document even when fallow exits 0', () => {
    const error = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({ status: 0, stdout: '{"error":true,"message":"boom"}', stderr: '' }),
      ),
    );
    expect(error.message).toContain('boom');
  });

  it('rejects a JSON result with an exit code other than 0 or 1', () => {
    const error = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({ status: 101, stdout: '{"kind":"combined","check":{}}', stderr: 'panicked' }),
      ),
    );
    expect(error.message).toMatch(/exited 101 .*only exit codes 0 and 1 carry a result.*panicked/s);
  });

  it('names the signal when fallow is killed', () => {
    const error = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' }),
      ),
    );
    expect(error.message).toContain('produced no JSON');
    const withJson = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({ status: null, signal: 'SIGKILL', stdout: '{"kind":"combined"}', stderr: '' }),
      ),
    );
    expect(withJson.message).toContain('was killed by SIGKILL');
  });

  it('rejects a report of the wrong kind', () => {
    const error = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({ status: 0, stdout: '{"kind":"health","check":{}}', stderr: '' }),
      ),
    );
    expect(error.message).toContain('returned a "health" document');
    expect(error.message).toContain('expected "combined"');
  });

  it('rejects a combined report without a dead-code section', () => {
    const error = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({ status: 0, stdout: '{"kind":"combined","schema_version":16}', stderr: '' }),
      ),
    );
    expect(error.message).toContain('no dead-code section');
  });

  it('rejects a report at a schema version this build does not read', () => {
    const rootError = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({
          status: 0,
          stdout: '{"kind":"combined","schema_version":17,"check":{"total_issues":0}}',
          stderr: '',
        }),
      ),
    );
    expect(rootError.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(rootError.message).toMatch(
      /"combined" report at schema_version 17 .*this build reads 16/,
    );

    const projectError = scanError(() =>
      scan(repoFixture(), {}, (bin, args, cwd) => {
        const base = fakeExec(bin, args, cwd);
        if (args[1] !== 'dead-code') return base;
        const { schema_version: _dropped, ...document } = JSON.parse(base.stdout) as Record<
          string,
          unknown
        >;
        return { ...base, stdout: JSON.stringify(document) };
      }),
    );
    expect(projectError.message).toMatch(/"dead-code" report at schema_version null .*reads 11/);
  });

  it('a --changed-since ref fallow did not apply exits 2 with fallow’s reason', () => {
    const notApplied = {
      'changed-since': {
        status: 'not-applied',
        affects: 'scope',
        requested: 'origin/main',
        reason: 'git-failed',
        message: "--changed-since 'origin/main' was ignored because fatal: bad revision",
      },
    };
    const runner: ProcessRunner = (bin, args, cwd) => {
      const base = fakeExec(bin, args, cwd);
      if (bin === 'git') return base;
      const document = JSON.parse(base.stdout) as Record<string, unknown>;
      return { ...base, stdout: JSON.stringify({ ...document, request_outcomes: notApplied }) };
    };
    const error = scanError(() => scan(repoFixture(), { changedSince: 'origin/main' }, runner));
    expect(error.code).toBe('FALLOW_RUSH_REF_NOT_APPLIED');
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain('"origin/main" was not applied (git-failed)');
    expect(error.message).toContain('analysed the whole repository');
    expect(error.message).toContain('bad revision');
  });

  it('a requested --changed-since that fallow says nothing about fails closed', () => {
    const error = scanError(() => scan(repoFixture(), { changedSince: 'HEAD' }, fakeExec));
    expect(error.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(error.message).toContain('did not report whether --changed-since was applied');
  });

  it('restricts the project pass to dependency hygiene and forwards --changed-since', () => {
    const applied = { 'changed-since': { status: 'applied', affects: 'scope', requested: 'HEAD' } };
    const projectArgs: string[][] = [];
    const runner: ProcessRunner = (bin, args, cwd) => {
      const base = fakeExec(bin, args, cwd);
      if (bin === 'git') return base;
      if (args[1] === 'dead-code') projectArgs.push(args.slice(1));
      const document = JSON.parse(base.stdout) as Record<string, unknown>;
      return { ...base, stdout: JSON.stringify({ ...document, request_outcomes: applied }) };
    };
    const rollup = scan(repoFixture(), { changedSince: 'HEAD', projects: ['web-app'] }, runner);
    expect(rollup.changedSince).toBe('HEAD');
    expect(projectArgs).toEqual([
      [
        'dead-code',
        ...PROJECT_PASS_FILTER_ARGS,
        '--changed-since',
        'HEAD',
        '--format',
        'json',
        '--quiet',
      ],
    ]);
  });

  it('lists the root files only when a project pass points at a source file', () => {
    const calls: string[] = [];
    const runner: ProcessRunner = (bin, args, cwd) => {
      if (bin !== 'git') calls.push(args[1] ?? '');
      if (args[1] === 'list') {
        return {
          status: 0,
          stdout: JSON.stringify({ file_count: 1, files: ['projects/web-app/src/index.js'] }),
          stderr: '',
        };
      }
      if (args[1] === 'dead-code' && cwd.endsWith('web-app')) {
        return {
          status: 1,
          stdout: JSON.stringify({
            kind: 'dead-code',
            schema_version: 11,
            total_issues: 2,
            unlisted_dependencies: [
              { package_name: 'kept', imported_from: [{ path: 'src/index.js', line: 1, col: 0 }] },
              {
                package_name: 'ignored',
                imported_from: [{ path: 'fixtures/x/index.js', line: 1, col: 0 }],
              },
            ],
          }),
          stderr: '',
        };
      }
      return fakeExec(bin, args, cwd);
    };
    const rollup = scan(repoFixture(), {}, runner);
    expect(calls.filter((call) => call === 'list')).toHaveLength(1);
    const webApp = rollup.projects.find((p) => p.project === 'web-app')!;
    expect(webApp.findings.map((f) => f.detail)).toEqual([
      '`kept` is imported but not declared in package.json',
    ]);
    expect(rollup.monorepo.accounting.projectPasses.excluded).toBe(1);

    calls.length = 0;
    scan(repoFixture(), {}, fakeExec);
    expect(calls).not.toContain('list');
  });
});
