import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  expectOk,
  fixtureRoot,
  fixturePnpmVersion,
  fixtureRushVersion,
  gitStatusTestbed,
  run,
  rush,
  rushBin,
  rushUpdate,
  tmpDir,
  type RunResult,
} from './lib.js';

/**
 * `rush worktree-create` and `rush worktree-remove` through Rush's plugin
 * machinery: the manifest's entry point runs in the Rush process and hands
 * the parsed parameters to worktree-rush as an argument array.
 *
 * Every command names `--from`: either a scratch git repository under tmp/,
 * or a folder that does not exist. Without `--from`, the source would be the
 * git repository around the fixture, which is not the testbed's to change.
 */

const scratch = path.join(tmpDir, 'worktree-plugin');
/** A plain git repository with one commit: the source checkout. */
const source = path.join(scratch, 'source');
/** HOME for the commands, so the ~/.claude.json lookups never reach the real one. */
const home = path.join(scratch, 'home');
/** Records every file Module._load resolves, one per line. */
const recorder = path.join(scratch, 'record-loads.cjs');
const worktreesRoot = path.join(scratch, '.worktrees', 'source');
const installedPackage = path.join(
  fixtureRoot,
  'common',
  'autoinstallers',
  'rush-plugins',
  'node_modules',
  '@butshouldwe',
  'rush-worktree-plugin',
);
const subfolder = path.join(fixtureRoot, 'projects', 'lib-a');

/** One value with a space, both quotes, `$`, `;`, a backtick and a trailing
 * backslash. */
const AWKWARD = `a b 'c' "d" $e ;f \`g\` h\\`;

/** The isolated environment: HOME moves, Rush's global folder stays put. */
function commandEnv(): Record<string, string> {
  return {
    HOME: home,
    RUSH_GLOBAL_FOLDER: process.env.RUSH_GLOBAL_FOLDER ?? path.join(os.homedir(), '.rush'),
  };
}

function rushIn(cwd: string, args: string[], env: Record<string, string> = {}): RunResult {
  return run(rushBin, args, cwd, { ...commandEnv(), ...env });
}

interface Report {
  ok: boolean;
  worktreePath: string;
  converged?: boolean;
  removalProof?: string;
  engine?: { kind: string; detail: string };
  recycled?: string;
  hydration?: { action: string; detail: string; template?: string; leftover?: number };
  stages: Array<{ name: string; ok: boolean; detail: string }>;
}

/** `rush worktree-template --json`: a refresh or removal report, or the status. */
interface TemplateReport {
  ok?: boolean;
  exists?: boolean;
  templatePath: string;
  stamp?: { hydratable: boolean; reason?: string; commit: string };
  stages?: Array<{ name: string; ok: boolean; detail: string }>;
}

/** The --json report. With `--json` on the command line Rush prints no
 * banner, so stdout holds the report and nothing else. */
function jsonReport(result: RunResult): Report {
  return JSON.parse(result.stdout) as Report;
}

/** The plugin's options file in the fixture (the Rush repo) and in the
 * scratch source checkout. */
const optionsFile = path.join('common', 'config', 'rush-plugins', 'rush-worktree-plugin.json');
const fixtureOptions = path.join(fixtureRoot, optionsFile);
const sourceOptions = path.join(source, optionsFile);

