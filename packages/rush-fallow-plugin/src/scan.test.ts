import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  baseScope,
  DEAD_CODE_ONLY_ARGS,
  REPORT_ONLY_ARGS,
  scan,
  scanPooled,
  type AsyncProcessRunner,
  type ProcessRunner,
  type StepTiming,
} from './scan.js';
import type { NativeEngine } from './engine.js';
import { PROJECT_PASS_FILTER_ARGS } from './categories.js';
import { FallowRushError } from './errors.js';
import { fallowBin } from './fallowBin.js';
import type { FallowCheckFinding, RushRepo } from './types.js';
import { noRepoConfig, ROOT_PASS_CONFIG } from './testing/fallowConfig.js';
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

/** Fake fallow 4.1.0: root pass reports a cross-package cycle + one unused export;
 * per-project passes report one unused dependency for web-app only. */
const fakeExec: ProcessRunner = (bin, args, cwd) => {
  if (bin === 'git') return { status: 0, stdout: 'c'.repeat(40), stderr: '' };
  expect(bin).toBe(process.execPath);
  expect(args[0]).toBe(fallowBin());
  const config = noRepoConfig(args);
  if (config) return config;
  if (args[1] === 'dead-code') {
    const isWebApp = cwd.endsWith('web-app');
    return {
      status: 0,
      stdout: JSON.stringify({
        kind: 'dead-code',
        protocol_version: 1,
        schema_version: 1,
        total_findings: isWebApp ? 1 : 0,
        summary: {
          total_findings: isWebApp ? 1 : 0,
          by_rule: isWebApp ? { 'unused-dependency': 1 } : {},
        },
        findings: isWebApp
          ? [
              {
                rule: 'unused-dependency',
                details: { package_name: 'mri', path: 'package.json', location: 'dependencies' },
              },
            ]
          : [],
      }),
      stderr: '',
    };
  }
  return {
    status: 0,
    stdout: JSON.stringify({
      kind: 'combined',
      protocol_version: 1,
      schema_version: 1,
      dead_code: {
        schema_version: 1,
        total_findings: 1,
        summary: { total_findings: 1, by_rule: { 'unused-export': 1 } },
        findings: [
          {
            rule: 'unused-export',
            details: { path: 'projects/lib-c/src/index.js', export_name: 'dead' },
          },
        ],
      },
      architecture: {
        schema_version: 1,
        total_findings: 1,
        summary: { total_findings: 1, by_rule: { 'circular-dependency': 1 } },
        findings: [
          {
            rule: 'circular-dependency',
            details: {
              files: ['projects/lib-c/src/index.js', 'projects/lib-d/src/index.js'],
              is_cross_package: true,
            },
          },
        ],
      },
      duplication: { schema_version: 1, stats: { clone_groups: 2, duplication_percentage: 12.5 } },
      health: {
        schema_version: 1,
        summary: {
          files_analyzed: 9,
          coverage_model: 'static_estimated',
          max_crap_threshold: 30,
          by_rule: {},
          total_findings: 0,
        },
      },
    }),
    stderr: '',
  };
};

/** A flag and the argument after it, as a run passed them. */
function pair(args: string[], flag: string): string[] {
  return args.slice(args.indexOf(flag), args.indexOf(flag) + 2);
}

