import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTALL_LOG, linkSharedState, runRushInstall, type InstallPolicy } from './install.js';
import type { ProcessRunner, RunOptions } from './stages.js';
import { realTmpDir } from './testing/realTmpDir.js';

let checkout: string;
beforeEach(() => {
  checkout = realTmpDir('install-run-');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(checkout, { recursive: true, force: true });
});

const POLICY: InstallPolicy = { timeoutSeconds: 60, hints: {} };

function printing(text: string, status = 1): ProcessRunner {
  return (_bin, _args, _cwd, options) => {
    fs.writeSync(options!.outputFd!, text);
    return { status, stdout: '', stderr: '' };
  };
}

let clock = 0;
/** Date.now reads `clock`, which a run of {@link inTurn} moves on. */
function withClock(): void {
  clock = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
}

interface Run {
  text: string;
  /** Exit status; 1 when absent. */
  status?: number;
  /** The runner's error code instead of an exit status. */
  code?: string;
  /** Milliseconds the run takes, on the clock {@link withClock} sets. */
  ms?: number;
}

/** A runner that plays each run in turn, the last one again after the
 * others, and records the options of every call. */
function inTurn(...runs: Run[]): { exec: ProcessRunner; calls: RunOptions[] } {
  const calls: RunOptions[] = [];
  const exec: ProcessRunner = (_bin, _args, _cwd, options) => {
    const run = runs[calls.length] ?? runs.at(-1)!;
    calls.push({ ...options });
    fs.writeSync(options!.outputFd!, run.text);
    if (run.ms !== undefined) clock += run.ms;
    if (run.code === undefined) return { status: run.status ?? 1, stdout: '', stderr: '' };
    const error = Object.assign(new Error(`spawnSync rush ${run.code}`), { code: run.code });
    return { status: null, stdout: '', stderr: '', error };
  };
  return { exec, calls };
}

/** A store fault and a registry refusal as pnpm 11 prints them (see
 * installFailure.ts for where), and a failure no class names. */
const STORE_FAULT =
  "[ERR_PNPM_ENOTEMPTY] [importPackage /repo/common/temp/node_modules/.pnpm/a@1.0.0/node_modules/a] ENOTEMPTY: directory not empty, rename 'a_tmp_1_1' -> 'a'\n";
const FORBIDDEN = '[ERR_PNPM_FETCH_403] GET https://registry.example.com/a: Forbidden - 403\n';
const NOT_FOUND = 'lib-a: postinstall: sh: some-tool: command not found\n';

