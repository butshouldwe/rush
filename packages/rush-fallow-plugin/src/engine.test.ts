import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  locatePlatformPackage,
  locatePlatformPackages,
  missingGlibc,
  probeVersion,
  PROBE_TIMEOUT_MS,
  resolveNativeEngine,
  verifyWithFallow,
  type HostLibc,
  type PlatformPackage,
  type Probe,
  type ProbeResult,
  type Verify,
} from './engine.js';
import { FallowRushError } from './errors.js';
import { fallowVersion } from './fallowBin.js';
import { realTmpDir } from './testing/realTmpDir.js';

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const dir = realTmpDir(prefix);
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const BINARY = process.platform === 'win32' ? 'fallow.exe' : 'fallow';
const GNU = '@fallow-cli/linux-x64-gnu';
const MUSL = '@fallow-cli/linux-x64-musl';
const OLD_GLIBC: HostLibc = { family: 'glibc', version: '2.28' };

/** What the dynamic loader prints when a binary needs a newer glibc than the host has. */
function loaderRefusal(binary: string): string {
  return (
    `${binary}: /lib64/libm.so.6: version \`GLIBC_2.29' not found (required by ${binary})\n` +
    `${binary}: /lib64/libc.so.6: version \`GLIBC_2.30' not found (required by ${binary})\n`
  );
}

/** A platform package folder holding a file named like fallow's binary. */
function platformPackage(pkg: string, binary = '#!/bin/sh\nexit 0\n'): PlatformPackage {
  const dir = tmp('fallow-engine-pkg-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkg }));
  fs.writeFileSync(path.join(dir, BINARY), binary, { mode: 0o755 });
  return { pkg, manifestPath: path.join(dir, 'package.json'), platformPkgDir: dir };
}

const verified: Verify = () => ({ ok: true });
const answers =
  (byDir: Record<string, ProbeResult>): Probe =>
  (command) =>
    byDir[path.dirname(command)] ?? {
      status: 0,
      stdout: `fallow ${fallowVersion()}\n`,
      stderr: '',
    };

function engineError(run: () => unknown): FallowRushError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(FallowRushError);
  expect((caught as FallowRushError).code).toBe('FALLOW_RUSH_ENGINE_ERROR');
  return caught as FallowRushError;
}

describe('missingGlibc', () => {
  it('names the highest version the loader could not find, compared as numbers', () => {
    expect(missingGlibc(loaderRefusal('./fallow'))).toBe('2.30');
    expect(missingGlibc("version `GLIBC_2.4' not found\nversion `GLIBC_2.30' not found\n")).toBe(
      '2.30',
    );
    expect(missingGlibc("version `GLIBC_2.17.1' not found")).toBe('2.17.1');
  });

  it('finds nothing in output that is not a loader refusal', () => {
    expect(missingGlibc('')).toBeUndefined();
    expect(missingGlibc('Error: GLIBC_2.30 is fine')).toBeUndefined();
  });
});

