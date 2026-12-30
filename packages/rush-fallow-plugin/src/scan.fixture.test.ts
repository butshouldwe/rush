import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { run as runFallow } from './cliMain.js';
import { resolveNativeEngine } from './engine.js';
import { findRushRepo } from './rushRepo.js';
import { runProcessAsync, scanPooled, type ProcessRunner } from './scan.js';
import type { Finding, Rollup } from './types.js';
import { realTmpDir } from './testing/realTmpDir.js';

/**
 * Fixture tests: the real pinned fallow binary against small generated Rush
 * repos. No mocks and no recorded output, so each test fails if the plugin
 * misreads what the engine actually emits. Each repo is a fresh git repo with
 * no root package.json (the Rush layout) and no installs.
 */

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const dir = realTmpDir(prefix);
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): void {
  const hooks = tmp('fallow-fixture-hooks-');
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=fixture',
      '-c',
      'commit.gpgsign=false',
      '-c',
      `core.hooksPath=${hooks}`,
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
}

type FileContent = string | Record<string, unknown>;

/** Write a committed Rush repo. Keys are repo-relative paths; object values
 * are written as JSON. */
function rushRepo(
  projects: Array<{ packageName: string; projectFolder: string }>,
  files: Record<string, FileContent>,
): string {
  const dir = tmp('fallow-fixture-repo-');
  const all: Record<string, FileContent> = {
    'rush.json': { rushVersion: '5.177.2', pnpmVersion: '11.11.0', projects },
    // As in every Rush repository (`rush init` writes the same line).
    '.gitignore': 'common/temp/\n',
    ...files,
  };
  for (const [relative, content] of Object.entries(all)) {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
    );
  }
  git(dir, ['init', '-q']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'fixture']);
  return dir;
}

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

interface CliRun {
  status: number;
  stdout: string;
  stderr: string;
  /** monorepo.json from the --out directory, or undefined when none was written. */
  rollup: Rollup | undefined;
}

/** Run the CLI as Rush would, with each fallow run bounded by {@link PASS_TIMEOUT_S} unless the
 * test passes its own `--pass-timeout`. */