/** Writes `file` for the duration of `body`, then removes it. */
function withFile(file: string, text: string, body: () => void): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  try {
    body();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=testbed', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

interface ScratchRepo {
  /** Projects as folder → package.json. */
  projects?: Record<string, Record<string, unknown>>;
  /** Merged over the fixture's pnpm-config.json. */
  pnpmConfig?: Record<string, unknown>;
  /** Extra files to commit, by repo-relative path. */
  files?: Record<string, string>;
}

/**
 * A Rush repo under tmp/, pinned to the Rush the fixture runs so the
 * launcher running a command asks for the same version, with `rush update`
 * run and everything committed. The fixture's `useWorkspaces` seals a Rush
 * repo nested in this pnpm workspace (README).
 */
function scratchRushRepo(name: string, setup: ScratchRepo = {}): string {
  const root = path.join(scratch, name);
  fs.rmSync(root, { recursive: true, force: true });
  const scripts = path.join(root, 'common', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  for (const file of ['install-run.js', 'install-run-rush.js', 'package.json']) {
    fs.copyFileSync(path.join(fixtureRoot, 'common', 'scripts', file), path.join(scripts, file));
  }
  const fixtureConfig = path.join(fixtureRoot, 'common', 'config', 'rush');
  const rushConfig = path.join(root, 'common', 'config', 'rush');
  fs.mkdirSync(rushConfig, { recursive: true });
  fs.copyFileSync(path.join(fixtureConfig, '.npmrc'), path.join(rushConfig, '.npmrc'));
  // The fixture's pnpm settings (its useWorkspaces seal) less its patch
  // plant: a scratch repo installs none of the fixture's packages.
  const fixturePnpmConfig = JSON.parse(
    fs.readFileSync(path.join(fixtureConfig, 'pnpm-config.json'), 'utf8'),
  ) as Record<string, unknown>;
  delete fixturePnpmConfig.globalPatchedDependencies;
  writeJson(path.join(rushConfig, 'pnpm-config.json'), {
    ...fixturePnpmConfig,
    ...setup.pnpmConfig,
  });
  const projects = Object.entries(setup.projects ?? {});
  for (const [folder, manifest] of projects) {
    writeJson(path.join(root, folder, 'package.json'), manifest);
  }
  writeJson(path.join(root, 'rush.json'), {
    rushVersion: fixtureRushVersion(),
    pnpmVersion: fixturePnpmVersion(),
    nodeSupportedVersionRange: '>=22.0.0 <27.0.0',
    projects: projects.map(([folder, manifest]) => ({
      packageName: manifest.name,
      projectFolder: folder,
    })),
  });
  for (const [file, text] of Object.entries(setup.files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  fs.writeFileSync(path.join(root, '.gitignore'), 'common/temp/\nnode_modules/\n');
  git(['init', '-q', '-b', 'main'], root);
  expectOk(rushIn(root, ['update']), `rush update in the scratch Rush repo ${name}`);
  git(['add', '-A'], root);
  git(['commit', '-qm', 'init'], root);
  return root;
}

function templateReport(result: RunResult): TemplateReport {
  return JSON.parse(result.stdout) as TemplateReport;
}

/** Files under `folder` (compared by real path) that the recorded run loaded. */
function loadedFrom(logFile: string, folder: string): string[] {
  const root = `${fs.realpathSync(folder)}${path.sep}`;
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith(root));
}

beforeAll(() => {
  expectOk(rush(['update-autoinstaller', '--name', 'rush-plugins']), 'rush update-autoinstaller');
  expectOk(rushUpdate(), 'rush update');
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  git(['init', '-q', '-b', 'main'], source);
  fs.writeFileSync(path.join(source, 'README.md'), 'source checkout\n');
  git(['add', '-A'], source);
  git(['commit', '-qm', 'init'], source);
  fs.writeFileSync(
    recorder,
    [
      "const Module = require('node:module');",
      "const fs = require('node:fs');",
      'const load = Module._load;',
      'Module._load = function (request, parent, isMain) {',
      '  try {',
      "    fs.appendFileSync(process.env.TESTBED_LOAD_LOG, Module._resolveFilename(request, parent, isMain) + '\\n');",
      '  } catch {}',
      '  return load.apply(this, arguments);',
      '};',
      '',
    ].join('\n'),
  );
}, 600_000);

describe('rush worktree-* run in-process', () => {
  it('a parameter value reaches the plugin unchanged', () => {
    const missing = path.join(scratch, AWKWARD);
    const result = rushIn(fixtureRoot, [
      'worktree-create',
      '--branch',
      'testbed-awkward',
      '--from',
      missing,
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`"${missing}" is not inside a git repository`);
  });

  it('exit codes 0, 1 and 2 survive rush', () => {
    // The plugin declares no optionsSchema, so an absent options file is fine.
    expect(fs.existsSync(fixtureOptions)).toBe(false);
    const created = rushIn(fixtureRoot, [
      'worktree-create',
      '--branch',
      'testbed-codes',
      '--from',
      source,
      '--json',
    ]);
    expectOk(created, 'rush worktree-create');
    const report = jsonReport(created);
    const worktree = path.join(worktreesRoot, 'testbed-codes');
    expect(report.ok).toBe(true);
    expect(report.worktreePath).toBe(fs.realpathSync(worktree));

    // A dirty worktree is a failed preflight stage: exit 1, nothing removed.
    fs.writeFileSync(path.join(worktree, 'untracked.txt'), 'dirty\n');
    const refused = rushIn(fixtureRoot, [
      'worktree-remove',
      '--branch',
      'testbed-codes',
      '--from',
      source,
      '--json',
    ]);
    expect(refused.status).toBe(1);
    expect(jsonReport(refused).ok).toBe(false);
    expect(fs.existsSync(worktree)).toBe(true);

    // A merge target that does not resolve is a usage error: exit 2.
    const usage = rushIn(fixtureRoot, [
      'worktree-remove',
      '--branch',
      'testbed-codes',
      '--from',
      source,
      '--merged-into',
      'testbed-no-such-ref',
    ]);
    expect(usage.status).toBe(2);
    expect(fs.existsSync(worktree)).toBe(true);

    const removed = rushIn(fixtureRoot, [
      'worktree-remove',
      '--branch',
      'testbed-codes',
      '--from',
      source,
      '--force',
      '--json',
    ]);
    expectOk(removed, 'rush worktree-remove --force');
    expect(jsonReport(removed).removalProof).toBe('forced');
    expect(fs.existsSync(worktree)).toBe(false);
  });

  it('--json-file holds the result while Rush prints its banner on stdout', () => {
    const createdFile = path.join(scratch, 'json-file-create.json');
    const removedFile = path.join(scratch, 'json-file-remove.json');
    for (const file of [createdFile, removedFile]) fs.rmSync(file, { force: true });
    const createArgs = [
      'worktree-create',
      '--branch',
      'testbed-json-file',
      '--from',
      source,
      '--json-file',
      createdFile,
    ];
    const created = rushIn(fixtureRoot, createArgs);
    expectOk(created, 'rush worktree-create --json-file');
    // No --json, so stdout is Rush's banner and the human report, not JSON.
    expect(created.stdout).toContain('Rush Multi-Project Build Tool');
    expect(() => JSON.parse(created.stdout) as unknown).toThrow();
    expect(created.stdout.trimEnd().endsWith(`Result: ${createdFile}`)).toBe(true);
    const envelope = JSON.parse(fs.readFileSync(createdFile, 'utf8')) as {
      status: string;
      exitCode: number;
      data: Report;
    };
    const worktree = fs.realpathSync(path.join(worktreesRoot, 'testbed-json-file'));
    expect(envelope).toMatchObject({ status: 'success', exitCode: 0 });
    expect(envelope.data.ok).toBe(true);
    expect(envelope.data.worktreePath).toBe(worktree);

    // The same path again: refused before anything runs, the file kept.
    const written = fs.readFileSync(createdFile, 'utf8');
    const again = rushIn(fixtureRoot, createArgs);
    expect(again.status).toBe(2);
    expect(again.stderr).toContain(`--json-file ${createdFile} already exists`);
    expect(fs.readFileSync(createdFile, 'utf8')).toBe(written);

    const removed = rushIn(fixtureRoot, [
      'worktree-remove',
      '--branch',
      'testbed-json-file',
      '--from',
      source,
      '--json-file',
      removedFile,
    ]);
    expectOk(removed, 'rush worktree-remove --json-file');
    expect(JSON.parse(fs.readFileSync(removedFile, 'utf8'))).toMatchObject({
      status: 'success',
      exitCode: 0,
      data: { ok: true, removalProof: 'ancestry' },
    });
    expect(fs.existsSync(worktree)).toBe(false);
  });

  it('an invalid options file in the source checkout is still a usage error (exit 2)', () => {
    withFile(sourceOptions, '{ "nope": 1 }\n', () => {
      const result = rushIn(fixtureRoot, [
        'worktree-create',
        '--branch',
        'testbed-options',
        '--from',
        source,
      ]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('unknown key "nope"');
    });
    expect(fs.existsSync(path.join(worktreesRoot, 'testbed-options'))).toBe(false);
  });

  it('Rush itself reads the repo options file first: one it cannot parse stops the command (exit 1)', () => {
    withFile(fixtureOptions, '{ not json', () => {
      const result = rushIn(fixtureRoot, [
        'worktree-create',
        '--branch',
        'testbed-options',
        '--from',
        path.join(scratch, 'missing'),
      ]);
      expect(result.status).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain('Error reading');
    });
  });

  it('a command typed in a fixture subfolder behaves as at the root', () => {
    // Relative to the repo root, as Rush resolved it when it ran global
    // commands in a shell there.
    const relativeSource = path.relative(fixtureRoot, source);
    const args = ['worktree-create', '--branch', 'testbed-sub', '--from', relativeSource, '--json'];
    const atRoot = rushIn(fixtureRoot, args);
    expectOk(atRoot, 'rush worktree-create at the fixture root');
    const inSubfolder = rushIn(subfolder, args);
    expectOk(inSubfolder, 'rush worktree-create in projects/lib-a');

    const first = jsonReport(atRoot);
    const second = jsonReport(inSubfolder);
    expect(second.worktreePath).toBe(first.worktreePath);
    expect(second.converged).toBe(true);
    expect(first.worktreePath).toBe(fs.realpathSync(path.join(worktreesRoot, 'testbed-sub')));

    const removed = rushIn(subfolder, [
      'worktree-remove',
      '--branch',
      'testbed-sub',
      '--from',
      relativeSource,
    ]);
    expectOk(removed, 'rush worktree-remove in projects/lib-a');
    expect(fs.existsSync(first.worktreePath)).toBe(false);
  });

  it('rush list loads no file from the plugin package; its own commands do', () => {
    const listLog = path.join(scratch, 'loads-list.txt');
    const list = rushIn(fixtureRoot, ['list'], {
      NODE_OPTIONS: `--require ${recorder}`,
      TESTBED_LOAD_LOG: listLog,
    });
    expectOk(list, 'rush list');
    expect(fs.readFileSync(listLog, 'utf8').length).toBeGreaterThan(0);
    expect(loadedFrom(listLog, installedPackage)).toEqual([]);

    // The same recorder sees the entry point load when a plugin command runs.
    const commandLog = path.join(scratch, 'loads-command.txt');
    const command = rushIn(
      fixtureRoot,
      ['worktree-create', '--branch', 'testbed-loads', '--from', path.join(scratch, 'missing')],
      { NODE_OPTIONS: `--require ${recorder}`, TESTBED_LOAD_LOG: commandLog },
    );
    expect(command.status).toBe(2);
    expect(loadedFrom(commandLog, installedPackage)).toContain(
      path.join(fs.realpathSync(installedPackage), 'dist', 'plugin.cjs'),
    );
  });

  it('rush install in a new worktree reuses the running Rush; remove recycles the tree', () => {
    const rushSource = scratchRushRepo('rush-source');

    const created = rushIn(fixtureRoot, [
      'worktree-create',
      '--branch',
      'testbed-engine',
      '--from',
      rushSource,
      '--json',
    ]);
    expectOk(created, 'rush worktree-create with install');
    const report = jsonReport(created);
    expect(report.stages.map((stage) => stage.name)).toContain('rush-install');
    expect(report.engine?.kind).toBe('invoking-rush');
    // No engine was installed into the worktree with npm.
    expect(fs.existsSync(path.join(report.worktreePath, 'common', 'temp', 'install-run'))).toBe(
      false,
    );

    const removed = rushIn(fixtureRoot, [
      'worktree-remove',
      '--branch',
      'testbed-engine',
      '--from',
      rushSource,
      '--json',
    ]);
    expectOk(removed, 'rush worktree-remove');
    const removal = jsonReport(removed);
    expect(removal.removalProof).toBe('ancestry');
    expect(path.dirname(removal.recycled ?? '')).toBe(
      path.join(fs.realpathSync(rushSource), '.git', 'rush-worktree-recycler'),
    );
    expect(fs.existsSync(report.worktreePath)).toBe(false);
  });

  it('worktree-template builds a template; a create copies its install state and installs the rest', () => {
    // pnpm's global virtual store keeps package folders out of the checkout,
    // which is what makes the install state small enough to copy. pnpm 10
    // reads settings from npm_config_* variables and pnpm 11+ from
    // pnpm_config_*, so the lane matrix needs both.
    const repo = scratchRushRepo('rush-hydrate', {
      projects: {
        'projects/lib': { name: 'lib', version: '1.0.0', private: true },
        'projects/app': {
          name: 'app',
          version: '1.0.0',
          private: true,
          dependencies: { lib: 'workspace:*', picocolors: '1.1.1' },
        },
      },
      pnpmConfig: {
        environmentVariables: {
          npm_config_enable_global_virtual_store: { value: 'true', override: true },
          pnpm_config_enable_global_virtual_store: { value: 'true', override: true },
          // pnpm 10 turns the store off whenever it detects CI (pnpm 10.34.10 dist/pnpm.cjs:19620); hydration runs on developer machines, so this makes pnpm 10 behave as it does there.
          npm_config_ci: { value: 'false', override: true },
        },
      },
      files: {
        [optionsFile]: `${JSON.stringify({ hydrate: { enabled: true, refresh: 'manual' } })}\n`,
      },
    });
    const templatePath = path.join(
      fs.realpathSync(repo),
      '.git',
      'rush-worktree-template',
      'template',
    );

    const before = rushIn(fixtureRoot, ['worktree-template', '--from', repo, '--json']);
    expectOk(before, 'rush worktree-template (status)');
    expect(templateReport(before).exists).toBe(false);

    const refreshed = rushIn(fixtureRoot, [
      'worktree-template',
      '--refresh',
      '--from',
      repo,
      '--json',
    ]);
    expectOk(refreshed, 'rush worktree-template --refresh');
    const template = templateReport(refreshed);
    expect(template.templatePath).toBe(templatePath);
    expect(template.stamp?.hydratable, template.stamp?.reason).toBe(true);
    expect(template.stamp?.commit).toBe(git(['rev-parse', 'HEAD'], repo).trim());

    // hydrate.enabled in the options file turns it on.
    const created = rushIn(fixtureRoot, [
      'worktree-create',
      '--branch',
      'testbed-hydrated',
      '--from',
      repo,
      '--json',
    ]);
    expectOk(created, 'rush worktree-create (hydrated)');
    const report = jsonReport(created);
    expect(report.hydration?.action, report.hydration?.detail).toBe('hydrated');
    expect(report.stages.map((stage) => stage.name)).toEqual(
      expect.arrayContaining(['hydrate', 'rush-install', 'hydrate-check']),
    );
    expect(report.hydration?.leftover).toBe(0);
    const flag = JSON.parse(
      fs.readFileSync(
        path.join(report.worktreePath, 'common', 'temp', 'last-install.flag'),
        'utf8',
      ),
    ) as { rushJsonFolder: string };
    expect(flag.rushJsonFolder).toBe(report.worktreePath);
    // The project resolves its dependencies inside the worktree.
    const resolved = run(
      process.execPath,
      ['-p', "[require.resolve('picocolors'), require.resolve('lib/package.json')].join('\\n')"],
      path.join(report.worktreePath, 'projects', 'app'),
    );
    expectOk(resolved, 'require.resolve in the hydrated worktree');
    expect(resolved.stdout).not.toContain(templatePath);
    expect(resolved.stdout).toContain(path.join(report.worktreePath, 'projects', 'lib'));

    // --no-hydrate reaches the plugin through Rush and wins over the options file.
    const plain = rushIn(fixtureRoot, [
      'worktree-create',
      '--branch',
      'testbed-plain',
      '--from',
      repo,
      '--no-hydrate',
      '--json',
    ]);
    expectOk(plain, 'rush worktree-create --no-hydrate');
    const plainReport = jsonReport(plain);
    expect(plainReport.stages.map((stage) => stage.name)).not.toContain('hydrate');
    // pnpm's hidden hoisting folder, which bin shims put on NODE_PATH, holds
    // the same packages either way.
    const hidden = (root: string): string[] =>
      fs
        .readdirSync(path.join(root, 'common', 'temp', 'node_modules', '.pnpm', 'node_modules'))
        .toSorted();
    expect(hidden(plainReport.worktreePath).length).toBeGreaterThan(0);
    expect(hidden(report.worktreePath)).toEqual(hidden(plainReport.worktreePath));

    for (const branch of ['testbed-hydrated', 'testbed-plain']) {
      expectOk(
        rushIn(fixtureRoot, ['worktree-remove', '--branch', branch, '--from', repo, '--json']),
        `rush worktree-remove ${branch}`,
      );
    }
    const removed = rushIn(fixtureRoot, [
      'worktree-template',
      '--remove',
      '--from',
      repo,
      '--json',
    ]);
    expectOk(removed, 'rush worktree-template --remove');
    expect(templateReport(removed).ok).toBe(true);
    expect(fs.existsSync(templatePath)).toBe(false);
    expect(git(['worktree', 'list', '--porcelain'], repo)).not.toContain('rush-worktree-template');
  });

  it('under CI with no override, pnpm 10 refuses the copy with its reason and pnpm 11+ hydrates', () => {
    // pnpm 10.34.10 turns the global virtual store off in CI whatever is set
    // (dist/pnpm.cjs:19620); pnpm 11.11.0 only when nothing set it
    // (dist/pnpm.mjs:149181). Either way the create installs: a refused copy
    // is a reason in the report, not a failure and not a silent fallback.
    const refuses = Number(fixturePnpmVersion().split('.')[0]) <= 10;
    const repo = scratchRushRepo('rush-hydrate-ci', {
      projects: {
        'projects/app': {
          name: 'app',
          version: '1.0.0',
          private: true,
          dependencies: { picocolors: '1.1.1' },
        },
      },
      pnpmConfig: {
        environmentVariables: {
          CI: { value: 'true', override: true },
          npm_config_enable_global_virtual_store: { value: 'true', override: true },
          pnpm_config_enable_global_virtual_store: { value: 'true', override: true },
        },
      },
      files: {
        [optionsFile]: `${JSON.stringify({ hydrate: { enabled: true, refresh: 'manual' } })}\n`,
      },
    });

    const refreshed = rushIn(fixtureRoot, [
      'worktree-template',
      '--refresh',
      '--from',
      repo,
      '--json',
    ]);
    expectOk(refreshed, 'rush worktree-template --refresh (CI)');
    const stamp = templateReport(refreshed).stamp;
    expect(stamp?.hydratable, stamp?.reason).toBe(!refuses);
    expect(stamp?.reason).toEqual(
      refuses ? expect.stringContaining('enableGlobalVirtualStore') : undefined,
    );

    const created = rushIn(fixtureRoot, [
      'worktree-create',
      '--branch',
      'testbed-ci',
      '--from',
      repo,
      '--json',
    ]);
    expectOk(created, 'rush worktree-create (CI)');
    const report = jsonReport(created);
    expect(report.hydration?.action, report.hydration?.detail).toBe(
      refuses ? 'skipped' : 'hydrated',
    );
    expect(report.hydration?.detail).toContain(
      refuses
        ? `the template cannot be copied: ${stamp?.reason}`
        : 'copied install state from the template',
    );
    expect(report.stages.map((stage) => stage.name)).toContain('rush-install');
    expect(
      fs.existsSync(path.join(report.worktreePath, 'common', 'temp', 'last-install.flag')),
    ).toBe(true);

    expectOk(
      rushIn(fixtureRoot, ['worktree-remove', '--branch', 'testbed-ci', '--from', repo, '--json']),
      'rush worktree-remove testbed-ci',
    );
    expectOk(
      rushIn(fixtureRoot, ['worktree-template', '--remove', '--from', repo, '--json']),
      'rush worktree-template --remove (CI)',
    );
  });

  it('leaves the repo clean (§0 no-mutation rule)', () => {
    expect(gitStatusTestbed()).toEqual([]);
  });
});
