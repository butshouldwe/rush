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
 *  5. `path`: no `install-run-rush.js` in the worktree; `rush` from PATH
 *     (see `rushOnPath`: on Windows, the launcher behind npm's `rush.cmd`).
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
  /** The executable: `process.execPath`, or for kind `path` the `rush` on
   * PATH (on Windows, a `rush.com` or `rush.exe` by its full path). */
  bin: string;
  /** Arguments before Rush's own (the script that starts Rush). */
  prefixArgs: string[];
  /** Variables to set for the install, if any. */
  env?: Record<string, string>;
  detail: string;
  /** Set when the Rush that was found would need a shell to start. It says
   * why, and what to do instead; nothing is run. */
  unavailable?: string;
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

function isFile(candidate: string): boolean {
  return fs.statSync(candidate, { throwIfNoEntry: false })?.isFile() === true;
}

/**
 * The `rush` command on PATH, as a process Node can start without a shell.
 *
 * Off Windows that is `rush` itself. On Windows, npm installs `rush` as a
 * `rush.cmd` script in its global folder, with the package in
 * `node_modules` beside it, and Node starts a `.cmd` or `.bat` file only
 * through a shell (EINVAL otherwise). So each PATH folder is read in the
 * order cmd.exe would read it: a `rush.com` or `rush.exe` starts as it is; a
 * `rush.bat` or `rush.cmd` with `node_modules/@microsoft/rush/bin/rush`
 * beside it runs that launcher with this Node instead. A script with no
 * launcher beside it is reported as `unavailable`, never run through a shell.
 */
export function rushOnPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): RushEngine {
  const fromPath = { kind: 'path' as const, prefixArgs: [] };
  if (platform !== 'win32') return { ...fromPath, bin: 'rush', detail: 'rush from PATH' };
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH');
  const folders = (key === undefined ? '' : (env[key] ?? '')).split(';').filter(Boolean);
  for (const folder of folders) {
    for (const name of ['rush.com', 'rush.exe']) {
      const executable = path.join(folder, name);
      if (isFile(executable)) {
        return { ...fromPath, bin: executable, detail: `${executable} from PATH` };
      }
    }
    const script = ['rush.bat', 'rush.cmd'].map((name) => path.join(folder, name)).find(isFile);
    if (script === undefined) continue;
    const rushPackage = path.join(folder, 'node_modules', '@microsoft', 'rush');
    const launcher = rushLauncherScript(path.join(rushPackage, 'bin', 'rush'));
    if (launcher !== undefined) {
      return {
        ...fromPath,
        bin: process.execPath,
        prefixArgs: [launcher],
        detail: `the Rush on PATH (${launcher})`,
      };
    }
    return {
      ...fromPath,
      bin: script,
      detail: `${script} from PATH`,
      unavailable: `rush on PATH is ${script}, which Node starts only through a shell, and ${rushPackage} is not beside it to start instead; add common/scripts/install-run-rush.js to the repository, or install Rush with npm install -g @microsoft/rush`,
    };
  }
  return { ...fromPath, bin: 'rush', detail: 'rush from PATH' };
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
  /** Default: `process.platform`. */
  platform?: NodeJS.Platform;
}): RushEngine {
  const env = input.env ?? process.env;
  const installRunRush = path.join(input.worktreePath, 'common', 'scripts', 'install-run-rush.js');
  if (!fs.existsSync(installRunRush)) return rushOnPath(env, input.platform);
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