describe('scan (orchestration via injected runner)', () => {
  it('full run: distinct-problem aggregates, real duplication/health shapes, null filter', () => {
    const rollup = scan(repoFixture(), {}, fakeExec);
    expect(rollup.projectsFilter).toBeNull();
    // 1 unused export + 1 cycle (distinct) + 1 unused dep
    expect(rollup.monorepo.totalFindings).toBe(3);
    expect(rollup.monorepo.byType['circular-dependency']).toBe(1);
    expect(rollup.monorepo.dupes).toEqual({ 'clone-groups': 2, 'duplication-percentage': 12.5 });
    expect(rollup.monorepo.health).toEqual({ 'files-analyzed': 9 });
    expect(rollup.gitSha).toBe('c'.repeat(40));
  });

  it('narrowed run records the filter, narrows counts, computes no dupes or health', () => {
    const rollup = scan(repoFixture(), { projects: ['web-app'] }, fakeExec);
    expect(rollup.projectsFilter).toEqual(['web-app']);
    expect(rollup.projects.map((p) => p.project)).toEqual(['web-app']);
    expect(rollup.monorepo.totalFindings).toBe(1);
    expect(rollup.monorepo.byType).toEqual({ 'unused-dependency': 1 });
    // Duplication and health are monorepo-wide and attributed to no project:
    // a narrowed run does not compute them, even when fallow returns them.
    expect(rollup.monorepo.dupes).toEqual({});
    expect(rollup.monorepo.health).toEqual({});
  });

  it('a narrowed root pass asks fallow for dead-code,architecture with --report-only; a full one asks for everything with --report-only', () => {
    const rootArgs = (filter: string[] | undefined, changedSince?: string): string[] => {
      const seen: string[][] = [];
      const applied = changedSince
        ? { 'changed-since': { status: 'applied', affects: 'scope', requested: changedSince } }
        : undefined;
      const runner: ProcessRunner = (bin, args, cwd) => {
        const result = fakeExec(bin, args, cwd);
        if (bin === 'git' || noRepoConfig(args) || args[1] === 'project') return result;
        if (args[1] !== 'dead-code') seen.push(args.slice(1));
        if (!applied) return result;
        const document = JSON.parse(result.stdout) as Record<string, unknown>;
        return { ...result, stdout: JSON.stringify({ ...document, request_outcomes: applied }) };
      };
      scan(repoFixture(), { projects: filter, changedSince }, runner);
      expect(seen).toHaveLength(1);
      return seen[0]!;
    };
    const narrowed = rootArgs(['web-app']);
    expect(pair(narrowed, '--only-analyses')).toEqual([...DEAD_CODE_ONLY_ARGS]);
    expect(narrowed).toContain('--report-only');
    const full = rootArgs(undefined);
    expect(full).not.toContain('--only-analyses');
    expect(full).toContain('--report-only');
    const narrowedSince = rootArgs(['web-app'], 'HEAD');
    expect(pair(narrowedSince, '--only-analyses')).toEqual([
      '--only-analyses',
      'dead-code,architecture',
    ]);
    expect(pair(narrowedSince, '--changed-since')).toEqual(['--changed-since', 'HEAD']);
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
    bin === 'git' || args[1] === 'dead-code' || noRepoConfig(args)
      ? fakeExec(bin, args, cwd)
      : root;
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
  it('rejects fallow’s exit 2 error document instead of reading it as zero findings', () => {
    const error = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({
          status: 2,
          stdout: JSON.stringify({
            protocol_version: 1,
            schema_version: 1,
            error: true,
            message:
              "unknown rule 'test-only-exports' in rules of /repo/.fallowrc.json. Use 'test-only-export'.",
            exit_code: 2,
            code: 'FALLOW_CONFIG_INVALID',
            help: 'Run `fallow migrate v4 --write`.',
          }),
          stderr: '',
        }),
      ),
    );
    expect(error.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(error.exitCode).toBe(1);
    expect(error.message).toMatch(
      /failed in .* \(exit 2\) \[FALLOW_CONFIG_INVALID\]: unknown rule 'test-only-exports'/,
    );
    expect(error.message).toContain('fallow migrate v4 --write');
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
        rootReturns({
          status: 101,
          stdout: '{"kind":"combined","schema_version":1}',
          stderr: 'panicked',
        }),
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
        rootReturns({ status: 0, stdout: '{"kind":"health","schema_version":1}', stderr: '' }),
      ),
    );
    expect(error.message).toContain('returned a "health" document');
    expect(error.message).toContain('expected "combined"');
  });

  it('rejects a combined report without dead_code or architecture sections, or when skipped names them', () => {
    const missingDeadCode = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({ status: 0, stdout: '{"kind":"combined","schema_version":1}', stderr: '' }),
      ),
    );
    expect(missingDeadCode.message).toContain('no dead-code section');

    const missingArchitecture = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({
          status: 0,
          stdout: JSON.stringify({
            kind: 'combined',
            schema_version: 1,
            dead_code: { schema_version: 1, total_findings: 0, findings: [] },
          }),
          stderr: '',
        }),
      ),
    );
    expect(missingArchitecture.message).toContain('no architecture section');

    const skippedArchitecture = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({
          status: 0,
          stdout: JSON.stringify({
            kind: 'combined',
            schema_version: 1,
            skipped: [{ analysis: 'architecture', reason: 'not-requested' }],
            dead_code: { schema_version: 1, total_findings: 0, findings: [] },
          }),
          stderr: '',
        }),
      ),
    );
    expect(skippedArchitecture.message).toContain(
      'skipped the architecture analysis (not-requested)',
    );
  });

  it('rejects a report whose findings violate the Zod v4 schema', () => {
    const error = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({
          status: 0,
          stdout: JSON.stringify({
            kind: 'combined',
            schema_version: 1,
            dead_code: {
              schema_version: 1,
              total_findings: 1,
              findings: [{ rule: 123, details: 'not-an-object' }],
            },
            architecture: { schema_version: 1, total_findings: 0, findings: [] },
          }),
          stderr: '',
        }),
      ),
    );
    expect(error.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(error.message).toContain('invalid combined document');
  });

  it('rejects a report at a schema version this build does not read (including legacy fallow 3.x)', () => {
    const rootError = scanError(() =>
      scan(
        repoFixture(),
        {},
        rootReturns({
          status: 0,
          stdout: '{"kind":"combined","schema_version":16,"check":{"total_issues":0}}',
          stderr: '',
        }),
      ),
    );
    expect(rootError.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(rootError.message).toMatch(
      /"combined" report at schema_version 16 .*this build reads 1/,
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
    expect(projectError.message).toMatch(/"dead-code" report at schema_version null .*reads 1/);

    const v3DeadCodeError = scanError(() =>
      scan(repoFixture(), {}, (bin, args, cwd) => {
        const base = fakeExec(bin, args, cwd);
        if (args[1] !== 'dead-code') return base;
        const document = JSON.parse(base.stdout) as Record<string, unknown>;
        return { ...base, stdout: JSON.stringify({ ...document, schema_version: 13 }) };
      }),
    );
    expect(v3DeadCodeError.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(v3DeadCodeError.message).toMatch(
      /"dead-code" report at schema_version 13 .*this build reads 1/,
    );
  });

  it.each([0, 2])(
    'a --changed-since ref fallow did not apply (exit %i) exits 2 with fallow’s reason',
    (exitStatus) => {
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
        if (bin === 'git' || noRepoConfig(args)) return base;
        const document = JSON.parse(base.stdout) as Record<string, unknown>;
        return {
          ...base,
          status: exitStatus,
          stdout: JSON.stringify({ ...document, request_outcomes: notApplied }),
        };
      };
      const error = scanError(() => scan(repoFixture(), { changedSince: 'origin/main' }, runner));
      expect(error.code).toBe('FALLOW_RUSH_REF_NOT_APPLIED');
      expect(error.exitCode).toBe(2);
      expect(error.message).toContain('"origin/main" was not applied (git-failed)');
      expect(error.message).toContain('analysed the whole repository');
      expect(error.message).toContain('bad revision');
    },
  );

  it('a requested --changed-since that fallow says nothing about fails closed', () => {
    const error = scanError(() => scan(repoFixture(), { changedSince: 'HEAD' }, fakeExec));
    expect(error.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(error.message).toContain('did not report whether --changed-since was applied');
  });

  it('restricts the project pass to dependency hygiene via --only-rules and forwards --changed-since + --report-only', () => {
    const applied = { 'changed-since': { status: 'applied', affects: 'scope', requested: 'HEAD' } };
    const projectArgs: string[][] = [];
    const runner: ProcessRunner = (bin, args, cwd) => {
      const base = fakeExec(bin, args, cwd);
      if (bin === 'git' || noRepoConfig(args)) return base;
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
        ...REPORT_ONLY_ARGS,
        '--format',
        'json',
        '--quiet',
      ],
    ]);
  });

  it('lists the root files via `project info --files` only when a project pass points at a source file', () => {
    const calls: string[][] = [];
    const runner: ProcessRunner = (bin, args, cwd) => {
      if (bin !== 'git') calls.push(args.slice(1));
      if (args[1] === 'project' && args[2] === 'info') {
        return {
          status: 0,
          stdout: JSON.stringify({
            kind: 'project-info',
            protocol_version: 1,
            schema_version: 1,
            file_count: 1,
            files: ['projects/web-app/src/index.js'],
          }),
          stderr: '',
        };
      }
      if (args[1] === 'dead-code' && cwd.endsWith('web-app')) {
        return {
          status: 0,
          stdout: JSON.stringify({
            kind: 'dead-code',
            protocol_version: 1,
            schema_version: 1,
            total_findings: 2,
            findings: [
              {
                rule: 'unlisted-dependency',
                details: {
                  package_name: 'kept',
                  imported_from: [{ path: 'src/index.js', line: 1, col: 0 }],
                },
              },
              {
                rule: 'unlisted-dependency',
                details: {
                  package_name: 'ignored',
                  imported_from: [{ path: 'fixtures/x/index.js', line: 1, col: 0 }],
                },
              },
            ],
          }),
          stderr: '',
        };
      }
      return fakeExec(bin, args, cwd);
    };
    const rollup = scan(repoFixture(), {}, runner);
    expect(calls.filter((call) => call[0] === 'project')).toEqual([
      ['project', 'info', '--files', '--format', 'json', '--quiet'],
    ]);
    const webApp = rollup.projects.find((p) => p.project === 'web-app')!;
    expect(webApp.findings.map((f) => f.detail)).toEqual([
      '`kept` is imported but not declared in package.json',
    ]);
    expect(rollup.monorepo.accounting.projectPasses.excluded).toBe(1);

    calls.length = 0;
    scan(repoFixture(), {}, fakeExec);
    expect(calls.filter((call) => call[0] === 'project')).toEqual([]);
  });
});

