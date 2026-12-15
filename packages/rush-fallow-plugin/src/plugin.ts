import type {
  IGlobalCommand,
  IRushPlugin,
  RushConfiguration,
  RushSession,
} from '@rushstack/rush-sdk';
import { AlreadyReportedError } from './alreadyReportedError.js';
import { loadRun } from './loadRun.js';

const PLUGIN_NAME = 'rush-fallow-plugin';

/** The arguments each command puts before its parameters. Mirrors `command-line.json`. */
export const VERB_ARGS = {
  'fallow-report': [],
  'fallow-mcp': ['mcp'],
} as const satisfies Readonly<Record<string, readonly string[]>>;

export type CommandName = keyof typeof VERB_ARGS;

/**
 * Each command's parameters by long name, in `command-line.json` order. Their
 * values are appended to the argument array in this order.
 */
export const PARAMETERS: Readonly<Record<CommandName, readonly string[]>> = {
  'fallow-report': [
    '--changed-since',
    '--base',
    '--project',
    '--out',
    '--report',
    '--concurrency',
    '--pass-timeout',
    '--stall-timeout',
    '--fail-on-findings',
    '--json',
    '--json-file',
    '--timings',
  ],
  'fallow-mcp': [],
};

/**
 * Rush plugin entry. Each command runs inside the Rush process: the plugin
 * reads Rush's parsed parameters into an argument array and hands it to the
 * same `run` that the `fallow-rush` bin calls.
 */
export default class RushFallowPlugin implements IRushPlugin {
  readonly pluginName: string = PLUGIN_NAME;

  apply(session: RushSession, rushConfiguration: RushConfiguration): void {
    for (const name of Object.keys(VERB_ARGS) as CommandName[]) {
      session.hooks.runGlobalCustomCommand
        .for(name)
        .tapPromise(PLUGIN_NAME, async (command: IGlobalCommand) => {
          command.setHandled();
          const argv: string[] = [...VERB_ARGS[name]];
          for (const longName of PARAMETERS[name]) {
            command.getCustomParametersByLongName(longName).appendToArgList(argv);
          }
          const run = await loadRun();
          const code = await run(argv, {
            repoRoot: rushConfiguration.rushJsonFolder,
            invokedFolder: process.cwd(),
            parallelism: process.env.RUSH_PARALLELISM,
          });
          if (code !== 0) {
            // Rush resets the exit code to 0 when a command returns normally.
            // On a thrown AlreadyReportedError it prints nothing further and
            // exits with process.exitCode, so the typed code survives.
            process.exitCode = code;
            throw new AlreadyReportedError();
          }
        });
    }
  }
}
