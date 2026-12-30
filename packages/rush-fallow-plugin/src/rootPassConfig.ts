import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FallowRushError } from './errors.js';

/**
 * Test files are never imported: a test runner finds them by name. fallow
 * makes them entry points through its test-runner plugins (Jest, Vitest, …),
 * which it turns on for each workspace from that workspace's own
 * package.json. A Rush project that runs its tests through a build tool or a
 * rig (Heft with a rig package, for example) declares no test runner of its
 * own, so no such plugin turns on. Its test files, and every helper only they
 * import, would then be reported as unused, and exports only tests use as
 * unused exports.
 *
 * The root pass therefore adds one framework plugin, in a config that extends
 * the repository's own: the files fallow itself classes as tests by name (its
 * production-mode list: `*.test.*`, `*.spec.*`, `*.e2e.*`, `*.e2e-spec.*`,
 * `*.bench.*`, and `__tests__/`) are entry points with the `test` role, so
 * production mode still leaves them out. Folders such as `test/` hold
 * fixtures and data as well as tests, so they are not entry points.
 */
export const TEST_FILES_PLUGIN_NAME = 'rush-fallow-test-files';

const SOURCE_EXTENSIONS = '{js,jsx,ts,tsx,mjs,cjs,mts,cts}';

export const TEST_FILE_PATTERNS: readonly string[] = [
  `**/*.{test,spec,e2e,e2e-spec,bench}.${SOURCE_EXTENSIONS}`,
  `**/__tests__/**/*.${SOURCE_EXTENSIONS}`,
];

/**
 * When the plugin turns on: whenever fallow discovers any file. Turning on adds nothing by itself, since in a
 * repository with no test file the entry patterns match nothing, so the check need not look for tests.
 *
 * It used to be the entry patterns themselves, as `fileExists` conditions. fallow 3.57.0 spent most of a large
 * monorepo's root pass evaluating those brace-set globs, about seven-eighths of its wall time and nine-tenths of its
 * CPU time, against under a second with this one plain glob, for the same entry points and findings.
 */
export const TEST_FILES_DETECTION = { type: 'fileExists', pattern: '**/*' } as const;

/** The framework plugin the root pass adds (fallow's `framework` config key). */
export function testFilesPlugin(): Record<string, unknown> {
  return {
    name: TEST_FILES_PLUGIN_NAME,
    detection: { ...TEST_FILES_DETECTION },
    entryPoints: [...TEST_FILE_PATTERNS],
    entryPointRole: 'test',
  };
}

/**
 * The config document the root pass loads. fallow's `extends` replaces an
 * array rather than merging it, so the document repeats the repository's own
 * resolved `framework` list before the added plugin, and the repository's
 * plugins keep working.
 *
 * @param extendsPath The repository config, relative to the document's own
 *   folder and written with forward slashes (fallow refuses an absolute
 *   `extends`), or undefined when the repository has no fallow config.
 * @param repoFramework The repository's resolved `framework` list.
 */
export function rootPassConfigDocument(
  extendsPath: string | undefined,
  repoFramework: readonly unknown[],
): Record<string, unknown> {
  return {
    ...(extendsPath === undefined ? {} : { extends: extendsPath }),
    framework: [...repoFramework, testFilesPlugin()],
  };
}

/** The name of the folder that holds the root-pass config starts with this. */
export const CONFIG_DIR_PREFIX = 'fallow-rush-config-';
const CONFIG_FILE_NAME = 'fallow-rush.json';

/**
 * Write the root-pass config under the Rush repository's `common/temp` (Rush's
 * own scratch area, which a Rush repository ignores) and return its path, for
 * `--config`.
 *
 * - The folder is on the same volume as the repository config fallow found at
 *   or above the Rush root, so a relative `extends` path always exists.
 * - The path is the same on every run that writes the same bytes. fallow keys
 *   the base snapshot it saves for `audit --base` on the config's path as well
 *   as on its content, so a new path on each run would make every run analyse
 *   the base again. The folder is named after a hash of the bytes, and it is
 *   kept after the run.
 * - A file that already holds those bytes is used as it is. Otherwise the bytes
 *   go to a new file in the folder, which is then renamed into place: a run
 *   that reads the config meanwhile gets a whole file, and nothing is written
 *   through a link.
 *
 * @param repoConfig Absolute path of the config fallow discovers at the Rush
 *   root, or undefined when there is none.
 */
