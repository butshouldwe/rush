import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AlreadyReportedError } from './alreadyReportedError.js';
import type {
  IGlobalCommand,
  IRushPlugin,
  RushConfiguration,
  RushSession,
} from '@rushstack/rush-sdk';
import type { RunContext } from './cliMain.js';

const PLUGIN_NAME = 'rush-worktree-plugin';

/** The worktree-rush verb each command runs, keyed by command name. A unit
 * test pins these keys to the commands in command-line.json. */
export const VERB_ARGS: Readonly<Record<string, readonly string[]>> = {
  'worktree-create': ['create'],
  'worktree-remove': ['remove'],
  'worktree-template': ['template'],
  'worktree-list': ['list'],
};

/** Each command's parameters by long name, in command-line.json order. A
 * unit test pins these lists to command-line.json. */
export const PARAMETERS: Readonly<Record<string, readonly string[]>> = {
  'worktree-create': [
    '--branch',
    '--detach',
    '--name',
    '--from',
    '--to',
    '--start-point',
    '--base',
    '--offline',
    '--no-install',
    '--no-warm-claude',
    '--no-share-store',
    '--hydrate',
    '--no-hydrate',
    '--no-pre-create',
    '--no-post-create',
    '--layout',
    '--json',
    '--json-file',
  ],
  'worktree-remove': [
    '--branch',
    '--name',
    '--from',
    '--offline',
    '--force',
    '--merged-into',
    '--layout',
    '--json',
    '--json-file',
  ],
  'worktree-template': ['--from', '--offline', '--json', '--json-file', '--refresh', '--remove'],
  'worktree-list': ['--from', '--offline', '--layout', '--json', '--json-file'],
};

/** The package's shared entry point, as exported by dist/index.mjs. */
export type RunFunction = (argv: string[], context: RunContext) => Promise<number>;

/** Loads `run` from the package's ESM build. This file is bundled to
 * dist/plugin.cjs beside dist/index.mjs. The specifier is computed at run
 * time, so the bundle keeps a native import() of that build instead of
 * inlining a CommonJS copy of it. */
async function loadRun(): Promise<RunFunction> {
  const entry = pathToFileURL(path.join(__dirname, 'index.mjs')).href;
  const module = (await import(entry)) as { run: RunFunction };
  return module.run;
}

/**
 * Rush plugin entry. Each command runs inside the Rush process: Rush parses
 * the command line, and the parameter values reach `run` as an argument
 * array.
 */
export class RushWorktreePlugin implements IRushPlugin {
  public readonly pluginName: string = PLUGIN_NAME;
  readonly #loadRun: () => Promise<RunFunction>;

  /**
   * Rush passes the parsed options file as the first argument. It is not
   * used: `run` reads the options file of the source checkout itself, the
   * same way the standalone bin does. The second argument replaces how `run`
   * is loaded, for tests.
   */
  public constructor(_options?: unknown, load: () => Promise<RunFunction> = loadRun) {
    this.#loadRun = load;
  }

  public apply(session: RushSession, rushConfiguration: RushConfiguration): void {
    for (const [commandName, verbArgs] of Object.entries(VERB_ARGS)) {
      const longNames = PARAMETERS[commandName] ?? [];
      session.hooks.runGlobalCustomCommand
        .for(commandName)
        .tapPromise(PLUGIN_NAME, async (command: IGlobalCommand) => {
          command.setHandled();
          const argv = [...verbArgs];
          const unavailable: string[] = [];
          for (const longName of longNames) {
            let parameter: ReturnType<IGlobalCommand['getCustomParametersByLongName']>;
            try {
              parameter = command.getCustomParametersByLongName(longName);
            } catch {
              // Rush defines these parameters from the copy of command-line.json
              // its autoinstaller cached at the last `rush update`. A copy from an
              // older release lacks the newer ones, which Rush therefore never
              // parsed: skip them instead of failing every run.
              unavailable.push(longName);
              continue;
            }
            parameter.appendToArgList(argv);
          }
          if (unavailable.length > 0) {
            process.stderr.write(
              `${PLUGIN_NAME}: Rush's cached copy of this plugin's command-line.json has no ` +
                `${unavailable.join(', ')}, so ${commandName} runs without ` +
                `${unavailable.length === 1 ? 'it' : 'them'}. Run "rush update" to refresh the copy.\n`,
            );
          }
          const runCommand = await this.#loadRun();
          const entry = process.argv[1];
          const exitCode = await runCommand(argv, {
            repoRoot: rushConfiguration.rushJsonFolder,
            invokedFolder: process.cwd(),
            cwd: process.cwd(),
            // The script Node started is the Rush launcher (an install-run
            // engine or the global version selector). A create re-enters it
            // for the worktree's install instead of installing another engine.
            ...(entry === undefined
              ? {}
              : { invokingRush: { entry, repoRoot: rushConfiguration.rushJsonFolder } }),
          });
          if (exitCode !== 0) {
            // Rush resets the exit code when a hook returns. On a thrown
            // AlreadyReportedError it prints nothing more and exits with
            // process.exitCode, so the command's own exit code survives.
            process.exitCode = exitCode;
            throw new AlreadyReportedError();
          }
        });
    }
  }
}

export default RushWorktreePlugin;
