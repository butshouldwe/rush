import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { FallowRushError } from './errors.js';
import { fallowPackageDir, fallowVersion } from './fallowBin.js';

const require = createRequire(import.meta.url);

/** The installed platform package that carries fallow's native binary. */
export interface PlatformPackage {
  /** npm name, e.g. `@fallow-cli/darwin-arm64`. */
  pkg: string;
  manifestPath: string;
  platformPkgDir: string;
}

/** fallow's own verification verdict (`fallow/scripts/lazy-verify.js`). */
export interface Verification {
  ok: boolean;
  cached?: boolean;
  skipped?: boolean;
  code?: string;
  message?: string;
}

export type Verify = (input: {
  platformPkgDir: string;
  packageName: string;
  manifestPath: string;
  env: NodeJS.ProcessEnv;
}) => Verification;

/**
 * How to start fallow without its Node launcher: the verified native binary,
 * spawned directly. `prefixArgs` come before fallow's own arguments; tests use
 * them to stand in a different program.
 */
export interface NativeEngine {
  command: string;
  prefixArgs: string[];
  /** How the binary was verified: `verified` (full check), `cached` (fallow's
   * sentinel from an earlier full check), or `skipped` (the user set
   * FALLOW_SKIP_BINARY_VERIFY, which fallow itself warns about). */
  verification: 'verified' | 'cached' | 'skipped';
  /** The platform package the binary comes from, e.g. `@fallow-cli/linux-x64-musl`. */
  package?: string;
  /** Installed platform packages tried first that could not run here, with why. */
  passedOver?: readonly PassedOver[];
}

/** An installed platform package that was not used, and why. */
export interface PassedOver {
  pkg: string;
  reason: string;
}

/** What one binary answered to `fallow --version`. */
export interface ProbeResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** The binary could not be started (spawn error). */
  error?: Error;
  /** Killed after {@link PROBE_TIMEOUT_MS}. */
  timedOut?: boolean;
}

export type Probe = (command: string, env: NodeJS.ProcessEnv) => ProbeResult;

/** The host's C library, as fallow's launcher detects it. Off Linux both are undefined. */
export interface HostLibc {
  family: string | null | undefined;
  version: string | null | undefined;
}

/** How long `fallow --version` may take before the binary is read as unable to run. */
export const PROBE_TIMEOUT_MS = 15_000;

interface PlatformPackageScript {
  getPlatformPackageCandidates(
    platform: NodeJS.Platform,
    arch: string,
    libcFamily: string | null | undefined,
  ): string[];
  resolveInstalledPlatformPackage(
    candidates: string[],
    resolve?: (request: string) => string,
  ): { pkg: string; manifestPath: string } | null;
}

interface DetectLibc {
  familySync(): string | null;
  versionSync(): string | null;
}

function fallowRequire(): NodeJS.Require {
  return createRequire(path.join(fallowPackageDir(), 'package.json'));
}

/** detect-libc, from fallow's own dependencies, as fallow's launcher loads it. */
function detectLibc(): DetectLibc | undefined {
  try {
    return fallowRequire()('detect-libc') as DetectLibc;
  } catch {
    return undefined;
  }
}

/** The libc family, resolved as fallow's launcher does: unknown selects the
 * statically linked musl build, which runs on both. */
function libcFamily(): string | null | undefined {
  if (process.platform !== 'linux') return undefined;
  return detectLibc()?.familySync() ?? null;
}

/** The host's libc family and version, for messages. */
export function hostLibc(): HostLibc {
  if (process.platform !== 'linux') return { family: undefined, version: undefined };
  const detect = detectLibc();
  return { family: detect?.familySync() ?? null, version: detect?.versionSync() ?? null };
}

/**
 * Every installed platform package fallow could use here, in the order its
 * launcher tries them (`fallow/scripts/platform-package.js`): on a glibc host
 * the gnu build, then the statically linked musl build. fallow's launcher takes
 * the first one installed; {@link resolveNativeEngine} takes the first one that
 * verifies and runs.
 */
