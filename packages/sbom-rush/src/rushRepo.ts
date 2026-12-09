import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parseJsonc } from './jsonc.js';
import type { RushRepo } from './types.js';

const rushJsonSchema = z.object({
  pnpmVersion: z.string().optional(),
  npmVersion: z.string().optional(),
  yarnVersion: z.string().optional(),
  projects: z.array(
    z.object({
      packageName: z.string(),
      projectFolder: z.string(),
    }),
  ),
});

/**
 * Walk up from `startDir` to find rush.json. Rush sets RUSH_INVOKED_FOLDER
 * for global commands; standalone runs walk up from process.cwd().
 */
export function findRushRepo(startDir: string): RushRepo {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, 'rush.json');
    if (fs.existsSync(candidate)) {
      try {
        const raw = parseJsonc(fs.readFileSync(candidate, 'utf8'));
        const parsed = rushJsonSchema.parse(raw);
        return { rushJsonFolder: dir, ...parsed };
      } catch (err) {
        throw new Error(
          `Could not read "${candidate}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(
        `Could not find rush.json in "${startDir}" or any parent folder. Run inside a Rush repository or pass --target-folder.`,
      );
    }
    dir = parent;
  }
}

/**
 * The pnpm binary Rush installed for this repo. Guaranteed present after
 * `rush install`/`rush update`, and guaranteed to match rush.json's pnpmVersion.
 */
export function rushPnpmBin(repo: RushRepo): string {
  return path.join(
    repo.rushJsonFolder,
    'common',
    'temp',
    'pnpm-local',
    'node_modules',
    '.bin',
    'pnpm',
  );
}

/**
 * The generated pnpm workspace root Rush installs into. This is where
 * lockfile-mode `pnpm sbom` must run.
 */
export function rushWorkspaceRoot(repo: RushRepo): string {
  return path.join(repo.rushJsonFolder, 'common', 'temp');
}

/**
 * §10 runtime check: the pnpm-based ladder rungs read a pnpm workspace
 * lockfile, so they need a Rush repo that installs with pnpm. Returns an
 * explanation when the ladder does not apply, or null when it does.
 *
 * rush.json's `pnpmVersion` is deliberately not gated here: the generator
 * pnpm is gated by the version it reports (generate.ts `resolvePnpm`), and the
 * lockfile by its format ({@link workspaceLockfileRefusal}).
 */
export function pnpmLadderRefusal(repo: RushRepo): string | null {
  if (repo.pnpmVersion) return null;
  const manager = repo.npmVersion
    ? 'npm'
    : repo.yarnVersion
      ? 'yarn'
      : 'an unknown package manager';
  return (
    `This Rush repo uses ${manager}, but sbom-rush reads pnpm workspace lockfiles ` +
    `("pnpmVersion" in rush.json). npm and yarn Rush repos are not supported.`
  );
}

/**
 * The workspace lockfile must be lockfile v9, the format pnpm 9 and later
 * write (pnpm 10.30.3, 11.11.0 and 12.6.0 were checked). pnpm 11 and later can
 * prepend a second YAML document; both documents declare the same
 * `lockfileVersion`, so every declaration must be v9. Returns an explanation,
 * or null when the lockfile is readable.
 */
export function workspaceLockfileRefusal(repo: RushRepo): string | null {
  const lockfile = path.join(rushWorkspaceRoot(repo), 'pnpm-lock.yaml');
  let text: string;
  try {
    text = fs.readFileSync(lockfile, 'utf8');
  } catch {
    return `the workspace lockfile ${lockfile} is missing - run \`rush install\` (or \`rush update\`) first`;
  }
  const versions = [...text.matchAll(/^lockfileVersion:\s*['"]?([^'"\s]+)['"]?\s*$/gm)].map(
    (match) => match[1]!,
  );
  if (versions.length === 0) return `${lockfile} declares no lockfileVersion`;
  const other = versions.find((version) => !/^9(\.\d+)?$/.test(version));
  if (other !== undefined) {
    return (
      `${lockfile} has lockfileVersion ${other}, but sbom-rush reads lockfile v9 only ` +
      `(written by pnpm 9 and later) - set rush.json "pnpmVersion" to pnpm 9 or later and run \`rush update\``
    );
  }
  return null;
}