const MERGE_BASE = 'b'.repeat(40);

/** An audit document as `fallow audit --base` writes it in v4: introduced-only by
 * default, with fallow's own attribution counted from `dead_code` + `architecture` entries. */
function auditDocument(
  deadCodeFindings: FallowCheckFinding[] | null,
  overrides: Record<string, unknown> = {},
  architectureFindings: FallowCheckFinding[] = [],
): Record<string, unknown> {
  const all = [...(deadCodeFindings ?? []), ...architectureFindings];
  return {
    kind: 'audit',
    protocol_version: 1,
    schema_version: 1,
    base_ref: MERGE_BASE,
    changed_files_count: deadCodeFindings === null ? 0 : 1,
    summary: { dead_code_findings: all.length },
    attribution: {
      gate: 'new-only',
      dead_code_introduced: all.filter((e) => e.details.introduced === true).length,
      dead_code_inherited: all.filter((e) => e.details.introduced === false).length,
    },
    ...(deadCodeFindings === null
      ? {}
      : {
          dead_code: {
            schema_version: 1,
            total_findings: deadCodeFindings.length,
            findings: deadCodeFindings,
          },
          architecture: {
            schema_version: 1,
            total_findings: architectureFindings.length,
            findings: architectureFindings,
          },
        }),
    ...overrides,
  };
}

