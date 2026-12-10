import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  installRunEngineFolder,
  requestedRushVersion,
  resolveRushEngine,
  rushLauncherScript,
} from './rushEngine.js';

let tmp: string;
let source: string;
let worktree: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rush-engine-')));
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
function rushPackage(folder: string, name: string = '@microsoft/rush'): string {
  const bin = path.join(folder, 'bin', 'rush');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/usr/bin/env node\n');
  fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name }));
  return bin;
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
});