async function runCli(repoDir: string, args: string[]): Promise<CliRun> {
  const out = tmp('fallow-fixture-out-');
  const stdout = captureWriter();
  const stderr = captureWriter();
  const bound = args.includes('--pass-timeout') ? [] : ['--pass-timeout', String(PASS_TIMEOUT_S)];
  const status = await runFallow([...args, ...bound, '--out', out], {
    invokedFolder: repoDir,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  const monorepoJson = path.join(out, 'monorepo.json');
  return {
    status,
    stdout: stdout.text(),
    stderr: stderr.text(),
    rollup: fs.existsSync(monorepoJson)
      ? (JSON.parse(fs.readFileSync(monorepoJson, 'utf8')) as Rollup)
      : undefined,
  };
}

function findingsOf(rollup: Rollup | undefined, project: string): Finding[] {
  return rollup?.projects.find((p) => p.project === project)?.findings ?? [];
}

/** The two-project Rush repo most tests start from. `app` imports `lib`,
 * declares an unused dependency (mri) and imports one undeclared package. */
const projects = [
  { packageName: 'app', projectFolder: 'projects/app' },
  { packageName: 'lib', projectFolder: 'projects/lib' },
];

function baseFiles(): Record<string, FileContent> {
  return {
    'projects/app/package.json': {
      name: 'app',
      version: '1.0.0',
      private: true,
      type: 'module',
      main: 'src/index.js',
      dependencies: { lib: 'workspace:*', mri: '1.2.0' },
    },
    'projects/app/src/index.js':
      "import { used } from 'lib';\nimport chalk from 'chalk-unlisted';\n" +
      'export function main() {\n  return used() + chalk;\n}\n',
    'projects/lib/package.json': {
      name: 'lib',
      version: '1.0.0',
      private: true,
      type: 'module',
      main: 'src/index.js',
    },
    'projects/lib/src/index.js': 'export function used() {\n  return 1;\n}\n',
  };
}

const TIMEOUT = 60_000;

/**
 * How long one fallow run may take in these tests before the plugin kills it. A run here takes
 * about a second. The bound sits well inside {@link TIMEOUT}, so a run that stalls fails with
 * FALLOW_RUSH_TIMEOUT, which names the stalled run and its directory, instead of a bare vitest
 * timeout that names neither. Without it the plugin's default (600 s) applies, and vitest stops
 * the test first.
 */
const PASS_TIMEOUT_S = 40;

describe('fail closed on engine errors (real fallow)', () => {
  it(
    'an invalid fallow config exits 1 with fallow’s message, with or without --fail-on-findings',
    async () => {
      const repo = rushRepo(projects, { ...baseFiles(), '.fallowrc.json': { entry: 5 } });
      for (const args of [[], ['--fail-on-findings']]) {
        // eslint-disable-next-line no-await-in-loop -- runs share process.env and must not overlap.
        const run = await runCli(repo, args);
        expect(run.status, `args ${JSON.stringify(args)}`).toBe(1);
        expect(run.stderr).toContain('FALLOW_RUSH_ENGINE_ERROR');
        expect(run.stderr).toContain('invalid type');
        expect(run.stdout).not.toContain('attributed finding');
        expect(run.rollup).toBeUndefined();
      }
    },
    TIMEOUT,
  );

  it(
    'a --changed-since ref fallow did not apply exits 2, states the real scope, writes no report',
    async () => {
      const repo = rushRepo(projects, baseFiles());
      for (const args of [[], ['--fail-on-findings']]) {
        // eslint-disable-next-line no-await-in-loop -- runs share process.env and must not overlap.
        const run = await runCli(repo, ['--changed-since', 'no-such-ref-xyz', ...args]);
        expect(run.status, `args ${JSON.stringify(args)}`).toBe(2);
        expect(run.stderr).toContain('FALLOW_RUSH_REF_NOT_APPLIED');
        expect(run.stderr).toContain('no-such-ref-xyz');
        expect(run.stderr).toContain('whole repository');
        expect(run.stdout).not.toContain('since no-such-ref-xyz');
        expect(run.rollup).toBeUndefined();
      }
    },
    TIMEOUT,
  );

  it(
    'positive control: a ref fallow applied still scopes the run and is recorded',
    async () => {
      const repo = rushRepo(projects, baseFiles());
      const run = await runCli(repo, ['--changed-since', 'HEAD']);
      expect(run.status, run.stderr).toBe(0);
      expect(run.rollup?.changedSince).toBe('HEAD');
    },
    TIMEOUT,
  );
});

describe('complete category accounting (real fallow)', () => {
  it(
    'maps unused devDependencies and optionalDependencies, and the accounting balances',
    async () => {
      const files = baseFiles();
      files['projects/app/package.json'] = {
        ...(files['projects/app/package.json'] as Record<string, unknown>),
        devDependencies: { 'is-odd': '3.0.1' },
        optionalDependencies: { fsevents: '2.3.3' },
      };
      const run = await runCli(rushRepo(projects, files), []);
      expect(run.status, run.stderr).toBe(0);
      const app = findingsOf(run.rollup, 'app');
      expect(app).toContainEqual({
        type: 'unused-dev-dependency',
        project: 'app',
        path: 'projects/app/package.json',
        detail: 'devDependency `is-odd` is declared but never imported',
        source: 'project-pass',
      });
      expect(app).toContainEqual({
        type: 'unused-optional-dependency',
        project: 'app',
        path: 'projects/app/package.json',
        detail: 'optionalDependency `fsevents` is declared but never imported',
        source: 'project-pass',
      });
      expect(run.rollup?.monorepo.byType['unused-dev-dependency']).toBe(1);
      expect(run.rollup?.monorepo.byType['unused-optional-dependency']).toBe(1);

      const accounting = run.rollup?.monorepo.accounting;
      expect(accounting).toBeDefined();
      for (const pass of [accounting!.rootPass, accounting!.projectPasses]) {
        expect(pass.mapped + pass.unsupported + pass.excluded + pass.inherited).toBe(pass.total);
      }
      // mri, is-odd, fsevents, chalk-unlisted: every one mapped.
      expect(accounting!.projectPasses).toEqual({
        total: 4,
        mapped: 4,
        unsupported: 0,
        excluded: 0,
        inherited: 0,
      });
    },
    TIMEOUT,
  );
});

describe('root-config fidelity in the per-project pass (real fallow)', () => {
  /** A nested fixture package inside app: its own manifest declares lodash,
   * and its source imports a package nobody declares. */
  function withNestedFixture(fallowrc?: Record<string, unknown>): Record<string, FileContent> {
    return {
      ...baseFiles(),
      ...(fallowrc ? { '.fallowrc.json': fallowrc } : {}),
      'projects/app/fixtures/bad/package.json': {
        name: 'bad-fixture',
        version: '0.0.0',
        private: true,
        main: 'index.js',
        dependencies: { lodash: '4.17.21' },
      },
      'projects/app/fixtures/bad/index.js':
        "import pad from 'leftpad-missing';\nexport const padded = pad;\n",
    };
  }

  it(
    'drops findings from files the root ignorePatterns exclude and from nested manifests',
    async () => {
      const repo = rushRepo(
        projects,
        withNestedFixture({ ignorePatterns: ['projects/app/fixtures/**'] }),
      );
      const run = await runCli(repo, []);
      expect(run.status, run.stderr).toBe(0);
      const app = findingsOf(run.rollup, 'app');
      const details = app.map((finding) => finding.detail).join('\n');
      expect(details).not.toContain('lodash');
      expect(details).not.toContain('leftpad-missing');

      // Positive controls: the project's own manifest and sources still count.
      expect(app).toContainEqual({
        type: 'unused-dependency',
        project: 'app',
        path: 'projects/app/package.json',
        detail: 'dependency `mri` is declared but never imported',
        source: 'project-pass',
      });
      expect(app).toContainEqual({
        type: 'unlisted-dependency',
        project: 'app',
        path: 'projects/app/src/index.js',
        detail: '`chalk-unlisted` is imported but not declared in package.json',
        source: 'project-pass',
      });
      // Fallow 4.1.0 resolves root ignorePatterns relative to the config directory,
      // so the project pass already skips projects/app/fixtures/** before rollup.
      expect(run.rollup?.monorepo.accounting.projectPasses.excluded).toBe(0);
    },
    TIMEOUT,
  );

  it(
    'negative control: without the root ignore, the nested source import is in scope while the nested manifest is excluded',
    async () => {
      const run = await runCli(rushRepo(projects, withNestedFixture()), []);
      expect(run.status, run.stderr).toBe(0);
      const details = findingsOf(run.rollup, 'app')
        .map((finding) => finding.detail)
        .join('\n');
      // The root pass discovers fixtures/bad/index.js, so its import counts...
      expect(details).toContain('leftpad-missing');
      // ...but the nested manifest is still not app's package.json, and is counted as excluded.
      expect(details).not.toContain('lodash');
      expect(run.rollup?.monorepo.accounting.projectPasses.excluded).toBe(1);
    },
    TIMEOUT,
  );
});

/** baseFiles() plus a dead export the base already has (`oldDead`), with
 * entry exports counted as the testbed does, so lib's exports are checked. */
function introducedFiles(): Record<string, FileContent> {
  return {
    ...baseFiles(),
    '.fallowrc.json': {
      includeEntryExports: true,
      ignoreExports: [{ file: 'projects/app/src/index.js', exports: ['*'] }],
    },
    'projects/lib/src/index.js':
      'export function used() {\n  return 1;\n}\nexport function oldDead() {\n  return 2;\n}\n',
  };
}

function append(repo: string, file: string, text: string): void {
  fs.appendFileSync(path.join(repo, file), text);
}

/** A plain synchronous runner, as the CLI's own git calls use. */
const syncGit: ProcessRunner = (bin, args, cwd) => {
  const result = spawnSync(bin, args, { cwd, encoding: 'utf8' });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
};

function gitOut(cwd: string, args: string[]): string {
  return spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim();
}

function allFindings(rollup: Rollup | undefined): Finding[] {
  return rollup?.projects.flatMap((p) => p.findings) ?? [];
}

const PLANTED = 'export function plantedDead() {\n  return 3;\n}\n';

describe('introduced-only gate: --base (real fallow)', () => {
  it(
    'positive control: a dead export the change adds fails the gate, and is the only finding',
    async () => {
      const repo = rushRepo(projects, introducedFiles());
      append(repo, 'projects/lib/src/index.js', PLANTED);
      const run = await runCli(repo, ['--base', 'HEAD', '--fail-on-findings']);
      expect(run.status, run.stderr).toBe(3);
      expect(allFindings(run.rollup).map((f) => `${f.project} ${f.type} ${f.detail}`)).toEqual([
        expect.stringMatching(/^lib unused-export .*plantedDead/),
      ]);
      // oldDead sits in the same changed file: fallow sees it, the base had it.
      expect(run.rollup?.monorepo.accounting.rootPass.inherited).toBeGreaterThanOrEqual(1);
      expect(run.rollup?.base).toEqual({
        ref: 'HEAD',
        mergeBase: gitOut(repo, ['rev-parse', 'HEAD']),
        scope: { changedFiles: 1, projectPasses: ['lib'], unclaimedFiles: [] },
      });
      expect(run.stdout).toContain('1 introduced attributed finding');
      expect(run.stdout).toMatch(/inherited from the merge base, not reported: [1-9]/);
    },
    TIMEOUT,
  );

  it(
    'negative control: touching a file with an old finding passes the gate',
    async () => {
      const repo = rushRepo(projects, introducedFiles());
      append(repo, 'projects/lib/src/index.js', '// touched, nothing added\n');
      const run = await runCli(repo, ['--base', 'HEAD', '--fail-on-findings']);
      expect(run.status, run.stderr).toBe(0);
      expect(allFindings(run.rollup)).toEqual([]);
      // Not vacuous: the old finding was in scope and was counted.
      expect(run.rollup?.monorepo.accounting.rootPass.inherited).toBeGreaterThanOrEqual(1);
      // The same repository without --base still fails on its old findings.
      const everything = await runCli(repo, ['--fail-on-findings']);
      expect(everything.status).toBe(3);
      expect(
        allFindings(everything.rollup)
          .map((f) => f.detail)
          .join('\n'),
      ).toContain('oldDead');
    },
    TIMEOUT,
  );

  it(
    'compares with the merge base: a fix on the base branch after the fork is not blamed on the change',
    async () => {
      const repo = rushRepo(projects, introducedFiles());
      const forkPoint = gitOut(repo, ['rev-parse', 'HEAD']);
      git(repo, ['branch', '-q', '-M', 'main']);
      git(repo, ['checkout', '-qb', 'feature']);
      append(repo, 'projects/lib/src/index.js', PLANTED);
      git(repo, ['commit', '-qam', 'feature: plant a dead export']);
      git(repo, ['checkout', '-q', 'main']);
      fs.writeFileSync(
        path.join(repo, 'projects/lib/src/index.js'),
        'export function used() {\n  return 1;\n}\n',
      );
      git(repo, ['commit', '-qam', 'main: remove oldDead']);
      git(repo, ['checkout', '-q', 'feature']);

      const run = await runCli(repo, ['--base', 'main', '--fail-on-findings']);
      expect(run.status, run.stderr).toBe(3);
      expect(run.rollup?.base).toEqual({
        ref: 'main',
        mergeBase: forkPoint,
        scope: { changedFiles: 1, projectPasses: ['lib'], unclaimedFiles: [] },
      });
      expect(allFindings(run.rollup).map((f) => f.detail)).toEqual([
        expect.stringContaining('plantedDead'),
      ]);

      // Fallow 4.1.0 also resolves `audit --base main` to `git merge-base main HEAD`,
      // matching the plugin's explicit merge-base resolution (1 introduced, not 2).
      const engine = resolveNativeEngine();
      const tip = await runProcessAsync(
        engine.command,
        [
          ...engine.prefixArgs,
          'audit',
          '--base',
          'main',
          '--gate',
          'new-only',
          '--only-analyses',
          'dead-code',
          '--report-only',
          '--format',
          'json',
          '--quiet',
        ],
        repo,
        PASS_TIMEOUT_S * 1000,
      );
      expect(tip.timedOutAfterMs, `fallow audit --base main stalled in ${repo}`).toBeUndefined();
      const tipAudit = JSON.parse(tip.stdout) as {
        base_ref: string;
        attribution: { dead_code_introduced: number };
      };
      expect(tipAudit.base_ref).toBe('main');
      expect(tipAudit.attribution.dead_code_introduced).toBe(1);
    },
    TIMEOUT,
  );

  it(
    'a --base git cannot resolve exits 2 and writes no report, with or without --fail-on-findings',
    async () => {
      const repo = rushRepo(projects, introducedFiles());
      for (const args of [[], ['--fail-on-findings']]) {
        // eslint-disable-next-line no-await-in-loop -- runs share process.env and must not overlap.
        const run = await runCli(repo, ['--base', 'no-such-ref-xyz', ...args]);
        expect(run.status, `args ${JSON.stringify(args)}`).toBe(2);
        expect(run.stderr).toContain('FALLOW_RUSH_REF_NOT_APPLIED');
        expect(run.stderr).toContain('--base "no-such-ref-xyz" has no merge base with HEAD');
        expect(run.stdout).not.toContain('attributed finding');
        expect(run.rollup).toBeUndefined();
      }
    },
    TIMEOUT,
  );

  it(
    'still gates new findings only when the repository config sets audit.gate to "all"',
    async () => {
      const files = introducedFiles();
      const repo = rushRepo(projects, {
        ...files,
        '.fallowrc.json': { ...(files['.fallowrc.json'] as object), audit: { gate: 'all' } },
      });
      append(repo, 'projects/lib/src/index.js', PLANTED);
      const run = await runCli(repo, ['--base', 'HEAD', '--fail-on-findings']);
      expect(run.status, run.stderr).toBe(3);
      expect(allFindings(run.rollup).map((f) => f.detail)).toEqual([
        expect.stringContaining('plantedDead'),
      ]);
    },
    TIMEOUT,
  );

  it(
    'a dependency the change declares and never imports fails the gate; the old one does not',
    async () => {
      const repo = rushRepo(projects, introducedFiles());
      const manifest = path.join(repo, 'projects/app/package.json');
      const app = JSON.parse(fs.readFileSync(manifest, 'utf8')) as {
        dependencies: Record<string, string>;
      };
      app.dependencies['left-pad'] = '1.3.0';
      fs.writeFileSync(manifest, `${JSON.stringify(app, null, 2)}\n`);
      const run = await runCli(repo, ['--base', 'HEAD', '--fail-on-findings']);
      expect(run.status, run.stderr).toBe(3);
      expect(findingsOf(run.rollup, 'app').map((f) => `${f.type} ${f.detail}`)).toEqual([
        expect.stringMatching(/^unused-dependency .*left-pad/),
      ]);
      // mri was already declared and unused at the base.
      expect(run.rollup?.monorepo.accounting.projectPasses.inherited).toBeGreaterThanOrEqual(1);
    },
    TIMEOUT,
  );

  it(
    'runs project passes only where the change is, and finds what passing every project finds',
    async () => {
      const repo = rushRepo(projects, introducedFiles());
      append(repo, 'projects/lib/src/index.js', PLANTED);
      fs.mkdirSync(path.join(repo, 'tools'));
      fs.writeFileSync(path.join(repo, 'tools/stray.js'), 'export const stray = 1;\n');

      const cli = await runCli(repo, ['--base', 'HEAD']);
      expect(cli.status, cli.stderr).toBe(0);
      expect(cli.stdout).toContain(
        '(project passes: 1 of 2 project(s), the ones holding a changed file)',
      );
      expect(cli.stdout).toContain(
        '(changed files in no Rush project, checked by the root pass only: 1)\n    - tools/stray.js\n',
      );

      const model = findRushRepo(repo);
      const pool = { passTimeoutMs: PASS_TIMEOUT_S * 1000 };
      const scoped = await scanPooled(model, { base: 'HEAD' }, { ...pool, gitExec: syncGit });
      // The same run told that the change touches every project's package.json.
      const everyProject: ProcessRunner = (bin, args, cwd) => {
        const result = syncGit(bin, args, cwd);
        if (!args.includes('diff') || result.status !== 0) return result;
        const manifests = projects.map((p) => `${p.projectFolder}/package.json\0`).join('');
        return { ...result, stdout: result.stdout + manifests };
      };
      const full = await scanPooled(model, { base: 'HEAD' }, { ...pool, gitExec: everyProject });

      expect(scoped.base?.scope).toEqual({
        changedFiles: 2,
        projectPasses: ['lib'],
        unclaimedFiles: ['tools/stray.js'],
      });
      expect(full.base?.scope.projectPasses).toEqual(['app', 'lib']);
      // Not vacuous: the planted export is found, in the project that holds it.
      expect(allFindings(scoped).map((f) => `${f.project} ${f.type} ${f.detail}`)).toEqual([
        expect.stringMatching(/^lib unused-export .*plantedDead/),
      ]);
      // Skipping app's pass loses no finding and no count.
      expect(scoped.monorepo.accounting.rootPass.inherited).toBeGreaterThanOrEqual(1);
      expect(scoped.projects).toEqual(full.projects);
      for (const key of [
        'totalFindings',
        'byType',
        'unsupported',
        'rushPlumbing',
        'unattributed',
        'accounting',
      ] as const) {
        expect(scoped.monorepo[key], key).toEqual(full.monorepo[key]);
      }
      // What it does lose: app's own pass is the one that says its node_modules is missing.
      expect(full.monorepo.degraded?.map((d) => `${d.project} ${d.kind}`)).toEqual([
        'app node-modules-missing',
      ]);
      expect(scoped.monorepo).not.toHaveProperty('degraded');
      // The changed file no project holds is still checked, by the root pass.
      expect(scoped.monorepo.unattributed.map((f) => `${f.source} ${f.type} ${f.path}`)).toEqual([
        'root-pass unused-file tools/stray.js',
      ]);
    },
    TIMEOUT,
  );

  it(
    'runs no project pass for a change only to repo-wide files, though it changes what a project sees',
    async () => {
      // app declares mri and never imports it; the root config hides that from every pass.
      const repo = rushRepo(projects, {
        ...baseFiles(),
        '.fallowrc.json': { ignoreDependencies: ['mri'] },
      });
      const model = findRushRepo(repo);
      const pool = { passTimeoutMs: PASS_TIMEOUT_S * 1000 };
      const unusedDeps = (rollup: Rollup) =>
        allFindings(rollup)
          .filter((f) => f.type === 'unused-dependency')
          .map((f) => `${f.project} ${f.detail}`);
      expect(unusedDeps(await scanPooled(model, {}, pool))).toEqual([]);

      // The change: the root config, rush.json, a lockfile and a shared tsconfig. No project's
      // folder holds any of them.
      fs.writeFileSync(path.join(repo, '.fallowrc.json'), '{}\n');
      const rushJson = fs.readFileSync(path.join(repo, 'rush.json'), 'utf8');
      fs.writeFileSync(path.join(repo, 'rush.json'), `${rushJson}\n`);
      fs.mkdirSync(path.join(repo, 'common/config/rush'), { recursive: true });
      fs.writeFileSync(
        path.join(repo, 'common/config/rush/pnpm-lock.yaml'),
        "lockfileVersion: '9.0'\n",
      );
      fs.writeFileSync(path.join(repo, 'tsconfig.base.json'), '{}\n');

      // Positive control: the change does reach app's analysis. A full run now reports mri.
      expect(unusedDeps(await scanPooled(model, {}, pool))).toEqual([
        expect.stringMatching(/^app .*mri/),
      ]);

      const scoped = await scanPooled(model, { base: 'HEAD' }, { ...pool, gitExec: syncGit });
      const everyProject: ProcessRunner = (bin, args, cwd) => {
        const result = syncGit(bin, args, cwd);
        if (!args.includes('diff') || result.status !== 0) return result;
        const manifests = projects.map((p) => `${p.projectFolder}/package.json\0`).join('');
        return { ...result, stdout: result.stdout + manifests };
      };
      const full = await scanPooled(model, { base: 'HEAD' }, { ...pool, gitExec: everyProject });

      expect(scoped.base?.scope).toEqual({
        changedFiles: 4,
        projectPasses: [],
        unclaimedFiles: [
          '.fallowrc.json',
          'common/config/rush/pnpm-lock.yaml',
          'rush.json',
          'tsconfig.base.json',
        ],
      });
      expect(full.base?.scope.projectPasses).toEqual(['app', 'lib']);
      // Fallow's audit reports a dependency finding only when the change touches the manifest
      // that declares it, so app's own pass, run, reports mri no more than the skipped one does.
      expect(unusedDeps(full)).toEqual([]);
      expect(scoped.projects).toEqual(full.projects);
      for (const key of [
        'totalFindings',
        'byType',
        'unsupported',
        'rushPlumbing',
        'unattributed',
        'accounting',
      ] as const) {
        expect(scoped.monorepo[key], key).toEqual(full.monorepo[key]);
      }
    },
    TIMEOUT,
  );

  it(
    'runs the pass of a project whose package.json alone changed, and finds what that change adds',
    async () => {
      const repo = rushRepo(projects, baseFiles());
      const manifest = path.join(repo, 'projects/app/package.json');
      const app = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      app.dependencies['left-pad'] = '1.3.0';
      fs.writeFileSync(manifest, `${JSON.stringify(app, null, 2)}\n`);

      const model = findRushRepo(repo);
      const pool = { passTimeoutMs: PASS_TIMEOUT_S * 1000 };
      const scoped = await scanPooled(model, { base: 'HEAD' }, { ...pool, gitExec: syncGit });
      expect(scoped.base?.scope).toEqual({
        changedFiles: 1,
        projectPasses: ['app'],
        unclaimedFiles: [],
      });
      expect(
        allFindings(scoped)
          .filter((f) => f.type === 'unused-dependency')
          .map((f) => `${f.project} ${f.detail}`),
      ).toEqual([expect.stringMatching(/^app .*left-pad/)]);
    },
    TIMEOUT,
  );
});

/** The `git` found on PATH before a stand-in is put in front of it. */
function gitOnPath(): string {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, 'git');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  throw new Error('no git on PATH');
}

/**
 * Write a `git` stand-in into `binDir`. It holds `git worktree add`, the step that builds fallow's
 * base snapshot: it writes its own pid to `stalled` in `stateDir`, then waits until `release`
 * appears there, the directory is removed, or 30 s pass, and exits 1 without running git. Every
 * other call runs the real `git`. The wait ends on its own, so a plugin that fails to kill the
 * stand-in leaks it for at most 30 s.
 */
function stallingGit(binDir: string, stateDir: string, realGit: string): void {
  const script = `#!/bin/sh
prev=
for arg in "$@"; do
  if [ "$prev" = worktree ] && [ "$arg" = add ]; then
    echo "$$" > '${stateDir}/stalled'
    n=0
    while [ -d '${stateDir}' ] && [ ! -e '${stateDir}/release' ] && [ "$n" -lt 300 ]; do
      sleep 0.1
      n=$((n + 1))
    done
    exit 1
  fi
  prev=$arg
done
exec '${realGit}' "$@"
`;
  fs.writeFileSync(path.join(binDir, 'git'), script, { mode: 0o755 });
}

/** Whether `pid` names a process that is still running. A zombie (killed, not yet reaped by its
 * new parent) has stopped running, so it counts as gone. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  const stat = state.stdout.trim();
  return stat !== '' && !stat.startsWith('Z');
}

/** Wait up to `ms` for `pid` to stop running, and say whether it still runs. */
async function stillRunningAfter(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (isRunning(pid)) {
    if (Date.now() >= deadline) return true;
    // eslint-disable-next-line no-await-in-loop -- a poll: each check waits for the one before.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

interface StalledRun {
  repo: string;
  run: CliRun;
  elapsedMs: number;
  /** The stand-in's pid, or undefined when no `worktree add` was held. */
  standInPid: number | undefined;
  /** Whether the stand-in was still running 2 s after the plugin returned. */
  standInSurvived: boolean;
}

/**
 * Run `--base HEAD` under {@link stallingGit} with a 2 s pass bound. The run uses the repository
 * of the positive control above, which exits 3 when nothing stalls. The nonce gives it a HEAD
 * commit no other test's repository has, so fallow has no cached snapshot of it and must call
 * `git worktree add`. The stand-in is checked before it is released.
 */
async function runStalledPass(): Promise<StalledRun> {
  const repo = rushRepo(projects, {
    ...introducedFiles(),
    'stall-nonce.txt': `${process.pid} ${process.hrtime.bigint()}\n`,
  });
  append(repo, 'projects/lib/src/index.js', PLANTED);
  const realGit = gitOnPath();
  const binDir = tmp('fallow-stall-bin-');
  const stateDir = tmp('fallow-stall-state-');
  stallingGit(binDir, stateDir, realGit);

  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ''}`;
  const started = Date.now();
  try {
    const run = await runCli(repo, ['--base', 'HEAD', '--fail-on-findings', '--pass-timeout', '2']);
    const elapsedMs = Date.now() - started;
    const stalled = path.join(stateDir, 'stalled');
    const standInPid = fs.existsSync(stalled)
      ? Number(fs.readFileSync(stalled, 'utf8').trim())
      : undefined;
    const standInSurvived =
      standInPid !== undefined && (await stillRunningAfter(standInPid, 2_000));
    return { repo, run, elapsedMs, standInPid, standInSurvived };
  } finally {
    process.env.PATH = savedPath;
    fs.writeFileSync(path.join(stateDir, 'release'), '');
  }
}

describe.skipIf(process.platform === 'win32')('a stalled pass (real fallow)', () => {
  it(
    'fails with FALLOW_RUSH_TIMEOUT naming the pass and its directory, well inside the test budget',
    async () => {
      const { repo, run, elapsedMs, standInPid } = await runStalledPass();

      // Positive control: the stand-in held a snapshot build, so the timeout is that stall's.
      expect(standInPid).toBeGreaterThan(0);
      expect(run.status, run.stderr).toBe(1);
      expect(run.stderr).toContain('FALLOW_RUSH_TIMEOUT');
      expect(run.stderr).toMatch(
        /fallow audit --base [0-9a-f]{40} .*did not finish within 2 s in /,
      );
      expect(run.stderr).toContain(repo);
      expect(run.rollup).toBeUndefined();
      // The 2 s bound ended the run, not PASS_TIMEOUT_S and not vitest.
      expect(elapsedMs).toBeLessThan(20_000);
    },
    TIMEOUT,
  );

  it(
    'leaves no process of the stalled pass running: the git fallow started dies with it',
    async () => {
      const { run, standInPid, standInSurvived } = await runStalledPass();
      expect(run.stderr).toContain('FALLOW_RUSH_TIMEOUT');
      expect(standInPid).toBeGreaterThan(0);
      expect(
        standInSurvived,
        `the git stand-in (pid ${standInPid}) that fallow started outlived the killed pass`,
      ).toBe(false);
    },
    TIMEOUT,
  );
});

/** baseFiles() plus a test of lib, a helper only that test imports, a file in `__tests__/` with
 * its own test-only import, and one real orphan. lib declares no test runner, so fallow on its
 * own activates no test plugin for it (issue #7). */
function withTests(): Record<string, FileContent> {
  return {
    ...baseFiles(),
    'projects/lib/src/index.test.js':
      "import { used } from './index.js';\nimport { makeFixture } from './testUtils.js';\n" +
      'used(makeFixture());\n',
    'projects/lib/src/testUtils.js': 'export function makeFixture() {\n  return {};\n}\n',
    'projects/lib/src/__tests__/setup.js': "import { reset } from '../testOnly.js';\nreset();\n",
    'projects/lib/src/testOnly.js': 'export function reset() {\n  return 0;\n}\n',
    'projects/lib/src/orphan.js': 'export const orphan = 1;\n',
  };
}

function unusedFiles(rollup: Rollup | undefined): string[] {
  return allFindings(rollup)
    .filter((finding) => finding.type === 'unused-file')
    .map((finding) => finding.path)
    .toSorted();
}

/** The run's own config folders left in common/temp. */
function leftoverConfigs(repo: string): string[] {
  const temp = path.join(repo, 'common', 'temp');
  return fs.existsSync(temp)
    ? fs.readdirSync(temp).filter((name) => name.startsWith('fallow-rush-config-'))
    : [];
}

/** fallow's own combined analysis of the whole repository, as the root pass runs it. */
async function fallowAlone(repo: string): Promise<string[]> {
  const engine = resolveNativeEngine();
  const result = await runProcessAsync(
    engine.command,
    [...engine.prefixArgs, '--report-only', '--format', 'json', '--quiet'],
    repo,
    PASS_TIMEOUT_S * 1000,
  );
  expect(result.timedOutAfterMs, `fallow stalled in ${repo}`).toBeUndefined();
  const report = JSON.parse(result.stdout) as {
    dead_code: { findings?: Array<{ rule: string; details: { path?: string } }> };
  };
  return (report.dead_code.findings ?? [])
    .filter((entry) => entry.rule === 'unused-file')
    .map((entry) => entry.details.path ?? '')
    .map((file) => (path.isAbsolute(file) ? path.relative(repo, file) : file))
    .map((file) => file.split(path.sep).join('/'))
    .toSorted();
}

describe('test files are entry points (real fallow, issue #7)', () => {
  it(
    'code only tests use is reachable, a real orphan is still reported, and one config is kept',
    async () => {
      const repo = rushRepo(projects, withTests());
      const run = await runCli(repo, []);
      expect(run.status, run.stderr).toBe(0);
      expect(unusedFiles(run.rollup)).toEqual(['projects/lib/src/orphan.js']);
      const details = allFindings(run.rollup)
        .map((finding) => finding.detail)
        .join('\n');
      expect(details).not.toContain('makeFixture');
      expect(details).not.toContain('reset');
      expect(leftoverConfigs(repo)).toHaveLength(1);

      // Control: fallow on its own reads every one of those files as unused.
      expect(await fallowAlone(repo)).toEqual([
        'projects/lib/src/__tests__/setup.js',
        'projects/lib/src/index.test.js',
        'projects/lib/src/orphan.js',
        'projects/lib/src/testOnly.js',
        'projects/lib/src/testUtils.js',
      ]);
    },
    TIMEOUT,
  );

  it(
    'keeps the repository config: its own framework entries and its ignorePatterns still apply',
    async () => {
      const files = withTests();
      files['projects/lib/package.json'] = {
        ...(files['projects/lib/package.json'] as Record<string, unknown>),
        dependencies: { '@acme/jobs': '1.0.0' },
      };
      const repo = rushRepo(projects, {
        ...files,
        '.fallowrc.json': {
          ignorePatterns: ['projects/lib/src/generated/**'],
          framework: [
            { name: 'acme-jobs', enablers: ['@acme/jobs'], entryPoints: ['src/jobs/*.js'] },
          ],
        },
        'projects/lib/src/jobs/nightly.js':
          "import '@acme/jobs';\nimport { used } from '../index.js';\nused();\n",
        'projects/lib/src/generated/out.js': 'export const generated = 1;\n',
      });
      const run = await runCli(repo, []);
      expect(run.status, run.stderr).toBe(0);
      expect(unusedFiles(run.rollup)).toEqual(['projects/lib/src/orphan.js']);

      // Control: without the repository config, fallow reports both files.
      fs.rmSync(path.join(repo, '.fallowrc.json'));
      const bare = await runCli(repo, []);
      expect(bare.status, bare.stderr).toBe(0);
      expect(unusedFiles(bare.rollup)).toEqual([
        'projects/lib/src/generated/out.js',
        'projects/lib/src/jobs/nightly.js',
        'projects/lib/src/orphan.js',
      ]);
    },
    TIMEOUT,
  );

  it(
    '--base: a change that adds a test and its helper passes the gate; an orphan it adds fails it',
    async () => {
      const repo = rushRepo(projects, introducedFiles());
      git(repo, ['branch', '-q', '-M', 'main']);
      git(repo, ['checkout', '-qb', 'feature']);
      fs.writeFileSync(
        path.join(repo, 'projects/lib/src/feature.test.js'),
        "import { featureFixture } from './featureFixture.js';\nfeatureFixture();\n",
      );
      fs.writeFileSync(
        path.join(repo, 'projects/lib/src/featureFixture.js'),
        'export function featureFixture() {\n  return {};\n}\n',
      );
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-qm', 'feature: a test and its helper']);

      const passed = await runCli(repo, ['--base', 'main', '--fail-on-findings']);
      expect(passed.status, passed.stderr).toBe(0);
      expect(allFindings(passed.rollup)).toEqual([]);

      // Positive control: the same gate still catches a file nothing reaches.
      fs.writeFileSync(path.join(repo, 'projects/lib/src/orphan.js'), 'export const orphan = 1;\n');
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-qm', 'feature: an orphan']);
      const failed = await runCli(repo, ['--base', 'main', '--fail-on-findings']);
      expect(failed.status, failed.stderr).toBe(3);
      expect(unusedFiles(failed.rollup)).toEqual(['projects/lib/src/orphan.js']);
      expect(allFindings(failed.rollup)).toHaveLength(1);
      // Both runs wrote the same config, so they share one path.
      expect(leftoverConfigs(repo)).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    'a run that fails after the config is written leaves only that config behind',
    async () => {
      const repo = rushRepo(projects, withTests());
      const run = await runCli(repo, ['--changed-since', 'no-such-ref-xyz']);
      expect(run.status, run.stderr).toBe(2);
      expect(run.stderr).toContain('FALLOW_RUSH_REF_NOT_APPLIED');
      // The root pass ran, so its config folder was made under common/temp,
      // and holds the config alone.
      const kept = leftoverConfigs(repo);
      expect(kept).toHaveLength(1);
      expect(fs.readdirSync(path.join(repo, 'common', 'temp', kept[0] ?? ''))).toEqual([
        'fallow-rush.json',
      ]);
    },
    TIMEOUT,
  );
});

/** The base snapshots (`*.bin`) fallow has saved for `audit --base` in the repository's own cache. */
function baseSnapshots(repo: string): string[] {
  const cache = path.join(repo, '.fallow', 'cache');
  if (!fs.existsSync(cache)) return [];
  return fs
    .readdirSync(cache)
    .filter((name) => name.startsWith('audit-base-v'))
    .flatMap((name) =>
      fs
        .readdirSync(path.join(cache, name))
        .filter((file) => file.endsWith('.bin'))
        .map((file) => `${name}/${file}`),
    )
    .toSorted();
}

describe("the root pass reuses fallow's base snapshot (real fallow)", () => {
  it(
    'a second --base run on the same tree saves no new snapshot and still fails on the planted export',
    async () => {
      const repo = rushRepo(projects, introducedFiles());
      append(repo, 'projects/lib/src/index.js', PLANTED);
      const first = await runCli(repo, ['--base', 'HEAD', '--fail-on-findings']);
      expect(first.status, first.stderr).toBe(3);
      const planted = allFindings(first.rollup).map((f) => f.detail);
      expect(planted).toEqual([expect.stringContaining('plantedDead')]);
      const saved = baseSnapshots(repo);
      expect(saved).toHaveLength(1);

      const second = await runCli(repo, ['--base', 'HEAD', '--fail-on-findings']);
      expect(second.status, second.stderr).toBe(3);
      expect(allFindings(second.rollup).map((f) => f.detail)).toEqual(planted);
      expect(baseSnapshots(repo)).toEqual(saved);

      // Control: the same bytes at another path. fallow keys the snapshot on
      // the config's path too, so it analyses the base again and saves a second
      // one. That is what a new folder on every run did.
      const [kept] = leftoverConfigs(repo);
      const elsewhere = path.join(repo, 'common', 'temp', 'another-folder');
      fs.cpSync(path.join(repo, 'common', 'temp', kept ?? ''), elsewhere, { recursive: true });
      const engine = resolveNativeEngine();
      const direct = await runProcessAsync(
        engine.command,
        [
          ...engine.prefixArgs,
          'audit',
          '--base',
          gitOut(repo, ['rev-parse', 'HEAD']),
          '--gate',
          'new-only',
          '--only-analyses',
          'dead-code,architecture',
          '--report-only',
          '--config',
          path.join(elsewhere, 'fallow-rush.json'),
          '--format',
          'json',
          '--quiet',
        ],
        repo,
        PASS_TIMEOUT_S * 1000,
      );
      expect(direct.timedOutAfterMs, `fallow stalled in ${repo}`).toBeUndefined();
      expect(baseSnapshots(repo)).toHaveLength(2);
    },
    TIMEOUT,
  );
});

/** The diagnostics fallow, run directly in `cwd` with no plugin in between, marks as degrading
 * its analysis, as `kind@path`. */
async function fallowDegradingKinds(cwd: string, args: string[]): Promise<string[]> {
  const engine = resolveNativeEngine();
  const result = await runProcessAsync(
    engine.command,
    [...engine.prefixArgs, ...args, '--format', 'json', '--quiet'],
    cwd,
    PASS_TIMEOUT_S * 1000,
  );
  expect(result.timedOutAfterMs, `fallow stalled in ${cwd}`).toBeUndefined();
  const { workspace_diagnostics: diagnostics = [] } = JSON.parse(result.stdout) as {
    workspace_diagnostics?: Array<{ kind: string; path: string; degrades_analysis?: boolean }>;
  };
  return diagnostics.filter((d) => d.degrades_analysis === true).map((d) => `${d.kind}@${d.path}`);
}

/** Whether fallow, run directly in `cwd`, reports that no node_modules was installed there. */
async function fallowSeesNoNodeModules(cwd: string, args: string[]): Promise<boolean> {
  return (await fallowDegradingKinds(cwd, args)).includes('node-modules-missing@node_modules');
}

/** app declares dependencies, so its pass is degraded. lib declares none and the Rush root
 * installs nothing: pnpm makes no node_modules there, so neither is reported. */
function expectOnlyAppDegraded(run: CliRun, mode: string): void {
  expect(run.status, run.stderr).toBe(0);
  expect(run.rollup?.monorepo.degraded, mode).toEqual([
    {
      project: 'app',
      kind: 'node-modules-missing',
      path: 'projects/app/node_modules',
      message: expect.stringContaining("'node_modules' does not exist."),
    },
  ]);
  expect(run.stderr).toContain(
    'fallow-rush: Fallow reports a degraded analysis in 1 place(s) (project passes: 1, root pass: 0):\n' +
      "  app: node-modules-missing at projects/app/node_modules: 'node_modules' does not exist.",
  );
}

describe('degraded analysis (real fallow)', () => {
  it(
    'records and warns about a project pass run with no node_modules, and not the Rush root or a project with no dependencies',
    async () => {
      const repo = rushRepo(projects, baseFiles());
      // An audit with nothing changed against its base analyses nothing, so give it a change.
      append(repo, 'projects/app/src/index.js', '// touched\n');
      // Positive controls: fallow reports a missing node_modules at the root and in both projects.
      expect(await fallowSeesNoNodeModules(repo, [])).toBe(true);
      expect(await fallowSeesNoNodeModules(path.join(repo, 'projects/app'), ['dead-code'])).toBe(
        true,
      );
      expect(await fallowSeesNoNodeModules(path.join(repo, 'projects/lib'), ['dead-code'])).toBe(
        true,
      );

      expectOnlyAppDegraded(await runCli(repo, []), 'full run');
      expectOnlyAppDegraded(await runCli(repo, ['--base', 'HEAD']), '--base run');

      // Negative control: once app has a node_modules folder, nothing is degraded.
      fs.mkdirSync(path.join(repo, 'projects/app/node_modules'));
      expect(await fallowSeesNoNodeModules(path.join(repo, 'projects/app'), ['dead-code'])).toBe(
        false,
      );
      const installed = await runCli(repo, []);
      expect(installed.status, installed.stderr).toBe(0);
      expect(installed.rollup?.monorepo).not.toHaveProperty('degraded');
      expect(installed.stderr).not.toContain('degraded');
    },
    TIMEOUT,
  );
});

describe('degraded analysis in a shallow clone (real fallow)', () => {
  it(
    'leaves out the shallow clone fallow reports, which touches nothing the rollup carries',
    async () => {
      const repo = rushRepo(projects, baseFiles());
      append(repo, 'projects/lib/src/index.js', '// second commit\n');
      git(repo, ['commit', '-qam', 'second']);
      const clone = path.join(tmp('fallow-fixture-shallow-'), 'clone');
      git(repo, ['clone', '-q', '--depth', '1', `file://${repo}`, clone]);
      expect(gitOut(clone, ['rev-parse', '--is-shallow-repository'])).toBe('true');
      // Positive control: fallow itself marks the shallow clone as degrading its analysis.
      expect(await fallowDegradingKinds(clone, [])).toContain('shallow-clone@.');

      const run = await runCli(clone, []);
      expect(run.status, run.stderr).toBe(0);
      expect(run.rollup?.monorepo.degraded?.map((d) => `${d.project} ${d.kind}`)).toEqual([
        'app node-modules-missing',
      ]);
      expect(run.stderr).not.toContain('shallow-clone');
    },
    TIMEOUT,
  );
});