/** The root audit: one export this change adds, one the merge base had. */
const ROOT_DEAD_CODE: FallowCheckFinding[] = [
  {
    rule: 'unused-export',
    details: { path: 'projects/lib-c/src/index.js', export_name: 'fresh', introduced: true },
  },
  {
    rule: 'unused-export',
    details: { path: 'projects/lib-c/src/index.js', export_name: 'old', introduced: false },
  },
];

/** web-app's audit: a new and an old unused dependency, and an export the
 * project pass does not own. Other projects changed nothing. */
const WEB_APP_DEAD_CODE: FallowCheckFinding[] = [
  {
    rule: 'unused-export',
    details: { path: 'src/index.js', export_name: 'notMine', introduced: true },
  },
  {
    rule: 'unused-dependency',
    details: {
      package_name: 'mri',
      path: 'package.json',
      location: 'dependencies',
      introduced: true,
    },
  },
  {
    rule: 'unused-dependency',
    details: {
      package_name: 'is-odd',
      path: 'package.json',
      location: 'dependencies',
      introduced: false,
    },
  },
];

interface BaseCalls {
  git: string[][];
  fallow: Array<{ cwd: string; args: string[] }>;
}

/** The three git listings that name a change's files: the commits since the merge base, the
 * working tree against HEAD, and untracked files. */
type Listing = 'committed' | 'working' | 'untracked';

function listingOf(args: string[]): Listing | undefined {
  const command = args[0] === '-c' ? args[2] : args[0];
  if (command === 'ls-files') return 'untracked';
  if (command !== 'diff') return undefined;
  return args.includes(MERGE_BASE) ? 'committed' : 'working';
}

/** By default the change touches every project's package.json, so every project gets a pass. */
const EVERY_PROJECT_CHANGED: Partial<Record<Listing, string[]>> = {
  committed: projects.map((p) => `${p.projectFolder}/package.json`),
};

function baseExec(
  calls: BaseCalls,
  replace: {
    root?: Record<string, unknown>;
    project?: Record<string, unknown>;
    mergeBase?: ReturnType<ProcessRunner>;
    changed?: Partial<Record<Listing, string[]>>;
    failing?: Listing;
  } = {},
): ProcessRunner {
  return (bin, args, cwd) => {
    if (bin === 'git') {
      calls.git.push(args);
      if (args[0] === 'merge-base') {
        return replace.mergeBase ?? { status: 0, stdout: `${MERGE_BASE}\n`, stderr: '' };
      }
      const listing = listingOf(args);
      if (listing !== undefined) {
        if (replace.failing === listing) {
          return { status: 128, stdout: '', stderr: 'fatal: unable to read tree\n' };
        }
        const files = (replace.changed ?? EVERY_PROJECT_CHANGED)[listing] ?? [];
        return { status: 0, stdout: files.map((file) => `${file}\0`).join(''), stderr: '' };
      }
      return { status: 0, stdout: 'c'.repeat(40), stderr: '' };
    }
    const config = noRepoConfig(args);
    if (config) return config;
    calls.fallow.push({ cwd, args: args.slice(1) });
    if (args[1] === 'project') {
      return { status: 0, stdout: JSON.stringify({ file_count: 0, files: [] }), stderr: '' };
    }
    const isProject = cwd.includes(`${path.sep}projects${path.sep}`);
    const document = isProject
      ? (replace.project ?? auditDocument(cwd.endsWith('web-app') ? WEB_APP_DEAD_CODE : null))
      : (replace.root ?? auditDocument(ROOT_DEAD_CODE));
    return { status: 0, stdout: JSON.stringify(document), stderr: '' };
  };
}

function noCalls(): BaseCalls {
  return { git: [], fallow: [] };
}