describe('runRushInstall', () => {
  it('a second install of the same create adds to the log instead of starting it over', () => {
    const first = runRushInstall(
      checkout,
      checkout,
      [],
      undefined,
      printing('first try\n'),
      POLICY,
    );
    const second = runRushInstall(checkout, checkout, [], undefined, printing('second try\n', 0), {
      ...POLICY,
      appendLog: true,
    });
    expect(first.outcome.ok).toBe(false);
    expect(second.outcome.ok).toBe(true);
    const text = fs.readFileSync(path.join(checkout, INSTALL_LOG), 'utf8');
    expect(text).toContain('first try\n');
    expect(text).toContain('second try\n');
    expect(text.match(/^# .* rush-worktree-plugin: /gm)).toHaveLength(2);
  });

  it('a later create starts the log over', () => {
    runRushInstall(checkout, checkout, [], undefined, printing('old run\n'), POLICY);
    runRushInstall(checkout, checkout, [], undefined, printing('new run\n'), POLICY);
    const text = fs.readFileSync(path.join(checkout, INSTALL_LOG), 'utf8');
    expect(text).not.toContain('old run');
    expect(text).toContain('new run');
  });

  it('classifies from the end of the log, whatever the runner printed first', () => {
    const noise = 'progress\n'.repeat(1000);
    const run = runRushInstall(
      checkout,
      checkout,
      [],
      undefined,
      printing(
        `${noise}[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n  picocolors@1.1.1 was published at 2026-12-11T00:00:00.000Z, within the minimumReleaseAge cutoff (2026-12-10T00:00:00.000Z)\n`,
      ),
      POLICY,
    );
    expect(run.report.failure?.class).toBe('release-age');
    expect(run.outcome.detail).toContain('picocolors@1.1.1 (published 2026-12-11T00:00:00.000Z)');
  });

  it('names a second install of the same create from its own output, not the first', () => {
    runRushInstall(checkout, checkout, [], undefined, printing(FORBIDDEN), POLICY);
    const second = runRushInstall(checkout, checkout, [], undefined, printing(NOT_FOUND), {
      ...POLICY,
      appendLog: true,
    });
    expect(second.report.failure?.class).toBe('unknown');
    expect(second.report.failure?.evidence).toBe(NOT_FOUND.trim());
  });

  it('runs an install that hit a store fault once more, and reports both runs', () => {
    withClock();
    const { exec, calls } = inTurn({ text: STORE_FAULT }, { text: 'done\n', status: 0 });
    const run = runRushInstall(checkout, checkout, [], undefined, exec, POLICY);
    expect(calls).toHaveLength(2);
    expect(run.outcome.ok).toBe(true);
    expect(run.outcome.detail).toMatch(
      /^rush install ok on a second run, after a store fault in the first \(\[ERR_PNPM_ENOTEMPTY\] .*\) · log: .*install\.log · engine: /,
    );
    expect(run.report.failure).toBeUndefined();
    expect(run.report.retry).toEqual({
      after: expect.objectContaining({ class: 'store' }),
      ok: true,
    });
    const text = fs.readFileSync(run.report.log, 'utf8');
    expect(text).toMatch(
      /^# .* rush-worktree-plugin: store fault; running the install a second time, with 60 s left of install\.timeoutSeconds$/m,
    );
    expect(text.indexOf(STORE_FAULT)).toBeLessThan(text.indexOf('done\n'));
  });

  it('never runs an install again for any other failure', () => {
    const others: Run[] = [
      { text: FORBIDDEN },
      { text: NOT_FOUND },
      { text: '[ERR_PNPM_TRUST_DOWNGRADE] 1 lockfile entries failed verification:\n' },
      { text: '[ERR_PNPM_META_FETCH_FAIL] GET https://registry.example.com/a: fetch failed\n' },
      // A run stopped at its deadline is a timeout, whatever it printed.
      { text: STORE_FAULT, code: 'ETIMEDOUT' },
      // A run the runner could not finish is not classified at all.
      { text: STORE_FAULT, code: 'ENOBUFS' },
    ];
    for (const other of others) {
      const { exec, calls } = inTurn(other, { text: 'done\n', status: 0 });
      const run = runRushInstall(checkout, checkout, [], undefined, exec, POLICY);
      expect(calls).toHaveLength(1);
      expect(run.outcome.ok).toBe(false);
      expect(run.report.retry).toBeUndefined();
    }
  });

  it('names a failed second run from its own output, and never runs a third', () => {
    const cases: Array<[string, string]> = [
      [FORBIDDEN, 'registry-auth'],
      [NOT_FOUND, 'unknown'],
      [STORE_FAULT, 'store'],
    ];
    for (const [again, kind] of cases) {
      const { exec, calls } = inTurn({ text: STORE_FAULT }, { text: again });
      const run = runRushInstall(checkout, checkout, [], undefined, exec, POLICY);
      expect(calls).toHaveLength(2);
      expect(run.outcome.ok).toBe(false);
      expect(run.report.failure?.class).toBe(kind);
      expect(run.report.retry).toEqual({
        after: expect.objectContaining({ class: 'store' }),
        ok: false,
      });
      expect(run.outcome.detail.startsWith(`${kind}: `)).toBe(true);
      expect(run.outcome.detail).toContain(
        ' · that was a second run, after a store fault in the first ([ERR_PNPM_ENOTEMPTY] ',
      );
    }
    // The first run's store fault is in the log, above the second run's
    // output, and is not what names the second failure.
    const { exec } = inTurn({ text: STORE_FAULT }, { text: NOT_FOUND });
    const run = runRushInstall(checkout, checkout, [], undefined, exec, POLICY);
    expect(run.report.failure?.evidence).toBe(NOT_FOUND.trim());
  });

  it('gives the second run only what is left of install.timeoutSeconds', () => {
    withClock();
    const { exec, calls } = inTurn(
      { text: STORE_FAULT, ms: 45_000 },
      { text: 'done\n', status: 0 },
    );
    const run = runRushInstall(checkout, checkout, [], undefined, exec, POLICY);
    expect(calls.map((call) => call.timeoutMs)).toEqual([60_000, 15_000]);
    expect(fs.readFileSync(run.report.log, 'utf8')).toContain(
      'with 15 s left of install.timeoutSeconds',
    );
  });

  it('names a second run stopped at the shared deadline a timeout', () => {
    withClock();
    const { exec } = inTurn(
      { text: STORE_FAULT, ms: 45_000 },
      { text: 'Progress: resolved 1\n', code: 'ETIMEDOUT', ms: 15_000 },
    );
    const run = runRushInstall(checkout, checkout, [], undefined, exec, POLICY);
    expect(run.report.failure?.class).toBe('timeout');
    expect(run.report.retry?.ok).toBe(false);
    expect(run.outcome.detail).toMatch(/^timeout: stopped after 60 s · /);
  });

  it('does not run an install again once install.timeoutSeconds is used up', () => {
    withClock();
    const { exec, calls } = inTurn(
      { text: STORE_FAULT, ms: 60_000 },
      { text: 'done\n', status: 0 },
    );
    const run = runRushInstall(checkout, checkout, [], undefined, exec, POLICY);
    expect(calls).toHaveLength(1);
    expect(run.report.failure?.class).toBe('store');
    expect(run.report.retry).toBeUndefined();
    expect(run.outcome.detail).toContain(
      ' · not run again: install.timeoutSeconds (60 s) was used up · log: ',
    );
  });

  it('does not start a second run with less than a quarter of install.timeoutSeconds left', () => {
    withClock();
    const { exec, calls } = inTurn(
      { text: STORE_FAULT, ms: 50_000 },
      { text: 'done\n', status: 0 },
    );
    const run = runRushInstall(checkout, checkout, [], undefined, exec, POLICY);
    expect(calls).toHaveLength(1);
    expect(run.report.failure?.class).toBe('store');
    expect(run.report.retry).toBeUndefined();
    expect(run.outcome.detail).toContain(
      ' · not run again: 10 s of install.timeoutSeconds (60 s) was left, less than the quarter a second run needs · log: ',
    );
  });

  it('cannot write the log: fails before running anything, and says why', () => {
    // A file where the log's directory must go.
    fs.mkdirSync(path.join(checkout, 'common'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'common', 'temp'), 'not a directory');
    let ran = false;
    const run = runRushInstall(
      checkout,
      checkout,
      [],
      undefined,
      () => {
        ran = true;
        return { status: 0, stdout: '', stderr: '' };
      },
      POLICY,
    );
    expect(ran).toBe(false);
    expect(run.outcome.ok).toBe(false);
    expect(run.outcome.detail).toMatch(/^cannot write the install log .*install\.log: /);
  });
});

describe('linkSharedState', () => {
  const STORE = path.join('common', 'temp', 'pnpm-store');
  const CACHE = path.join('common', 'temp', 'build-cache');
  let source: string;
  let worktree: string;
  beforeEach(() => {
    source = path.join(checkout, 'main');
    worktree = path.join(checkout, 'wt');
    fs.mkdirSync(source);
    fs.mkdirSync(worktree);
  });

  it('links both folders to the main checkout folders when no target is set', () => {
    const run = linkSharedState(source, worktree);
    expect(run.outcome).toEqual({ detail: `linked ${STORE}, ${CACHE}`, ok: true });
    expect(run.folders).toEqual([
      { folder: STORE, target: path.join(source, STORE), configured: false, action: 'linked' },
      { folder: CACHE, target: path.join(source, CACHE), configured: false, action: 'linked' },
    ]);
    for (const folder of [STORE, CACHE]) {
      expect(fs.realpathSync(path.join(worktree, folder))).toBe(path.join(source, folder));
    }
  });

  it('links a folder to an absolute target, creating it, and says where', () => {
    const cache = path.join(checkout, 'per-user', 'build-cache');
    const run = linkSharedState(source, worktree, { buildCache: cache });
    expect(fs.statSync(cache).isDirectory()).toBe(true);
    expect(fs.realpathSync(path.join(worktree, CACHE))).toBe(cache);
    expect(fs.realpathSync(path.join(worktree, STORE))).toBe(path.join(source, STORE));
    expect(run.outcome).toEqual({ detail: `linked ${STORE}, ${CACHE} → ${cache}`, ok: true });
    expect(run.folders[1]).toEqual({
      folder: CACHE,
      target: cache,
      configured: true,
      action: 'linked',
    });
  });

  it('resolves a relative target against the main checkout', () => {
    const run = linkSharedState(source, worktree, { pnpmStore: '../shared/pnpm-store' });
    const store = path.join(checkout, 'shared', 'pnpm-store');
    expect(run.folders[0]!.target).toBe(store);
    expect(fs.realpathSync(path.join(worktree, STORE))).toBe(store);
  });

  it('names the configured target it finds already linked on a re-run', () => {
    const cache = path.join(checkout, 'per-user', 'build-cache');
    linkSharedState(source, worktree, { buildCache: cache });
    const again = linkSharedState(source, worktree, { buildCache: cache });
    expect(again.outcome.detail).toBe(`already linked ${STORE}, ${CACHE} → ${cache}`);
    expect(again.folders.map((f) => f.action)).toEqual(['already-linked', 'already-linked']);
  });

  it('leaves a link to another folder as is, and says where it leads', () => {
    linkSharedState(source, worktree);
    const cache = path.join(checkout, 'per-user', 'build-cache');
    const run = linkSharedState(source, worktree, { buildCache: cache });
    expect(run.outcome.ok).toBe(true); // sharing is an optimization, never a gate
    expect(run.folders[1]).toMatchObject({
      target: cache,
      action: 'linked-elsewhere',
      linkedTo: path.join(source, CACHE),
    });
    expect(run.outcome.detail).toContain(
      `linked elsewhere, left as is: ${CACHE} → ${path.join(source, CACHE)} (not ${cache})`,
    );
    expect(fs.realpathSync(path.join(worktree, CACHE))).toBe(path.join(source, CACHE));
    expect(run.outcome.detail).toContain('; delete the link and run create again to relink it');
  });

  it('gives no advice to delete a link elsewhere that no share setting asked to change', () => {
    // A setup script linked the cache to a per-user folder; nothing is configured.
    const perUser = path.join(checkout, 'per-user', 'build-cache');
    fs.mkdirSync(perUser, { recursive: true });
    fs.mkdirSync(path.join(worktree, 'common', 'temp'), { recursive: true });
    fs.symlinkSync(perUser, path.join(worktree, CACHE), 'dir');

    const run = linkSharedState(source, worktree);

    expect(run.folders[1]).toMatchObject({ action: 'linked-elsewhere', linkedTo: perUser });
    expect(run.outcome.detail).toBe(
      `linked ${STORE} · linked elsewhere, left as is: ${CACHE} → ${perUser} (not ${path.join(source, CACHE)})`,
    );
    expect(fs.realpathSync(path.join(worktree, CACHE))).toBe(perUser);
  });

  it('tells the template to rebuild, not relink, when its link reaches another store', () => {
    linkSharedState(source, worktree);
    const store = path.join(checkout, 'per-user', 'pnpm-store');

    const run = linkSharedState(source, worktree, { pnpmStore: store }, 'template');

    expect(run.folders[0]).toMatchObject({ action: 'linked-elsewhere', target: store });
    expect(run.outcome.detail).toContain(
      `linked elsewhere, left as is: ${STORE} → ${path.join(source, STORE)} (not ${store}); the template was installed against that store: rebuild it (rush worktree-template --remove, then rush worktree-template --refresh)`,
    );
    expect(run.outcome.detail).not.toContain('delete the link');
  });
});
