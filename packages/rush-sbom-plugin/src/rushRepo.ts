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
      subspaceName: z.string().optional(),
    }),
  ),
});

/**
 * Walk up from `startDir` to find rush.json. Under `rush sbom` the caller
 * passes the Rush root itself; the standalone bin walks up from the folder it
 * was invoked from.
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
 * §10 runtime check: sbom-rush reads a pnpm workspace lockfile, so it needs a
 * Rush repo that installs with pnpm. Returns an explanation when the repo
 * uses another package manager, or null when it uses pnpm.
 *
 * The pnpm version is deliberately not checked: the lockfile is checked by
 * its format instead (lockfile.ts), and no pnpm process runs.
 */
export function packageManagerRefusal(repo: RushRepo): string | null {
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
