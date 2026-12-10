import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { FallowRushError } from './errors.js';
import { fallowPackageDir } from './fallowBin.js';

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
}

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

/** The libc family, resolved as fallow's launcher does: unknown selects the
 * statically linked musl build, which runs on both. */
function libcFamily(fallowRequire: NodeJS.Require): string | null | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    return (fallowRequire('detect-libc') as { familySync(): string | null }).familySync();
  } catch {
    return null;
  }
}

/** Find the platform package the same way fallow's launcher does, using its
 * own resolver from `fallow/scripts/platform-package.js`. */
export function locatePlatformPackage(): PlatformPackage {
  const fallowRequire = createRequire(path.join(fallowPackageDir(), 'package.json'));
  const script = require('fallow/scripts/platform-package.js') as PlatformPackageScript;
  const libc = libcFamily(fallowRequire);
  const candidates = script.getPlatformPackageCandidates(process.platform, process.arch, libc);
  if (candidates.length === 0) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `fallow has no native binary for ${process.platform}-${process.arch}`,
    );
  }
  const resolved = script.resolveInstalledPlatformPackage(candidates, (request) =>
    fallowRequire.resolve(request),
  );
  if (resolved === null) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `fallow's platform package is not installed (looked for ${candidates.join(', ')}` +
        `${libc ? `; this host uses ${libc}` : ''}). Reinstall the plugin's dependencies on this OS.`,
    );
  }
  return { ...resolved, platformPkgDir: path.dirname(resolved.manifestPath) };
}

const fallowVerify: Verify = (input) =>
  (require('fallow/scripts/lazy-verify.js') as { ensureVerified: Verify }).ensureVerified(input);

/**
 * Resolve fallow's native binary and verify it once, before any pass runs.
 * fallow's launcher checks the binary on every call (a SHA-256 against its
 * verification sentinel, within roughly 165 ms of launcher overhead per
 * call); a pooled scan checks once here instead, with fallow's own
 * `ensureVerified` (Ed25519, ML-DSA-65 and SHA-256 on a cache miss), and
 * fails closed when it does not pass.
 */
export function resolveNativeEngine(
  locate: () => PlatformPackage = locatePlatformPackage,
  verify: Verify = fallowVerify,
  env: NodeJS.ProcessEnv = process.env,
): NativeEngine {
  const platform = locate();
  const command = path.join(
    platform.platformPkgDir,
    process.platform === 'win32' ? 'fallow.exe' : 'fallow',
  );
  if (!fs.existsSync(command)) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `fallow's native binary is missing at ${command}`,
    );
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
  return {
    command,
    prefixArgs: [],
    verification: verdict.skipped ? 'skipped' : verdict.cached ? 'cached' : 'verified',
  };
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