export function locatePlatformPackages(): PlatformPackage[] {
  const resolveFrom = fallowRequire();
  const script = require('fallow/scripts/platform-package.js') as PlatformPackageScript;
  const libc = libcFamily();
  const candidates = script.getPlatformPackageCandidates(process.platform, process.arch, libc);
  if (candidates.length === 0) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `fallow has no native binary for ${process.platform}-${process.arch}`,
    );
  }
  const installed = candidates.flatMap((pkg) => {
    const resolved = script.resolveInstalledPlatformPackage([pkg], (request) =>
      resolveFrom.resolve(request),
    );
    return resolved === null
      ? []
      : [{ ...resolved, platformPkgDir: path.dirname(resolved.manifestPath) }];
  });
  if (installed.length === 0) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `fallow's platform package is not installed (looked for ${candidates.join(', ')}` +
        `${libc ? `; this host uses ${libc}` : ''}). Reinstall the plugin's dependencies on this OS.`,
    );
  }
  return installed;
}

/** The first platform package fallow's launcher would use. */
export function locatePlatformPackage(): PlatformPackage {
  return locatePlatformPackages()[0]!;
}

/** fallow's own verifier (`fallow/scripts/lazy-verify.js`). */
export const verifyWithFallow: Verify = (input) =>
  (require('fallow/scripts/lazy-verify.js') as { ensureVerified: Verify }).ensureVerified(input);

