import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTALL_LOG, runRushInstall } from './install.js';
import { resolveRushEngine, rushOnPath } from './rushEngine.js';
import { runProcess, type ProcessRunner } from './stages.js';
import { realTmpDir } from './testing/realTmpDir.js';

// The one unit file the Windows CI job runs as well (job `windows-smoke`), so it
// uses Node and the file system only: no git, no POSIX paths or modes.

/** Every spawnSync call, as the program to start, its arguments and the
 * shell option, so a test can say what was started as well as what came out. */
const spawned = vi.hoisted(() => [] as { file: string; args: string[]; shell: unknown }[]);
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const spawnSync = (file: string, args: readonly string[], options?: { shell?: unknown }) => {
    spawned.push({ file, args: [...args], shell: options?.shell });
    return actual.spawnSync(file, args, options as Parameters<typeof actual.spawnSync>[2]);
  };
  return { ...actual, spawnSync };
});

/** A launcher that prints the arguments it was given, as JSON. */
const ECHO_ARGV = 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n';

/** Values a program must receive with their spelling unchanged: spaces,
 * double quotes, backslashes (one at the end, one before a quote), an empty
 * value and non-ASCII text. */
const VALUES = ['C:\\some dir\\', 'say "hi"', 'a\\"b', '', 'ünïcödé ✓', '--flag=one two'];

let tmp: string;
beforeEach(() => {
  tmp = realTmpDir('worktree-spawn-');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** npm's global folder on Windows: `rush.cmd`, with the package in
 * `node_modules` beside it. Returns the folder and the launcher's real path. */
function npmGlobalFolder(name: string, withPackage = true): { folder: string; launcher: string } {
  const folder = path.join(tmp, name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'rush.cmd'), '@echo off\r\n');
  const rushPackage = path.join(folder, 'node_modules', '@microsoft', 'rush');
  const launcher = path.join(rushPackage, 'bin', 'rush');
  if (withPackage) {
    fs.mkdirSync(path.dirname(launcher), { recursive: true });
    fs.writeFileSync(
      path.join(rushPackage, 'package.json'),
      JSON.stringify({ name: '@microsoft/rush' }),
    );
    fs.writeFileSync(launcher, ECHO_ARGV);
  }
  return { folder, launcher: withPackage ? fs.realpathSync(launcher) : launcher };
}

/** A checkout with a rush.json and no common/scripts/install-run-rush.js, so
 * the engine comes from PATH. */
function checkoutWithoutInstallRun(): string {
  const checkout = path.join(tmp, 'checkout');
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, 'rush.json'), '{ "rushVersion": "5.182.1" }');
  return checkout;
}