describe('an opt-in Fallow rule the plugin does not map (real fallow)', () => {
  it(
    "low-signal-test, once the repository's config turns the rule on, is counted as unsupported and fails --fail-on-findings",
    async () => {
      // One project with no other findings, so exit 3 can come only from the opt-in rule.
      const repo = rushRepo([{ packageName: 'lib', projectFolder: 'projects/lib' }], {
        'projects/lib/package.json': {
          name: 'lib',
          version: '1.0.0',
          private: true,
          type: 'module',
          main: 'src/index.js',
        },
        'projects/lib/src/index.js': 'export function used() {\n  return 1;\n}\n',
        // A test with no assertion: what fallow's rule calls a "smoke" test.
        'projects/lib/src/index.test.js':
          "import { used } from './index.js';\nit('runs', () => {\n  used();\n});\n",
      });
      // Control: the rule is off by default, and the run is clean.
      const off = await runCli(repo, ['--fail-on-findings']);
      expect(off.status, off.stderr).toBe(0);
      expect(off.rollup?.monorepo.unsupported).toEqual([]);

      fs.writeFileSync(
        path.join(repo, '.fallowrc.json'),
        `${JSON.stringify({ rules: { 'low-signal-test': 'warn' } })}\n`,
      );
      const on = await runCli(repo, ['--fail-on-findings']);
      expect(on.status, on.stderr).toBe(3);
      expect(on.rollup?.monorepo.totalFindings).toBe(0);
      expect(on.rollup?.monorepo.unsupported).toEqual([{ category: 'low-signal-test', count: 1 }]);
      expect(on.rollup?.monorepo.accounting.rootPass).toMatchObject({ total: 1, unsupported: 1 });
      expect(on.stderr).toContain(
        'fallow-rush: unsupported Fallow finding categories: low-signal-test (1)',
      );
    },
    TIMEOUT,
  );
});

