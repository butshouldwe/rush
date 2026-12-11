import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  expectOk,
  fixtureRoot,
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
  stages: Array<{ name: string; ok: boolean; detail: string }>;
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
    // A Rush repo with no projects, pinned to the Rush the fixture runs, so
    // the launcher running this command asks for the same version.
    const rushSource = path.join(scratch, 'rush-source');
    fs.rmSync(rushSource, { recursive: true, force: true });
    const scripts = path.join(rushSource, 'common', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    for (const name of ['install-run.js', 'install-run-rush.js', 'package.json']) {
      fs.copyFileSync(path.join(fixtureRoot, 'common', 'scripts', name), path.join(scripts, name));
    }
    // useWorkspaces seals a Rush repo nested in this pnpm workspace (README).
    const rushConfig = path.join(rushSource, 'common', 'config', 'rush');
    fs.mkdirSync(rushConfig, { recursive: true });
    fs.copyFileSync(
      path.join(fixtureRoot, 'common', 'config', 'rush', 'pnpm-config.json'),
      path.join(rushConfig, 'pnpm-config.json'),
    );
    fs.writeFileSync(
      path.join(rushSource, 'rush.json'),
      `${JSON.stringify(
        {
          rushVersion: fixtureRushVersion(),
          pnpmVersion: '11.11.0',
          nodeSupportedVersionRange: '>=22.0.0 <27.0.0',
          projects: [],
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(path.join(rushSource, '.gitignore'), 'common/temp/\n');
    git(['init', '-q', '-b', 'main'], rushSource);
    expectOk(rushIn(rushSource, ['update']), 'rush update in the scratch Rush repo');
    git(['add', '-A'], rushSource);
    git(['commit', '-qm', 'init'], rushSource);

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

  it('leaves the repo clean (§0 no-mutation rule)', () => {
    expect(gitStatusTestbed()).toEqual([]);
  });
});