describe('scan --base: introduced findings only', () => {
  it('audits every pass against the merge base with --only-analyses and --report-only, and reports only what the change adds', () => {
    const calls = noCalls();
    const rollup = scan(repoFixture(), { base: 'origin/main' }, baseExec(calls));

    expect(calls.git[0]).toEqual(['merge-base', 'origin/main', 'HEAD']);
    const audit = ['audit', '--base', MERGE_BASE, '--gate', 'new-only', '--only-analyses'];
    expect(calls.fallow[0]!.args).toEqual([
      ...audit,
      'dead-code,architecture',
      '--report-only',
      '--config',
      expect.stringMatching(ROOT_PASS_CONFIG),
      '--format',
      'json',
      '--quiet',
    ]);
    const projectArgs = calls.fallow.slice(1).filter(({ args }) => args[0] === 'audit');
    expect(projectArgs).toHaveLength(projects.length);
    for (const { args } of projectArgs) {
      expect(args).toEqual([...audit, 'dead-code', '--report-only', '--format', 'json', '--quiet']);
    }

    expect(rollup.base).toEqual({
      ref: 'origin/main',
      mergeBase: MERGE_BASE,
      scope: {
        changedFiles: projects.length,
        projectPasses: projects.map((p) => p.packageName),
        unclaimedFiles: [],
      },
    });
    expect(rollup.changedSince).toBeNull();
    const details = rollup.projects.flatMap((p) =>
      p.findings.map((f) => `${p.project}: ${f.detail}`),
    );
    expect(details.join('\n')).toContain('fresh');
    expect(details.join('\n')).toContain('`mri`');
    expect(details.join('\n')).not.toMatch(/\bold\b|is-odd|notMine/);
    expect(rollup.monorepo.accounting.rootPass).toEqual({
      total: 2,
      mapped: 1,
      unsupported: 0,
      excluded: 0,
      inherited: 1,
    });
    // notMine belongs to the root pass, so it is excluded before the
    // introduced split; is-odd is inherited.
    expect(rollup.monorepo.accounting.projectPasses).toEqual({
      total: 3,
      mapped: 1,
      unsupported: 0,
      excluded: 1,
      inherited: 1,
    });
  });

  it('merges architecture findings in an audit pass and excludes them from project passes', () => {
    const cycle: FallowCheckFinding = {
      rule: 'circular-dependency',
      details: {
        files: ['projects/lib-c/src/index.js', 'projects/lib-d/src/index.js'],
        is_cross_package: true,
        introduced: true,
      },
    };
    const rollup = scan(
      repoFixture(),
      { base: 'origin/main' },
      baseExec(noCalls(), {
        root: auditDocument(ROOT_DEAD_CODE, {}, [cycle]),
        project: auditDocument(WEB_APP_DEAD_CODE, {}, [
          { ...cycle, details: { ...cycle.details, introduced: false } },
        ]),
      }),
    );
    expect(rollup.monorepo.byType['circular-dependency']).toBe(1);
    expect(rollup.monorepo.accounting.rootPass).toEqual({
      total: 3,
      mapped: 2,
      unsupported: 0,
      excluded: 0,
      inherited: 1,
    });
  });

  it('a change with no changed files is a clean report, not an error', () => {
    const rollup = scan(
      repoFixture(),
      { base: 'origin/main' },
      baseExec(noCalls(), { root: auditDocument(null), project: auditDocument(null) }),
    );
    expect(rollup.projects.flatMap((p) => p.findings)).toEqual([]);
    for (const pass of Object.values(rollup.monorepo.accounting)) {
      expect(pass).toEqual({ total: 0, mapped: 0, unsupported: 0, excluded: 0, inherited: 0 });
    }
  });

  it('a --base git cannot resolve exits 2 before any fallow pass runs', () => {
    const calls = noCalls();
    const error = scanError(() =>
      scan(
        repoFixture(),
        { base: 'nope' },
        baseExec(calls, {
          mergeBase: { status: 128, stdout: '', stderr: 'fatal: Not a valid object name nope\n' },
        }),
      ),
    );
    expect(error.code).toBe('FALLOW_RUSH_REF_NOT_APPLIED');
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain('--base "nope" has no merge base with HEAD');
    expect(error.message).toContain('Not a valid object name nope');
    expect(error.message).toContain('No report was written');
    expect(calls.fallow).toEqual([]);
  });

  it('refuses an empty or option-shaped --base without asking git', () => {
    for (const base of ['', '  ', '--output=x']) {
      const calls = noCalls();
      const error = scanError(() => scan(repoFixture(), { base }, baseExec(calls)));
      expect(error.exitCode, base).toBe(2);
      expect(
        calls.git.filter((args) => args[0] === 'merge-base'),
        base,
      ).toEqual([]);
      expect(calls.fallow, base).toEqual([]);
    }
  });

  it('refuses a merge base that is not a full commit id', () => {
    const error = scanError(() =>
      scan(
        repoFixture(),
        { base: 'origin/main' },
        baseExec(noCalls(), { mergeBase: { status: 0, stdout: '', stderr: '' } }),
      ),
    );
    expect(error.exitCode).toBe(2);
  });

  it('refuses --base together with --changed-since', () => {
    expect(() =>
      scan(repoFixture(), { base: 'origin/main', changedSince: 'HEAD' }, baseExec(noCalls())),
    ).toThrow(RangeError);
  });
});

const STUB_ENGINE: NativeEngine = { command: 'fallow', prefixArgs: [], verification: 'verified' };

function pooledBase(
  log: string[],
  replace: Parameters<typeof baseExec>[1] = {},
  { rootMs = 40, fail = [] as Array<'root' | 'project'> } = {},
): { gitExec: ProcessRunner; exec: AsyncProcessRunner } {
  const sync = baseExec(noCalls(), replace);
  const exec: AsyncProcessRunner = async (_command, args, cwd) => {
    const result = sync(process.execPath, ['fallow', ...args], cwd);
    if (noRepoConfig(args) || args[0] === 'project') return result;
    const project = cwd.includes(`${path.sep}projects${path.sep}`);
    const what = project ? `project ${path.basename(cwd)}` : 'root';
    log.push(`${what} start`);
    await new Promise((resolve) => setTimeout(resolve, project ? 5 : rootMs));
    log.push(`${what} end`);
    if (fail.includes(project ? 'project' : 'root'))
      throw new Error(`${project ? 'project' : 'root'} failed`);
    return result;
  };
  return { gitExec: sync, exec };
}

