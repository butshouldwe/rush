import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  globalRushInstall,
  installRunEngineFolder,
  requestedRushVersion,
  resolveRushEngine,
  rushLauncherOnPath,
  rushLauncherScript,
} from './rushEngine.js';
import { realTmpDir } from './testing/realTmpDir.js';

let tmp: string;
let source: string;
let worktree: string;
beforeEach(() => {
  tmp = realTmpDir('rush-engine-');
  source = path.join(tmp, 'source');
  worktree = path.join(tmp, 'worktree');
  for (const root of [source, worktree]) {
    fs.mkdirSync(path.join(root, 'common', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'common', 'scripts', 'install-run-rush.js'), '// stub');
    writeRushJson(root, '5.177.2');
  }
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeRushJson(root: string, version: string): void {
  // rush.json allows comments, which is why install-run-rush.js reads the
  // version with a pattern rather than JSON.parse.
  fs.writeFileSync(
    path.join(root, 'rush.json'),
    `{\n  // pinned\n  "rushVersion": "${version}",\n  "pnpmVersion": "11.11.0"\n}\n`,
  );
}

/** A `@microsoft/rush` package with its launcher script. */
function rushPackage(
  folder: string,
  name: string = '@microsoft/rush',
  version: string = '5.100.0',
): string {
  const bin = path.join(folder, 'bin', 'rush');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/usr/bin/env node\n', { mode: 0o755 });
  fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name, version }));
  return bin;
}

/** A global install of the version selector, as `npm install -g` lays it
 * out: `<prefix>/bin/rush` links to the package's launcher. Returns the PATH
 * folder and the launcher. */
function globalRush(version: string): { folder: string; launcher: string } {
  const prefix = path.join(tmp, `global-${version}`);
  const launcher = rushPackage(
    path.join(prefix, 'lib', 'node_modules', '@microsoft', 'rush'),
    '@microsoft/rush',
    version,
  );
  const folder = path.join(prefix, 'bin');
  fs.mkdirSync(folder, { recursive: true });
  fs.symlinkSync(launcher, path.join(folder, 'rush'));
  return { folder, launcher };
}

/** Marks `version` installed for `node` in a Rush global folder, as
 * RushVersionSelector does after its npm install. */
function selectorInstalled(globalFolder: string, version: string, node: string): string {
  const folder = path.join(globalFolder, `node-${process.version}`, `rush-${version}`);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'last-install.flag'), JSON.stringify({ node }));
  return folder;
}

/** An install-run engine for `version`, installed for `node`. */
function installEngine(root: string, version: string, node: string = process.version): string {
  const folder = installRunEngineFolder(root, version);
  const bin = rushPackage(path.join(folder, 'node_modules', '@microsoft', 'rush'));
  fs.writeFileSync(path.join(folder, 'installed.flag'), node);
  return bin;
}

const NO_ENV: NodeJS.ProcessEnv = {};

describe('requestedRushVersion', () => {
  it('reads rushVersion from a rush.json with comments', () => {
    expect(requestedRushVersion(worktree, NO_ENV)).toBe('5.177.2');
  });

  it('RUSH_PREVIEW_VERSION wins, as it does for install-run-rush.js', () => {
    expect(requestedRushVersion(worktree, { RUSH_PREVIEW_VERSION: '5.999.0' })).toBe('5.999.0');
  });

  it('is undefined without a rush.json', () => {
    expect(requestedRushVersion(path.join(tmp, 'nowhere'), NO_ENV)).toBeUndefined();
  });
});

describe('rushLauncherScript', () => {
  it('resolves a symlinked launcher to the real @microsoft/rush script', () => {
    const bin = rushPackage(path.join(tmp, 'global', 'node_modules', '@microsoft', 'rush'));
    const link = path.join(tmp, 'rush-on-path');
    fs.symlinkSync(bin, link);
    // A symlink named anything else still resolves: the real file is checked.
    expect(rushLauncherScript(link)).toBe(bin);
  });

  it('rejects a script whose package is not @microsoft/rush', () => {
    const bin = rushPackage(path.join(tmp, 'other'), 'not-rush');
    expect(rushLauncherScript(bin)).toBeUndefined();
  });

  it('rejects a script that is not bin/rush, and a missing file', () => {
    const folder = path.join(tmp, 'pkg');
    rushPackage(folder);
    const rushx = path.join(folder, 'bin', 'rushx');
    fs.writeFileSync(rushx, '');
    expect(rushLauncherScript(rushx)).toBeUndefined();
    expect(rushLauncherScript(path.join(tmp, 'missing', 'bin', 'rush'))).toBeUndefined();
  });
});

