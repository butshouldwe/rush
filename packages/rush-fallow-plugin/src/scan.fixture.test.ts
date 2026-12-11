import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { run as runFallow } from './cliMain.js';
import { fallowBin } from './fallowBin.js';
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

async function runCli(repoDir: string, args: string[]): Promise<CliRun> {
  const out = tmp('fallow-fixture-out-');
  const stdout = captureWriter();
  const stderr = captureWriter();
  const status = await runFallow([...args, '--out', out], {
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
      expect(run.rollup?.monorepo.accounting.projectPasses.excluded).toBe(2);
    },
    TIMEOUT,
  );

  it(
    'negative control: without the root ignore, the nested source import is in scope',
    async () => {
      const run = await runCli(rushRepo(projects, withNestedFixture()), []);
      expect(run.status, run.stderr).toBe(0);
      const details = findingsOf(run.rollup, 'app')
        .map((finding) => finding.detail)
        .join('\n');
      // The root pass discovers fixtures/bad/index.js, so its import counts...
      expect(details).toContain('leftpad-missing');
      // ...but the nested manifest is still not app's package.json.
      expect(details).not.toContain('lodash');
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
      expect(run.rollup?.base).toEqual({ ref: 'main', mergeBase: forkPoint });
      expect(allFindings(run.rollup).map((f) => f.detail)).toEqual([
        expect.stringContaining('plantedDead'),
      ]);

      // Control: audited against the branch tip, fallow itself reads oldDead,
      // which main removed, as introduced by this change.
      const tip = spawnSync(
        process.execPath,
        [
          fallowBin(),
          'audit',
          '--base',
          'main',
          '--gate',
          'new-only',
          '--only',
          'dead-code',
          '--format',
          'json',
          '--quiet',
        ],
        { cwd: repo, encoding: 'utf8' },
      );
      const tipAudit = JSON.parse(tip.stdout) as { attribution: { dead_code_introduced: number } };
      expect(tipAudit.attribution.dead_code_introduced).toBe(2);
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
});