describe('scanPooled --base: the listing and the project passes run while the root pass does', () => {
  it('starts every project pass before the root pass ends, and builds the serial rollup', async () => {
    const log: string[] = [];
    const timings: StepTiming[] = [];
    const pooled = await scanPooled(
      repoFixture(),
      { base: 'origin/main' },
      {
        ...pooledBase(log),
        concurrency: 8,
        engine: STUB_ENGINE,
        onTiming: (timing) => timings.push(timing),
      },
    );
    const rootEnd = log.indexOf('root end');
    expect(log[0]).toBe('root start');
    expect(log.filter((event) => event.endsWith(' start')).length).toBeGreaterThan(1);
    for (const [at, event] of log.entries()) {
      if (event.startsWith('project ') && event.endsWith(' start'))
        expect(at).toBeLessThan(rootEnd);
    }
    const serial = scan(repoFixture(), { base: 'origin/main' }, baseExec(noCalls()));
    pooled.generatedAt = serial.generatedAt;
    expect(JSON.stringify(pooled)).toBe(JSON.stringify(serial));
    const marked = timings
      .filter(({ alongsideRootPass }) => alongsideRootPass)
      .map(({ step }) => step);
    expect(marked).toEqual(['changed-files', 'project-passes']);
  });

  it('a listing git cannot produce runs no project pass and lets the root pass end before it fails', async () => {
    const log: string[] = [];
    const error = await scanPooled(
      repoFixture(),
      { base: 'origin/main' },
      { ...pooledBase(log, { failing: 'untracked' }), engine: STUB_ENGINE },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FallowRushError);
    expect((error as FallowRushError).message).toContain('no project pass could be chosen');
    expect(log).toEqual(['root start', 'root end']);
  });

  it('a failed project pass waits for the root pass; when both fail, the root pass is the one reported', async () => {
    const projectOnly: string[] = [];
    await expect(
      scanPooled(
        repoFixture(),
        { base: 'origin/main' },
        {
          ...pooledBase(projectOnly, {}, { fail: ['project'] }),
          concurrency: 1,
          engine: STUB_ENGINE,
        },
      ),
    ).rejects.toThrow('project failed');
    expect(projectOnly.at(-1)).toBe('root end');

    const both: string[] = [];
    await expect(
      scanPooled(
        repoFixture(),
        { base: 'origin/main' },
        {
          ...pooledBase(both, {}, { fail: ['root', 'project'] }),
          concurrency: 1,
          engine: STUB_ENGINE,
        },
      ),
    ).rejects.toThrow('root failed');
  });

  it('a narrowed run overlaps too; a full run starts its project passes after the root pass', async () => {
    const order = async (options: { projects?: string[] }): Promise<string[]> => {
      const log: string[] = [];
      const timings: StepTiming[] = [];
      const { exec } = pooledBase(log, {
        root: {
          kind: 'combined',
          schema_version: 1,
          dead_code: { schema_version: 1, total_findings: 0, findings: [] },
          architecture: { schema_version: 1, total_findings: 0, findings: [] },
        },
      });
      const narrowedExec: AsyncProcessRunner = async (command, args, cwd, timeoutMs) => {
        const result = await exec(command, args, cwd, timeoutMs);
        return args[0] === 'dead-code'
          ? {
              ...result,
              status: 0,
              stdout: JSON.stringify({
                kind: 'dead-code',
                schema_version: 1,
                total_findings: 0,
                findings: [],
              }),
            }
          : result;
      };
      await scanPooled(repoFixture(), options, {
        exec: narrowedExec,
        gitExec: () => ({ status: 0, stdout: 'c'.repeat(40), stderr: '' }),
        concurrency: 8,
        engine: STUB_ENGINE,
        onTiming: (timing) => timings.push(timing),
      });
      log.push(
        `marked ${timings
          .filter(({ alongsideRootPass }) => alongsideRootPass)
          .map(({ step }) => step)
          .join(',')}`,
      );
      return log;
    };
    const narrowed = await order({ projects: ['web-app'] });
    expect(narrowed).toEqual([
      'root start',
      'project web-app start',
      'project web-app end',
      'root end',
      'marked project-passes',
    ]);
    const full = await order({});
    expect(full.slice(0, 2)).toEqual(['root start', 'root end']);
    expect(full.at(-1)).toBe('marked ');
  });
});

function projectAudits(calls: BaseCalls): string[] {
  return calls.fallow
    .filter(
      ({ cwd, args }) => args[0] === 'audit' && cwd.includes(`${path.sep}projects${path.sep}`),
    )
    .map(({ cwd }) => path.basename(cwd));
}