describe('rushOnPath', () => {
  it('off Windows, starts rush as it is', () => {
    const { folder } = npmGlobalFolder('npm');
    expect(rushOnPath({ PATH: folder }, 'linux')).toEqual({
      kind: 'path',
      bin: 'rush',
      prefixArgs: [],
      detail: 'rush from PATH',
    });
  });

  it("on Windows, starts the launcher behind npm's rush.cmd with this Node", () => {
    const { folder, launcher } = npmGlobalFolder('npm');
    const engine = rushOnPath({ PATH: folder }, 'win32');
    expect(engine).toEqual({
      kind: 'path',
      bin: process.execPath,
      prefixArgs: [launcher],
      detail: `the Rush on PATH (${launcher})`,
    });
  });

  it('reads PATH in order, under any spelling of its key, skipping folders without rush', () => {
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty);
    const first = npmGlobalFolder('first');
    npmGlobalFolder('second');
    const engine = rushOnPath(
      { Path: [empty, '', first.folder, path.join(tmp, 'second')].join(';') },
      'win32',
    );
    expect(engine.prefixArgs).toEqual([first.launcher]);
  });

  it('a rush.exe or rush.com starts as it is, ahead of a script in the same folder', () => {
    const { folder } = npmGlobalFolder('volta');
    for (const name of ['rush.exe', 'rush.com']) {
      fs.writeFileSync(path.join(folder, name), '');
    }
    expect(rushOnPath({ PATH: folder }, 'win32')).toMatchObject({
      bin: path.join(folder, 'rush.com'),
      prefixArgs: [],
    });
  });

  it('a rush.cmd with no launcher beside it is reported, and the install runs nothing', () => {
    const { folder } = npmGlobalFolder('pnpm-home', false);
    const engine = rushOnPath({ PATH: folder }, 'win32');
    expect(engine.unavailable).toBe(
      `rush on PATH is ${path.join(folder, 'rush.cmd')}, which Node starts only through a shell, and ${path.join(folder, 'node_modules', '@microsoft', 'rush')} is not beside it to start instead; add common/scripts/install-run-rush.js to the repository, or install Rush with npm install -g @microsoft/rush`,
    );

    const calls: string[] = [];
    const recording: ProcessRunner = (bin) => {
      calls.push(bin);
      return { status: 0, stdout: '', stderr: '' };
    };
    const saved = process.env.PATH;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    process.env.PATH = folder;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const checkout = checkoutWithoutInstallRun();
      const run = runRushInstall(checkout, tmp, [], undefined, recording);
      const log = path.join(checkout, INSTALL_LOG);
      expect(run.outcome).toEqual({ ok: false, detail: `${engine.unavailable} · log: ${log}` });
      expect(run.report).toEqual({ log });
      expect(fs.readFileSync(log, 'utf8')).toContain(`# not started: ${engine.unavailable}\n`);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      process.env.PATH = saved;
    }
    expect(calls).toEqual([]);
  });

  it('with no rush on PATH, leaves the spawn to say so', () => {
    expect(rushOnPath({ PATH: tmp }, 'win32')).toMatchObject({ bin: 'rush', prefixArgs: [] });
    expect(rushOnPath({}, 'win32')).toMatchObject({ bin: 'rush', prefixArgs: [] });
  });
});

describe('starting a process with an argument array', () => {
  it('every value reaches rush exactly as given, through the PATH engine Windows resolves', () => {
    const { folder, launcher } = npmGlobalFolder('npm');
    const checkout = checkoutWithoutInstallRun();
    // Resolve and start as on Windows, on every platform: what the plugin
    // starts is decided by process.platform, not by the machine running it.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    spawned.length = 0;
    let run: ReturnType<ProcessRunner>;
    try {
      const engine = resolveRushEngine({
        worktreePath: checkout,
        sourceRoot: tmp,
        env: { PATH: folder },
        platform: 'win32',
      });
      run = runProcess(engine.bin, [...engine.prefixArgs, 'install', ...VALUES], tmp);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    expect(spawned).toEqual([
      { file: process.execPath, args: [launcher, 'install', ...VALUES], shell: undefined },
    ]);
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(['install', ...VALUES]);
  });

  it.runIf(process.platform === 'win32')(
    "native Windows: rush install through npm's rush.cmd on PATH gets its arguments unchanged",
    () => {
      const { folder } = npmGlobalFolder('npm');
      const saved = process.env.PATH;
      process.env.PATH = folder;
      try {
        const checkout = checkoutWithoutInstallRun();
        const run = runRushInstall(
          checkout,
          tmp,
          ['@scope/one', '@scope/two'],
          undefined,
          runProcess,
        );
        expect(run.outcome.ok, run.outcome.detail).toBe(true);
        // The install writes its output to the install log, where the
        // launcher's JSON line is the arguments it received.
        const log = fs.readFileSync(path.join(checkout, INSTALL_LOG), 'utf8');
        expect(log.split('\n').filter((line) => line.startsWith('['))).toEqual([
          JSON.stringify([
            'install',
            '--bypass-policy',
            '--to',
            '@scope/one',
            '--to',
            '@scope/two',
          ]),
        ]);
      } finally {
        process.env.PATH = saved;
      }
    },
  );

  it('no source file of this package passes a shell option to a process', () => {
    const src = path.dirname(fileURLToPath(import.meta.url));
    const offenders = fs
      .readdirSync(src)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .filter((name) =>
        /\bshell\s*:|\bexecSync\b/.test(fs.readFileSync(path.join(src, name), 'utf8')),
      );
    expect(offenders).toEqual([]);
  });
});