describe('fallow 4.1.0 CLI & config contract integration (real fallow)', () => {
  it(
    'surfaces fallow exit 2 config errors clearly on legacy v3 rules (test-only-exports) and duplication modes',
    async () => {
      const repo = rushRepo(projects, {
        ...baseFiles(),
        '.fallowrc.json': { rules: { 'test-only-exports': 'warn' } },
      });
      const run = await runCli(repo, ['--fail-on-findings', '--timings']);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('FALLOW_RUSH_ENGINE_ERROR');
      expect(run.stderr).toContain('(exit 2)');
      expect(run.stderr).toContain("unknown rule 'test-only-exports'");
      expect(run.stderr).toContain('test-only-export');
      expect(run.stderr).toContain('fallow migrate v4');
      expect(run.stderr).toContain('fallow-rush: timings (wall time)');
      expect(run.rollup).toBeUndefined();

      fs.writeFileSync(
        path.join(repo, '.fallowrc.json'),
        `${JSON.stringify({ duplication: { mode: 'strict' } })}\n`,
      );
      const dupRun = await runCli(repo, []);
      expect(dupRun.status).toBe(1);
      expect(dupRun.stderr).toContain('FALLOW_RUSH_ENGINE_ERROR');
      expect(dupRun.stderr).toContain('(exit 2)');
      expect(dupRun.rollup).toBeUndefined();
    },
    TIMEOUT,
  );

  it(
    'handles --project, full scan, --fail-on-findings, and --timings with planted unused file, export, and dependency',
    async () => {
      const repo = rushRepo(projects, {
        ...baseFiles(),
        '.fallowrc.json': {
          includeEntryExports: true,
          ignoreExports: [{ file: 'projects/app/src/index.js', exports: ['*'] }],
        },
        'projects/lib/src/index.js':
          'export function used() {\n  return 1;\n}\nexport function unusedExportFn() {\n  return 99;\n}\n',
        'projects/lib/src/unusedOrphan.js': 'export const deadFile = true;\n',
      });

      // 1. Narrowed --project lib with --fail-on-findings and --timings:
      //    reports lib's planted unused-file and unused-export, skips duplication & health, exits 3.
      const narrowed = await runCli(repo, ['--project', 'lib', '--fail-on-findings', '--timings']);
      expect(narrowed.status, narrowed.stderr).toBe(3);
      expect(narrowed.stderr).toContain('fallow-rush: timings (wall time)');
      expect(narrowed.stderr).toContain('alongside the root pass');
      expect(narrowed.rollup?.projectsFilter).toEqual(['lib']);
      expect(narrowed.rollup?.monorepo.dupes).toEqual({});
      expect(narrowed.rollup?.monorepo.health).toEqual({});
      expect(
        findingsOf(narrowed.rollup, 'lib')
          .map((f) => `${f.type}:${f.path}`)
          .toSorted(),
      ).toEqual([
        'unused-export:projects/lib/src/index.js',
        'unused-file:projects/lib/src/unusedOrphan.js',
      ]);

      // 2. Full repo scan without --fail-on-findings exits 0 (thanks to --report-only on bare fallow)
      //    and attributes both projects' findings plus health metrics.
      const full = await runCli(repo, ['--timings']);
      expect(full.status, full.stderr).toBe(0);
      expect(full.rollup?.projectsFilter).toBeNull();
      expect(full.rollup?.monorepo.byType).toEqual({
        'unlisted-dependency': 1,
        'unused-dependency': 1,
        'unused-export': 1,
        'unused-file': 1,
      });
      expect(full.rollup?.monorepo.health['files-analyzed']).toBeGreaterThanOrEqual(3);
      expect(full.stderr).toContain('reports written');
    },
    TIMEOUT,
  );
});