describe('scan --base: project passes only where the change is', () => {
  it('runs a project pass only in the projects that hold a changed file', () => {
    const calls = noCalls();
    const rollup = scan(
      repoFixture(),
      { base: 'origin/main' },
      baseExec(calls, {
        changed: {
          committed: ['projects/web-app/src/index.js'],
          working: ['projects/lib-c/README.md', 'projects/web-app/src/index.js'],
          untracked: ['tools/new.js', 'common/config/rush/pnpm-config.json'],
        },
      }),
    );

    expect(projectAudits(calls)).toEqual(['lib-c', 'web-app']);
    expect(rollup.base?.scope).toEqual({
      changedFiles: 4,
      projectPasses: ['lib-c', 'web-app'],
      unclaimedFiles: ['common/config/rush/pnpm-config.json', 'tools/new.js'],
    });
    expect(rollup.projects.map((p) => p.project)).toEqual(['lib-c', 'lib-d', 'web-app']);
    expect(rollup.projects.find((p) => p.project === 'lib-d')!.findings).toEqual([]);
    const details = rollup.projects.flatMap((p) => p.findings.map((f) => f.detail)).join('\n');
    expect(details).toContain('`mri`');
    expect(details).toContain('fresh');
  });

  it('names the change with three git listings: commits since the merge base, the working tree, untracked files', () => {
    const calls = noCalls();
    scan(repoFixture(), { base: 'origin/main' }, baseExec(calls));
    const names = [
      '-c',
      'core.fsmonitor=false',
      'diff',
      '--name-only',
      '-z',
      '--no-renames',
      '--relative',
      '--no-ext-diff',
      '--no-color',
    ];
    expect(calls.git.filter((args) => listingOf(args) !== undefined)).toEqual([
      [...names, MERGE_BASE, 'HEAD', '--'],
      [...names, 'HEAD', '--'],
      ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--others', '--exclude-standard'],
    ]);
  });

  it('a change that touches no file runs the root pass and no project pass', () => {
    const calls = noCalls();
    const rollup = scan(repoFixture(), { base: 'origin/main' }, baseExec(calls, { changed: {} }));
    expect(projectAudits(calls)).toEqual([]);
    expect(calls.fallow.filter(({ args }) => args[0] === 'audit')).toHaveLength(1);
    expect(rollup.base?.scope).toEqual({ changedFiles: 0, projectPasses: [], unclaimedFiles: [] });
    expect(rollup.monorepo.accounting.projectPasses).toEqual({
      total: 0,
      mapped: 0,
      unsupported: 0,
      excluded: 0,
      inherited: 0,
    });
  });

  it.each<Listing>(['committed', 'working', 'untracked'])(
    'a %s listing git cannot produce stops the run before any fallow pass',
    (failing) => {
      const calls = noCalls();
      const error = scanError(() =>
        scan(repoFixture(), { base: 'origin/main' }, baseExec(calls, { failing })),
      );
      expect(error.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
      expect(error.exitCode).toBe(1);
      expect(error.message).toContain('no project pass could be chosen');
      expect(error.message).toContain('No report was written');
      expect(error.message).toContain('unable to read tree');
      expect(calls.fallow).toEqual([]);
    },
  );

  it('with --project, a pass runs only in a selected project the change touches; a file in a project left out is not unclaimed', () => {
    const calls = noCalls();
    const rollup = scan(
      repoFixture(),
      { base: 'origin/main', projects: ['lib-c', 'lib-d'] },
      baseExec(calls, {
        changed: { committed: ['projects/lib-c/src/a.js', 'projects/web-app/src/b.js'] },
      }),
    );
    expect(projectAudits(calls)).toEqual(['lib-c']);
    expect(rollup.base?.scope).toEqual({
      changedFiles: 2,
      projectPasses: ['lib-c'],
      unclaimedFiles: [],
    });
  });

  it('without --base, no listing runs and every project gets a pass', () => {
    const git: string[][] = [];
    const recording: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') git.push(args);
      return fakeExec(bin, args, cwd);
    };
    const rollup = scan(repoFixture(), {}, recording);
    expect(git.filter((args) => listingOf(args) !== undefined)).toEqual([]);
    expect(rollup.base).toBeNull();
    expect(rollup.monorepo.accounting.projectPasses.total).toBeGreaterThan(0);
  });
});