/** Ask a binary for its version, as a check that it loads on this host. */
export const probeVersion: Probe = (command, env) => {
  const result = spawnSync(command, ['--version'], {
    encoding: 'utf8',
    env,
    timeout: PROBE_TIMEOUT_MS,
    windowsHide: true,
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(error === undefined ? {} : error.code === 'ETIMEDOUT' ? { timedOut: true } : { error }),
  };
};

/** Compare dotted versions as numbers, so `2.4` sorts below `2.30`. */
function compareVersions(a: string, b: string): number {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const delta = (x[i] ?? 0) - (y[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/** The highest `GLIBC_x.y` the dynamic loader says it could not find, if any. */
export function missingGlibc(stderr: string): string | undefined {
  return [...stderr.matchAll(/GLIBC_(\d+(?:\.\d+)+)'? not found/g)]
    .map((match) => match[1]!)
    .toSorted(compareVersions)
    .at(-1);
}

/** Why a verified binary cannot serve as the engine, or undefined when it can. */
function cannotRun(answer: ProbeResult, host: HostLibc): string | undefined {
  if (answer.timedOut) {
    return `did not answer \`fallow --version\` within ${PROBE_TIMEOUT_MS / 1000} s`;
  }
  if (answer.error) return `could not be started: ${answer.error.message}`;
  if (answer.status === 0) {
    const pinned = `fallow ${fallowVersion()}`;
    const said = answer.stdout.trim();
    return said === pinned ? undefined : `answers "${said}", not the pinned ${pinned}`;
  }
  const glibc = missingGlibc(answer.stderr);
  if (glibc !== undefined) {
    const here =
      host.family === 'glibc' && host.version ? `, and this host has glibc ${host.version}` : '';
    return `needs glibc ${glibc} or later${here} (the loader reports GLIBC_${glibc} not found)`;
  }
  const firstLine = answer.stderr.trim().split('\n')[0]?.trim();
  return (
    `\`fallow --version\` exited ${answer.status ?? 'on a signal'}` +
    `${firstLine ? `: ${firstLine}` : ''}`
  );
}

function binaryOf(platform: PlatformPackage): string {
  return path.join(platform.platformPkgDir, process.platform === 'win32' ? 'fallow.exe' : 'fallow');
}

/**
 * Resolve fallow's native binary and verify it once, before any pass runs.
 * fallow's launcher checks the binary on every call (a SHA-256 against its
 * verification sentinel, within roughly 165 ms of launcher overhead per
 * call); a pooled scan checks once here instead, with fallow's own
 * `ensureVerified` (Ed25519, ML-DSA-65 and SHA-256 on a cache miss), and
 * fails closed when it does not pass.
 *
 * A verified binary must then answer `fallow --version` with the pinned
 * version. fallow's launcher takes the first installed platform package, so on
 * a glibc older than the gnu build needs it stops there even when the musl
 * build, which runs on any glibc, is installed beside it. This takes the first
 * that runs, and records the ones it passed over. A binary that fails
 * verification is never passed over to try the next: the scan stops.
 */
export function resolveNativeEngine(
  locate: () => PlatformPackage | readonly PlatformPackage[] = locatePlatformPackages,
  verify: Verify = verifyWithFallow,
  env: NodeJS.ProcessEnv = process.env,
  probe: Probe = probeVersion,
  host: () => HostLibc = hostLibc,
): NativeEngine {
  const located = locate();
  const platforms: readonly PlatformPackage[] = Array.isArray(located) ? located : [located];
  const passedOver: PassedOver[] = [];
  for (const platform of platforms) {
    const command = binaryOf(platform);
    if (!fs.existsSync(command)) {
      passedOver.push({ pkg: platform.pkg, reason: `has no binary at ${command}` });
      continue;
    }
    const verdict = verify({
      platformPkgDir: platform.platformPkgDir,
      packageName: platform.pkg,
      manifestPath: platform.manifestPath,
      env,
    });
    if (!verdict.ok) {
      throw new FallowRushError(
        'FALLOW_RUSH_ENGINE_ERROR',
        `fallow's binary in ${platform.platformPkgDir} failed verification` +
          `${verdict.code ? ` [${verdict.code}]` : ''}${verdict.message ? `: ${verdict.message}` : ''}. ` +
          'No pass was run. Reinstall the plugin, and do not run a binary that fails this check.',
      );
    }
    const reason = cannotRun(probe(command, env), host());
    if (reason === undefined) {
      return {
        command,
        prefixArgs: [],
        verification: verdict.skipped ? 'skipped' : verdict.cached ? 'cached' : 'verified',
        package: platform.pkg,
        ...(passedOver.length > 0 ? { passedOver } : {}),
      };
    }
    passedOver.push({ pkg: platform.pkg, reason });
  }
  throw new FallowRushError('FALLOW_RUSH_ENGINE_ERROR', noEngineMessage(passedOver));
}

/** The error when no installed platform package can serve, with the remedy for old glibc. */
function noEngineMessage(passedOver: readonly PassedOver[]): string {
  const tried = passedOver.map(({ pkg, reason }) => `${pkg} ${reason}`).join('; ');
  const triedMusl = passedOver.some(({ pkg }) => pkg.endsWith('-musl'));
  const gnu = passedOver.find(({ pkg }) => pkg.endsWith('-gnu'));
  const remedy =
    gnu !== undefined && !triedMusl
      ? ` The musl build is statically linked and runs on any glibc: install ` +
        `${gnu.pkg.replace(/-gnu$/, '-musl')}@${fallowVersion()} beside fallow ` +
        '(see "Old glibc" in the plugin README).'
      : " Reinstall the plugin's dependencies on this host.";
  return `fallow's native binary cannot run on this host, so no pass was run: ${tried}.${remedy}`;
}

/**
 * Parse a concurrency value the way Rush parses `--parallelism` and
 * `RUSH_PARALLELISM` (rush-lib `parseParallelism`): a positive integer, a
 * percentage of the cores such as `50%` (rounded down, at least 1), or `max`.
 * Unset, it is the core count, less one on Windows, as Rush's own default.
 */
export function parseConcurrency(
  raw: string | undefined,
  cores: number = os.availableParallelism(),
  platform: NodeJS.Platform = process.platform,
): number {
  if (raw === undefined || raw.trim() === '') {
    return platform === 'win32' ? Math.max(cores - 1, 1) : cores;
  }
  const value = raw.trim();
  if (value === 'max') return cores;
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(value);
  if (percent) {
    const share = Number(percent[1]);
    if (share > 0 && share <= 100) return Math.max(1, Math.floor((share / 100) * cores));
  } else if (/^\d+$/.test(value) && Number(value) >= 1) {
    return Number(value);
  }
  throw new RangeError(
    `invalid concurrency "${raw}": expected a positive integer, a percentage such as "50%", or "max"`,
  );
}
