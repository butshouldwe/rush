import fs from 'node:fs';
import path from 'node:path';

/**
 * Which Rush runs `rush install` in a new worktree.
 *
 * `common/temp/install-run` is gitignored, so a new worktree has no Rush
 * engine of its own, and `install-run-rush.js` would first npm-install
 * `@microsoft/rush` into it (seconds, network-bound) on every create. An
 * engine that is already installed for the same Rush version and the same
 * Node is reused instead, in place: it is only read, never copied, linked or
 * written. In order:
 *
 *  1. `worktree`: the worktree's own install-run engine, when it is already
 *     installed (a converge) or `RUSH_TEMP_FOLDER` makes it shared. Runs
 *     `install-run-rush.js`, as before.
 *  2. `invoking-rush`: the Rush launcher that is running this command, when
 *     the worktree asks for the Rush version this command runs under. The
 *     launcher (an install-run engine or the global version selector) picks
 *     the engine by the worktree's `rush.json`, so it lands on the engine
 *     that is running now.
 *  3. `source-checkout`: the source checkout's install-run engine for the
 *     worktree's Rush version, installed for this Node.
 *  4. `bootstrap`: `install-run-rush.js` in the worktree, which installs the
 *     engine there with npm.
 *  5. `path`: no `install-run-rush.js` in the worktree; `rush` from PATH.
 *
 * Rungs 2 and 3 leave the worktree's own install-run folder empty: the first
 * `node common/scripts/install-run-rush.js` typed inside the worktree still
 * installs an engine there. The global `rush` never needs one.
 */
export type RushEngineKind =
  | 'worktree'
  | 'invoking-rush'
  | 'source-checkout'
  | 'bootstrap'
  | 'path';

export interface RushEngine {
  kind: RushEngineKind;
  /** The executable: `process.execPath`, or `rush` for kind `path`. */
  bin: string;
  /** Arguments before Rush's own (the script that starts Rush). */
  prefixArgs: string[];
  /** Variables to set for the install, if any. */
  env?: Record<string, string>;
  detail: string;
}

/** The Rush launcher running the current command, when Rush runs it. */
export interface InvokingRush {
  /** The script Node started (`process.argv[1]`). */
  entry: string;
  /** The repository Rush loaded: the folder holding its `rush.json`, whose
   * `rushVersion` chose the engine that is running. */
  repoRoot: string;
}

/** Mirrors install-run.js: an engine is installed when `installed.flag`
 * holds exactly the Node version that will run it. */
const INSTALLED_FLAG = 'installed.flag';

/** install-run-rush.js reads `rushVersion` with this pattern, because
 * rush.json allows comments. `RUSH_PREVIEW_VERSION` overrides it. */
const RUSH_VERSION = /"rushVersion"\s*:\s*"([0-9a-zA-Z.+-]+)"/;

export function requestedRushVersion(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const preview = env.RUSH_PREVIEW_VERSION;
  if (preview) return preview;
  try {
    return RUSH_VERSION.exec(fs.readFileSync(path.join(repoRoot, 'rush.json'), 'utf8'))?.[1];
  } catch {
    return undefined;
  }
}

/** `<root>/common/temp/install-run/@microsoft+rush@<version>`, the folder
 * install-run-rush.js installs the engine into. */
export function installRunEngineFolder(repoRoot: string, version: string): string {
  return path.join(repoRoot, 'common', 'temp', 'install-run', `@microsoft+rush@${version}`);
}

/** The engine's own start script, when the folder holds an engine installed
 * for the running Node. */
function installedEngineBin(folder: string): string | undefined {
  try {
    if (fs.readFileSync(path.join(folder, INSTALLED_FLAG), 'utf8').trim() !== process.version) {
      return undefined;
    }
    const bin = path.join(folder, 'node_modules', '@microsoft', 'rush', 'bin', 'rush');
    return fs.statSync(bin).isFile() ? bin : undefined;
  } catch {
    return undefined;
  }
}

/** The real path of a Rush launcher script (`@microsoft/rush/bin/rush`), or
 * undefined when `entry` is anything else. */
export function rushLauncherScript(entry: string): string | undefined {
  try {
    const script = fs.realpathSync(entry);
    if (path.basename(script) !== 'rush' || path.basename(path.dirname(script)) !== 'bin') {
      return undefined;
    }
    const manifest = JSON.parse(
      fs.readFileSync(path.join(path.dirname(path.dirname(script)), 'package.json'), 'utf8'),
    ) as { name?: unknown };
    return manifest.name === '@microsoft/rush' ? script : undefined;
  } catch {
    return undefined;
  }
}

/** PATH with `folder` first, under whatever spelling of the key the
 * environment already uses (Windows treats `Path` and `PATH` as one). */
function prependToPath(folder: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  const current = env[key];
  return { [key]: current ? `${folder}${path.delimiter}${current}` : folder };
}

export function resolveRushEngine(input: {
  worktreePath: string;
  sourceRoot: string;
  invokingRush?: InvokingRush;
  env?: NodeJS.ProcessEnv;
}): RushEngine {
  const env = input.env ?? process.env;
  const installRunRush = path.join(input.worktreePath, 'common', 'scripts', 'install-run-rush.js');
  if (!fs.existsSync(installRunRush)) {
    return { kind: 'path', bin: 'rush', prefixArgs: [], detail: 'rush from PATH' };
  }
  const viaInstallRun = (kind: 'worktree' | 'bootstrap', detail: string): RushEngine => ({
    kind,
    bin: process.execPath,
    prefixArgs: [installRunRush],
    detail,
  });
  const version = requestedRushVersion(input.worktreePath, env);
  if (version === undefined) {
    return viaInstallRun('bootstrap', 'install-run-rush.js (rushVersion not found in rush.json)');
  }
  if (env.RUSH_TEMP_FOLDER) {
    return viaInstallRun(
      'worktree',
      'install-run-rush.js (RUSH_TEMP_FOLDER is set, so its engine is shared)',
    );
  }
  if (installedEngineBin(installRunEngineFolder(input.worktreePath, version)) !== undefined) {
    return viaInstallRun('worktree', `the worktree's own Rush ${version}`);
  }

  const invoking = input.invokingRush;
  if (invoking !== undefined && requestedRushVersion(invoking.repoRoot, env) === version) {
    const script = rushLauncherScript(invoking.entry);
    if (script !== undefined) {
      return {
        kind: 'invoking-rush',
        bin: process.execPath,
        prefixArgs: [script],
        detail: `the running Rush ${version} (${path.dirname(path.dirname(script))})`,
      };
    }
  }

  const sourceFolder = installRunEngineFolder(input.sourceRoot, version);
  const sourceBin = installedEngineBin(sourceFolder);
  if (sourceBin !== undefined) {
    return {
      kind: 'source-checkout',
      bin: process.execPath,
      prefixArgs: [sourceBin],
      // install-run.js puts the engine's bin folder first on PATH for the
      // engine it starts; the engine reused here gets the same.
      env: prependToPath(path.join(sourceFolder, 'node_modules', '.bin'), env),
      detail: `the source checkout's Rush ${version} (${sourceFolder})`,
    };
  }
  return viaInstallRun('bootstrap', `install-run-rush.js installs Rush ${version} with npm`);
}