describe('resolveNativeEngine: the first installed binary that verifies and runs', () => {
  it('passes over a gnu build the host glibc cannot load and uses the musl build', () => {
    const gnu = platformPackage(GNU);
    const musl = platformPackage(MUSL);
    const verify = vi.fn(verified);
    const probe = vi.fn(
      answers({ [gnu.platformPkgDir]: { status: 1, stdout: '', stderr: loaderRefusal(BINARY) } }),
    );
    const engine = resolveNativeEngine(
      () => [gnu, musl],
      verify,
      {},
      probe,
      () => OLD_GLIBC,
    );

    expect(engine.command).toBe(path.join(musl.platformPkgDir, BINARY));
    expect(engine.package).toBe(MUSL);
    expect(engine.passedOver).toEqual([
      {
        pkg: GNU,
        reason:
          'needs glibc 2.30 or later, and this host has glibc 2.28 (the loader reports GLIBC_2.30 not found)',
      },
    ]);
    // Each binary is verified before it is run, gnu first.
    expect(verify.mock.calls.map(([input]) => input.packageName)).toEqual([GNU, MUSL]);
    expect(probe.mock.calls.map(([command]) => command)).toEqual([
      path.join(gnu.platformPkgDir, BINARY),
      path.join(musl.platformPkgDir, BINARY),
    ]);
  });

  it('uses the first package, and records nothing passed over, when it runs', () => {
    const gnu = platformPackage(GNU);
    const musl = platformPackage(MUSL);
    const probe = vi.fn(answers({}));
    const engine = resolveNativeEngine(
      () => [gnu, musl],
      verified,
      {},
      probe,
      () => OLD_GLIBC,
    );
    expect(engine.package).toBe(GNU);
    expect(engine).not.toHaveProperty('passedOver');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('never passes over a binary that fails verification: the scan stops there', () => {
    const gnu = platformPackage(GNU);
    const musl = platformPackage(MUSL);
    const verify = vi.fn<Verify>(({ packageName }) =>
      packageName === GNU ? { ok: false, code: 'digest-mismatch' } : { ok: true },
    );
    const probe = vi.fn(answers({}));
    const error = engineError(() =>
      resolveNativeEngine(
        () => [gnu, musl],
        verify,
        {},
        probe,
        () => OLD_GLIBC,
      ),
    );
    expect(error.message).toMatch(/failed verification \[digest-mismatch\]\. No pass was run/);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(probe).not.toHaveBeenCalled();
  });

  it('with only the gnu build installed, names the glibc it needs and the musl build to install', () => {
    const gnu = platformPackage(GNU);
    const probe = answers({
      [gnu.platformPkgDir]: { status: 1, stdout: '', stderr: loaderRefusal(BINARY) },
    });
    const error = engineError(() =>
      resolveNativeEngine(
        () => [gnu],
        verified,
        {},
        probe,
        () => OLD_GLIBC,
      ),
    );
    expect(error.message).toBe(
      "fallow's native binary cannot run on this host, so no pass was run: " +
        `${GNU} needs glibc 2.30 or later, and this host has glibc 2.28 ` +
        '(the loader reports GLIBC_2.30 not found). ' +
        `The musl build is statically linked and runs on any glibc: install ${MUSL}@${fallowVersion()} ` +
        'beside fallow (see "Old glibc" in the plugin README).',
    );
  });

  it('when every installed package fails, lists each and does not suggest one already tried', () => {
    const gnu = platformPackage(GNU);
    const musl = platformPackage(MUSL);
    const probe = answers({
      [gnu.platformPkgDir]: { status: 1, stdout: '', stderr: loaderRefusal(BINARY) },
      [musl.platformPkgDir]: { status: 126, stdout: '', stderr: 'cannot execute binary file\n' },
    });
    const error = engineError(() =>
      resolveNativeEngine(
        () => [gnu, musl],
        verified,
        {},
        probe,
        () => OLD_GLIBC,
      ),
    );
    expect(error.message).toContain(`${GNU} needs glibc 2.30 or later`);
    expect(error.message).toContain(
      `${MUSL} \`fallow --version\` exited 126: cannot execute binary file`,
    );
    expect(error.message).toMatch(/Reinstall the plugin's dependencies on this host\.$/);
    expect(error.message).not.toContain('install @fallow-cli');
  });

  it.each([
    [
      'a different fallow version',
      { status: 0, stdout: 'fallow 3.54.0\n', stderr: '' },
      `answers "fallow 3.54.0", not the pinned fallow ${fallowVersion()}`,
    ],
    [
      'no answer in time',
      { status: null, stdout: '', stderr: '', timedOut: true },
      `did not answer \`fallow --version\` within ${PROBE_TIMEOUT_MS / 1000} s`,
    ],
    [
      'a spawn error',
      { status: null, stdout: '', stderr: '', error: new Error('spawn EACCES') },
      'could not be started: spawn EACCES',
    ],
    ['a signal', { status: null, stdout: '', stderr: '' }, '`fallow --version` exited on a signal'],
  ] satisfies Array<[string, ProbeResult, string]>)(
    'passes over a binary that gives %s',
    (_label, answer, reason) => {
      const gnu = platformPackage(GNU);
      const musl = platformPackage(MUSL);
      const engine = resolveNativeEngine(
        () => [gnu, musl],
        verified,
        {},
        answers({ [gnu.platformPkgDir]: answer }),
        () => OLD_GLIBC,
      );
      expect(engine.package).toBe(MUSL);
      expect(engine.passedOver).toEqual([{ pkg: GNU, reason }]);
    },
  );

  it('passes over a package with no binary in it', () => {
    const gnu = platformPackage(GNU);
    fs.rmSync(path.join(gnu.platformPkgDir, BINARY));
    const musl = platformPackage(MUSL);
    const engine = resolveNativeEngine(
      () => [gnu, musl],
      verified,
      {},
      answers({}),
      () => OLD_GLIBC,
    );
    expect(engine.package).toBe(MUSL);
    expect(engine.passedOver).toEqual([
      { pkg: GNU, reason: `has no binary at ${path.join(gnu.platformPkgDir, BINARY)}` },
    ]);
  });

  it('leaves the host out of the reason when its glibc version is unknown', () => {
    const gnu = platformPackage(GNU);
    const error = engineError(() =>
      resolveNativeEngine(
        () => [gnu],
        verified,
        {},
        answers({ [gnu.platformPkgDir]: { status: 1, stdout: '', stderr: loaderRefusal(BINARY) } }),
        () => ({ family: 'glibc', version: null }),
      ),
    );
    expect(error.message).toContain(
      `${GNU} needs glibc 2.30 or later (the loader reports GLIBC_2.30 not found)`,
    );
  });

  it('still accepts a locator that returns one package', () => {
    const musl = platformPackage(MUSL);
    expect(resolveNativeEngine(() => musl, verified, {}, answers({})).package).toBe(MUSL);
  });
});

describe.skipIf(process.platform === 'win32')('resolveNativeEngine (real processes)', () => {
  it('the installed binary answers --version with the pinned version', () => {
    const real = locatePlatformPackage();
    const answer = probeVersion(path.join(real.platformPkgDir, BINARY), process.env);
    expect(answer).toEqual({ status: 0, stdout: `fallow ${fallowVersion()}\n`, stderr: '' });
    expect(locatePlatformPackages()[0]).toEqual(real);
  });

  it('a binary the loader refuses is passed over for the installed one, which is verified by fallow', () => {
    // Stands in for the gnu build on an old glibc: the loader's refusal, exit 1.
    const gnu = platformPackage(
      GNU,
      `#!/bin/sh\nprintf '%s' "${loaderRefusal('$0').replaceAll('`', '\\`')}" >&2\nexit 1\n`,
    );
    const real = locatePlatformPackage();
    const verify: Verify = (input) =>
      input.packageName === GNU ? { ok: true } : verifyWithFallow(input);
    const engine = resolveNativeEngine(
      () => [gnu, real],
      verify,
      process.env,
      probeVersion,
      () => OLD_GLIBC,
    );
    expect(engine.command).toBe(path.join(real.platformPkgDir, BINARY));
    expect(engine.package).toBe(real.pkg);
    expect(['verified', 'cached']).toContain(engine.verification);
    expect(engine.passedOver).toEqual([
      {
        pkg: GNU,
        reason:
          'needs glibc 2.30 or later, and this host has glibc 2.28 (the loader reports GLIBC_2.30 not found)',
      },
    ]);
  });

  it('positive control: the stand-in alone fails closed with the loader’s versions', () => {
    const gnu = platformPackage(
      GNU,
      `#!/bin/sh\nprintf '%s' "${loaderRefusal('$0').replaceAll('`', '\\`')}" >&2\nexit 1\n`,
    );
    const error = engineError(() =>
      resolveNativeEngine(
        () => [gnu],
        verified,
        process.env,
        probeVersion,
        () => OLD_GLIBC,
      ),
    );
    expect(error.message).toContain(`install ${MUSL}@${fallowVersion()}`);
  });
});