export function writeRootPassConfig(
  rushRoot: string,
  repoConfig: string | undefined,
  repoFramework: readonly unknown[],
): string {
  const tempRoot = path.join(rushRoot, 'common', 'temp');
  fs.mkdirSync(tempRoot, { recursive: true });
  const realTempRoot = fs.realpathSync(tempRoot);
  let extendsPath: string | undefined;
  if (repoConfig !== undefined) {
    // fallow resolves `extends` from the real path of the file that holds it.
    // The folder sits directly in common/temp, so its name does not change
    // the relative path, which is computed before the name is known.
    const relative = path.relative(
      path.join(realTempRoot, CONFIG_DIR_PREFIX),
      fs.realpathSync(repoConfig),
    );
    if (path.isAbsolute(relative)) {
      throw new FallowRushError(
        'FALLOW_RUSH_ENGINE_ERROR',
        `the fallow config "${repoConfig}" is on a different volume from "${tempRoot}", so the root ` +
          'pass cannot extend it (fallow accepts only a relative extends path)',
      );
    }
    extendsPath = relative.split(path.sep).join('/');
  }
  const content = `${JSON.stringify(rootPassConfigDocument(extendsPath, repoFramework), null, 2)}\n`;
  const name = `${CONFIG_DIR_PREFIX}${createHash('sha256').update(content).digest('hex').slice(0, 12)}`;
  const dir = path.join(tempRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.realpathSync(dir) !== path.join(realTempRoot, name)) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `"${dir}" is a link, not a folder, so the root pass will not write its config there`,
    );
  }
  const file = path.join(dir, CONFIG_FILE_NAME);
  if (holdsExactly(file, content)) return file;
  const staging = path.join(
    dir,
    `.${CONFIG_FILE_NAME}.${process.pid}-${randomBytes(4).toString('hex')}`,
  );
  fs.writeFileSync(staging, content, { flag: 'wx' });
  try {
    fs.renameSync(staging, file);
  } catch (error) {
    fs.rmSync(staging, { force: true });
    // Another run may have put the same bytes in place first.
    if (!holdsExactly(file, content)) throw error;
  }
  return file;
}

/** Whether `file` is a regular file, not a link, holding exactly `content`. */
function holdsExactly(file: string, content: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  return (
    stat.isFile() &&
    stat.size === Buffer.byteLength(content) &&
    fs.readFileSync(file, 'utf8') === content
  );
}

/** `fallow config show --path`: the config file fallow loads from `cwd`. */
export const CONFIG_PATH_ARGS: readonly string[] = ['config', 'show', '--path'];
/** `fallow config show`: the resolved config, as JSON with the runner's JSON args. */
export const RESOLVED_CONFIG_ARGS: readonly string[] = ['config', 'show'];

/** What a `fallow config show --path` run returned. */
export interface ConfigPathResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
  timedOutAfterMs?: number;
  stalledAfterMs?: number;
}

/**
 * Read `fallow config show --path`: exit 0 prints the path, exit 3 means there
 * is no config file, exit 2 means fallow refused an invalid repository config.
 * Anything other than 0 or 3 fails the scan, because the root pass would
 * otherwise run without the repository's config.
 */
export function repoConfigPath(result: ConfigPathResult, cwd: string): string | undefined {
  const what = `fallow ${CONFIG_PATH_ARGS.join(' ')}`;
  if (result.timedOutAfterMs !== undefined) {
    throw new FallowRushError(
      'FALLOW_RUSH_TIMEOUT',
      `${what} did not finish within ${result.timedOutAfterMs / 1000} s in ${cwd} and was killed`,
    );
  }
  if (result.stalledAfterMs !== undefined) {
    throw new FallowRushError(
      'FALLOW_RUSH_TIMEOUT',
      `${what} stopped making progress in ${cwd} twice (no CPU in its process tree for ` +
        `${result.stalledAfterMs / 1000} s) and was killed`,
    );
  }
  if (result.error) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} could not run in ${cwd}: ${result.error.message}`,
      { cause: result.error },
    );
  }
  if (result.status === 3) return undefined;
  if (result.status === 2) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 400);
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} failed in ${cwd} (exit 2)${detail ? `: ${detail}` : ''}`,
    );
  }
  const printed = result.stdout.trim();
  if (result.status !== 0 || printed === '' || printed.includes('\n')) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} exited ${String(result.status)} in ${cwd} without naming one config file: ` +
        `${(result.stderr || result.stdout).trim().slice(0, 400)}`,
    );
  }
  return path.resolve(cwd, printed);
}

/** The `framework` list of fallow's resolved config (`fallow config show`). */
export function resolvedFramework(document: Record<string, unknown>, cwd: string): unknown[] {
  const framework = document.framework ?? [];
  if (!Array.isArray(framework)) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `fallow config show returned a "framework" that is not a list in ${cwd}`,
    );
  }
  return framework;
}