describe('baseScope: which projects hold a changed file', () => {
  const repoOf = (list: Array<{ packageName: string; projectFolder: string }>): RushRepo => {
    const rushJsonFolder = tmp();
    for (const project of list) {
      fs.mkdirSync(path.join(rushJsonFolder, project.projectFolder), { recursive: true });
    }
    return { rushJsonFolder, projects: list };
  };

  it('a folder prefix is not a match: projects/app does not hold projects/application', () => {
    const repo = repoOf([
      { packageName: 'app', projectFolder: 'projects/app' },
      { packageName: 'application', projectFolder: 'projects/application' },
    ]);
    expect(baseScope(repo, repo.projects, ['projects/application/src/x.js'])).toEqual({
      changedFiles: 1,
      projectPasses: ['application'],
      unclaimedFiles: [],
    });
  });

  it('a file in a nested project counts for the project around it too', () => {
    const repo = repoOf([
      { packageName: 'outer', projectFolder: 'apps/outer' },
      { packageName: 'inner', projectFolder: 'apps/outer/inner' },
    ]);
    expect(baseScope(repo, repo.projects, ['apps/outer/inner/src/x.js']).projectPasses).toEqual([
      'outer',
      'inner',
    ]);
  });

  it('reads a folder written with a trailing slash or backslashes', () => {
    const repo = repoOf([{ packageName: 'win', projectFolder: 'projects\\win\\' }]);
    expect(baseScope(repo, repo.projects, ['projects/win/src/x.js']).projectPasses).toEqual([
      'win',
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'a project folder that is a link counts the files where it points',
    () => {
      const repo = repoOf([{ packageName: 'real', projectFolder: 'packages/real' }]);
      fs.mkdirSync(path.join(repo.rushJsonFolder, 'projects'), { recursive: true });
      fs.symlinkSync('../packages/real', path.join(repo.rushJsonFolder, 'projects/linked'));
      const linked = { packageName: 'linked', projectFolder: 'projects/linked' };
      const withLink: RushRepo = { ...repo, projects: [linked] };
      for (const file of ['packages/real/src/x.js', 'projects/linked/src/x.js']) {
        expect(baseScope(withLink, withLink.projects, [file]).projectPasses, file).toEqual([
          'linked',
        ]);
      }
    },
  );

  it('a project folder that does not exist claims only its declared path', () => {
    const repo: RushRepo = {
      rushJsonFolder: tmp(),
      projects: [{ packageName: 'gone', projectFolder: 'projects/gone' }],
    };
    expect(baseScope(repo, repo.projects, ['projects/gone/x.js', 'other/y.js'])).toEqual({
      changedFiles: 2,
      projectPasses: ['gone'],
      unclaimedFiles: ['other/y.js'],
    });
  });
});

describe('scan --base fails closed on what fallow audit reports', () => {
  const failure = (root: Record<string, unknown>): FallowRushError =>
    scanError(() => scan(repoFixture(), { base: 'origin/main' }, baseExec(noCalls(), { root })));

  it('rejects an audit that compared against another commit', () => {
    const error = failure(auditDocument(ROOT_DEAD_CODE, { base_ref: 'origin/main' }));
    expect(error.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(error.message).toContain(`not the merge base ${MERGE_BASE}`);
  });

  it('a skipped base snapshot exits 2: nothing tells new findings from old', () => {
    const error = failure(auditDocument(ROOT_DEAD_CODE, { base_snapshot_skipped: true }));
    expect(error.code).toBe('FALLOW_RUSH_REF_NOT_APPLIED');
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain('skipped its base snapshot');
  });

  it('rejects an audit gated on every finding', () => {
    const document = auditDocument(ROOT_DEAD_CODE);
    const error = failure({
      ...document,
      attribution: { ...(document.attribution as object), gate: 'all' },
    });
    expect(error.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(error.message).toContain('gated "all" instead of "new-only"');
  });

  it('rejects an audit that skipped the dead-code or architecture analysis', () => {
    const document = auditDocument(ROOT_DEAD_CODE);
    const skippedDeadCode = failure({
      ...document,
      summary: { ...(document.summary as object), dead_code_skipped: true },
    });
    expect(skippedDeadCode.message).toContain('skipped the dead-code analysis');

    const skippedArchitecture = failure({
      ...document,
      skipped: [{ analysis: 'architecture', reason: 'not-requested' }],
    });
    expect(skippedArchitecture.message).toContain('skipped the architecture analysis');
  });

  it('rejects changed files with no dead-code section', () => {
    const error = failure(auditDocument(null, { changed_files_count: 3 }));
    expect(error.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(error.message).toContain('no dead-code section for 3 changed file(s)');
  });

  it.each([0, 13])(
    'rejects a dead-code section at schema_version %i: this build reads only 1',
    (version) => {
      const document = auditDocument(ROOT_DEAD_CODE);
      const error = failure({
        ...document,
        dead_code: { ...(document.dead_code as object), schema_version: version },
      });
      expect(error.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
      expect(error.message).toContain(
        `dead-code section at schema_version ${version}; this build reads 1`,
      );
    },
  );

  it('rejects an entry with no introduced flag instead of reading it as either', () => {
    const error = failure(
      auditDocument([
        {
          rule: 'unused-export',
          details: { path: 'projects/lib-c/src/index.js', export_name: 'unflagged' },
        },
      ]),
    );
    expect(error.code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect(error.message).toContain('has no "introduced" flag');
  });

  it('rejects attribution counts that disagree with the entries', () => {
    const document = auditDocument(ROOT_DEAD_CODE);
    const error = failure({
      ...document,
      attribution: { gate: 'new-only', dead_code_introduced: 2, dead_code_inherited: 0 },
    });
    expect(error.code).toBe('FALLOW_RUSH_ACCOUNTING_MISMATCH');
    expect(error.message).toContain('attributes 2 introduced and 0 inherited');
    expect(error.message).toContain('hold 1 and 1');
  });

  it('applies the same checks to every project pass', () => {
    const error = scanError(() =>
      scan(
        repoFixture(),
        { base: 'origin/main' },
        baseExec(noCalls(), {
          project: auditDocument(WEB_APP_DEAD_CODE, { base_snapshot_skipped: true }),
        }),
      ),
    );
    expect(error.exitCode).toBe(2);
    expect(error.message).toMatch(/project pass for "lib-c" skipped its base snapshot/);
  });
});