describe('resolveRushEngine', () => {
  it('uses rush from PATH when the worktree has no install-run-rush.js', () => {
    fs.rmSync(path.join(worktree, 'common', 'scripts', 'install-run-rush.js'));
    const engine = resolveRushEngine({ worktreePath: worktree, sourceRoot: source, env: NO_ENV });
    expect(engine).toMatchObject({ kind: 'path', bin: 'rush', prefixArgs: [] });
  });

  it('bootstraps when no engine is installed anywhere', () => {
    const engine = resolveRushEngine({ worktreePath: worktree, sourceRoot: source, env: NO_ENV });
    expect(engine.kind).toBe('bootstrap');
    expect(engine.bin).toBe(process.execPath);
    expect(engine.prefixArgs).toEqual([
      path.join(worktree, 'common', 'scripts', 'install-run-rush.js'),
    ]);
    expect(engine.env).toBeUndefined();
  });

  it("reuses the source checkout's engine in place, with its bin folder first on PATH", () => {
    const bin = installEngine(source, '5.177.2');
    const engine = resolveRushEngine({
      worktreePath: worktree,
      sourceRoot: source,
      env: { PATH: '/usr/bin' },
    });
    expect(engine.kind).toBe('source-checkout');
    expect(engine.bin).toBe(process.execPath);
    expect(engine.prefixArgs).toEqual([bin]);
    const binFolder = path.join(installRunEngineFolder(source, '5.177.2'), 'node_modules', '.bin');
    expect(engine.env).toEqual({ PATH: `${binFolder}${path.delimiter}/usr/bin` });
    // Read in place: nothing was copied or linked into the worktree.
    expect(fs.existsSync(path.join(worktree, 'common', 'temp'))).toBe(false);
  });

  it('keeps the spelling of an existing Path key (Windows)', () => {
    installEngine(source, '5.177.2');
    const engine = resolveRushEngine({
      worktreePath: worktree,
      sourceRoot: source,
      env: { Path: 'C:\\bin' },
    });
    expect(Object.keys(engine.env ?? {})).toEqual(['Path']);
  });

  it('ignores a source engine installed for another Node, or for another Rush version', () => {
    installEngine(source, '5.177.2', 'v20.0.0');
    installEngine(source, '5.172.0');
    const engine = resolveRushEngine({ worktreePath: worktree, sourceRoot: source, env: NO_ENV });
    expect(engine.kind).toBe('bootstrap');
  });

  it("prefers the worktree's own installed engine (a converge)", () => {
    installEngine(source, '5.177.2');
    installEngine(worktree, '5.177.2');
    const engine = resolveRushEngine({ worktreePath: worktree, sourceRoot: source, env: NO_ENV });
    expect(engine.kind).toBe('worktree');
    expect(engine.prefixArgs[0]).toContain('install-run-rush.js');
  });

  it('keeps install-run-rush.js when RUSH_TEMP_FOLDER already shares one engine', () => {
    installEngine(source, '5.177.2');
    const engine = resolveRushEngine({
      worktreePath: worktree,
      sourceRoot: source,
      env: { RUSH_TEMP_FOLDER: path.join(tmp, 'shared-temp') },
    });
    expect(engine.kind).toBe('worktree');
  });

  it('bootstraps when rush.json names no rushVersion', () => {
    fs.writeFileSync(path.join(worktree, 'rush.json'), '{"projects": []}');
    installEngine(source, '5.177.2');
    const engine = resolveRushEngine({ worktreePath: worktree, sourceRoot: source, env: NO_ENV });
    expect(engine.kind).toBe('bootstrap');
  });

  describe('the invoking Rush', () => {
    let launcher: string;
    beforeEach(() => {
      launcher = rushPackage(path.join(tmp, 'global', 'node_modules', '@microsoft', 'rush'));
    });

    it('is reused when the worktree asks for the version it runs', () => {
      installEngine(source, '5.177.2');
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        invokingRush: { entry: launcher, repoRoot: source },
        env: NO_ENV,
      });
      expect(engine.kind).toBe('invoking-rush');
      expect(engine.bin).toBe(process.execPath);
      expect(engine.prefixArgs).toEqual([launcher]);
      expect(engine.env).toBeUndefined();
    });

    it("is skipped when the worktree's rush.json asks for another version", () => {
      writeRushJson(worktree, '5.181.0');
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        invokingRush: { entry: launcher, repoRoot: source },
        env: NO_ENV,
      });
      expect(engine.kind).toBe('bootstrap');
      expect(engine.detail).toContain('5.181.0');
    });

    it('is skipped when the entry is not a Rush launcher (vitest, a wrapper script)', () => {
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        invokingRush: { entry: path.join(tmp, 'forks.js'), repoRoot: source },
        env: NO_ENV,
      });
      expect(engine.kind).toBe('bootstrap');
    });

    it('matches under RUSH_PREVIEW_VERSION, which both sides honour', () => {
      writeRushJson(worktree, '5.181.0');
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        invokingRush: { entry: launcher, repoRoot: source },
        env: { RUSH_PREVIEW_VERSION: '5.999.0' },
      });
      expect(engine.kind).toBe('invoking-rush');
    });
  });

  describe('the running checkout (a linked worktree of the source)', () => {
    let running: string;
    beforeEach(() => {
      running = path.join(tmp, 'running');
      fs.mkdirSync(running);
      writeRushJson(running, '5.177.2');
    });

    it("is looked in before the source checkout, with its engine's bin folder on PATH", () => {
      const bin = installEngine(running, '5.177.2');
      installEngine(source, '5.177.2');
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        runningRoot: running,
        env: { PATH: '/usr/bin' },
      });
      expect(engine.kind).toBe('source-checkout');
      expect(engine.prefixArgs).toEqual([bin]);
      const folder = installRunEngineFolder(running, '5.177.2');
      expect(engine.env).toEqual({
        PATH: `${path.join(folder, 'node_modules', '.bin')}${path.delimiter}/usr/bin`,
      });
      expect(engine.detail).toBe(`the running checkout's Rush 5.177.2 (${folder})`);
    });

    it('falls through to the source checkout when its engine is for another Node', () => {
      installEngine(running, '5.177.2', 'v20.0.0');
      const bin = installEngine(source, '5.177.2');
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        runningRoot: running,
        env: NO_ENV,
      });
      expect(engine.prefixArgs).toEqual([bin]);
      expect(engine.detail).toContain("the source checkout's Rush 5.177.2");
    });

    it('is the source checkout itself when the command ran from the main checkout', () => {
      installEngine(source, '5.177.2');
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        runningRoot: source,
        env: NO_ENV,
      });
      expect(engine.detail).toContain("the source checkout's Rush");
    });
  });

  describe('the Rush on PATH', () => {
    let globalFolder: string;
    beforeEach(() => {
      globalFolder = path.join(tmp, 'rush-global');
    });

    it('is reused, started with this Node, when it is the version the worktree asks for', () => {
      const { folder, launcher } = globalRush('5.177.2');
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        env: { PATH: folder, RUSH_GLOBAL_FOLDER: globalFolder },
      });
      expect(engine).toEqual({
        kind: 'global-rush',
        bin: process.execPath,
        prefixArgs: [launcher],
        detail: `the Rush on PATH, which is Rush 5.177.2 (${path.dirname(path.dirname(launcher))})`,
      });
    });

    it('is reused when it has installed that version for this Node', () => {
      const { folder, launcher } = globalRush('5.182.1');
      const installed = selectorInstalled(globalFolder, '5.177.2', process.versions.node);
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        env: { PATH: folder, RUSH_GLOBAL_FOLDER: globalFolder },
      });
      expect(engine.kind).toBe('global-rush');
      expect(engine.prefixArgs).toEqual([launcher]);
      expect(engine.detail).toBe(
        `the Rush on PATH, which has installed Rush 5.177.2 (${installed})`,
      );
    });

    it('finds the global folder in the home folder without RUSH_GLOBAL_FOLDER', () => {
      const { folder } = globalRush('5.182.1');
      const home = path.join(tmp, 'home');
      selectorInstalled(path.join(home, '.rush'), '5.177.2', process.versions.node);
      const posix = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        env: { PATH: folder, HOME: home },
      });
      expect(posix.kind).toBe('global-rush');
      expect(globalRushInstall('5.177.2', { USERPROFILE: home }, 'win32')).toBeDefined();
      expect(globalRushInstall('5.177.2', { HOME: home }, 'win32')).toBeUndefined();
      expect(globalRushInstall('5.177.2', {}, 'linux')).toBeUndefined();
    });

    it('is skipped when it would install the version first: bootstrap, as before', () => {
      const { folder } = globalRush('5.182.1');
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        env: { PATH: folder, RUSH_GLOBAL_FOLDER: globalFolder },
      });
      expect(engine.kind).toBe('bootstrap');
    });

    it('is skipped when its install is for another Node, or its flag holds anything else', () => {
      const { folder } = globalRush('5.182.1');
      const env = { PATH: folder, RUSH_GLOBAL_FOLDER: globalFolder };
      const installed = selectorInstalled(globalFolder, '5.177.2', '20.0.0');
      expect(resolveRushEngine({ worktreePath: worktree, sourceRoot: source, env }).kind).toBe(
        'bootstrap',
      );
      const flag = path.join(installed, 'last-install.flag');
      for (const state of ['null', '{}', JSON.stringify({ node: process.versions.node, x: 1 })]) {
        fs.writeFileSync(flag, state);
        expect(globalRushInstall('5.177.2', env)).toBeUndefined();
      }
    });

    it('comes after an installed engine in a checkout', () => {
      const { folder } = globalRush('5.177.2');
      const bin = installEngine(source, '5.177.2');
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        env: { PATH: folder },
      });
      expect(engine.kind).toBe('source-checkout');
      expect(engine.prefixArgs).toEqual([bin]);
    });

    it('respects a wrapper first on PATH: a launcher behind it is not used', () => {
      const wrappers = path.join(tmp, 'wrappers');
      fs.mkdirSync(wrappers);
      fs.writeFileSync(path.join(wrappers, 'rush'), '#!/bin/sh\nexec rush "$@"\n', { mode: 0o755 });
      const { folder } = globalRush('5.177.2');
      const PATH = [wrappers, folder].join(':');
      expect(rushLauncherOnPath({ PATH }, 'linux')).toBeUndefined();
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        env: { PATH },
        platform: 'linux',
      });
      expect(engine.kind).toBe('bootstrap');
    });

    it('skips a rush that is not executable, as a shell does', () => {
      const plain = path.join(tmp, 'plain');
      fs.mkdirSync(plain);
      fs.writeFileSync(path.join(plain, 'rush'), '', { mode: 0o644 });
      const { folder, launcher } = globalRush('5.177.2');
      expect(rushLauncherOnPath({ PATH: [plain, folder].join(':') }, 'linux')).toBe(launcher);
    });

    it("on Windows, is the launcher beside npm's rush.cmd", () => {
      const prefix = path.join(tmp, 'npm-global');
      const launcher = rushPackage(
        path.join(prefix, 'node_modules', '@microsoft', 'rush'),
        '@microsoft/rush',
        '5.177.2',
      );
      fs.writeFileSync(path.join(prefix, 'rush.cmd'), '@node "%~dp0\\node_modules\\..." %*\r\n');
      expect(rushLauncherOnPath({ Path: prefix }, 'win32')).toBe(launcher);
      const engine = resolveRushEngine({
        worktreePath: worktree,
        sourceRoot: source,
        env: { Path: prefix },
        platform: 'win32',
      });
      expect(engine.kind).toBe('global-rush');
      expect(engine.prefixArgs).toEqual([launcher]);
    });
  });
});
