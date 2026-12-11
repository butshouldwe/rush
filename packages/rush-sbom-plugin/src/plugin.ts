import { AlreadyReportedError } from './alreadyReportedError.js';
import type {
  IGlobalCommand,
  IRushPlugin,
  RushConfiguration,
  RushSession,
} from '@rushstack/rush-sdk';
import type { RunContext } from './cliMain.js';

const PLUGIN_NAME = 'rush-sbom-plugin';

/** The arguments each command passes to `run` before its parameters. Mirrors command-line.json. */
export const VERB_ARGS: Readonly<Record<string, readonly string[]>> = {
  sbom: [],
};

/** Each command's parameter long names, in command-line.json order. */
export const PARAMETERS: Readonly<Record<string, readonly string[]>> = {
  sbom: ['--scenario', '--target-folder', '--out', '--fail-on-invalid', '--json', '--json-file'],
};

/**
 * The ESM build that holds `run`, beside this file in dist/. Rush loads this
 * entry point with require(); the implementation stays ESM and is imported
 * on first use.
 */
const IMPLEMENTATION = './index.mjs';

export interface Implementation {
  run(argv: string[], context: RunContext): Promise<number>;
}

/** The part of a Rush command-line parameter this plugin uses. */
interface ArgListParameter {
  appendToArgList(argList: string[]): void;
}

/**
 * Rush plugin entry. Each command runs inside the Rush process: Rush's
 * parsed parameters are turned back into the argument array the `sbom-rush`
 * bin accepts and handed to the same `run`.
 */
export default class RushSbomPlugin implements IRushPlugin {
  readonly pluginName: string = PLUGIN_NAME;

  apply(session: RushSession, rushConfiguration: RushConfiguration): void {
    for (const [commandName, verbArgs] of Object.entries(VERB_ARGS)) {
      const longNames = PARAMETERS[commandName] ?? [];
      session.hooks.runGlobalCustomCommand
        .for(commandName)
        .tapPromise(PLUGIN_NAME, async (command: IGlobalCommand) => {
          command.setHandled();
          const argv = [...verbArgs];
          for (const longName of longNames) {
            (
              command.getCustomParametersByLongName(longName) as unknown as ArgListParameter
            ).appendToArgList(argv);
          }
          const { run } = await this.loadImplementation();
          const exitCode = await run(argv, {
            repoRoot: rushConfiguration.rushJsonFolder,
            invokedFolder: process.cwd(),
          });
          if (exitCode !== 0) {
            // Rush resets the exit code to 0 when a command returns normally.
            // On a thrown AlreadyReportedError it prints nothing further and
            // exits with process.exitCode, so the typed code survives.
            process.exitCode = exitCode;
            throw new AlreadyReportedError();
          }
        });
    }
  }

  /** Loads the ESM implementation. A subclass may supply another one. */
  protected loadImplementation(): Promise<Implementation> {
    return import(IMPLEMENTATION) as Promise<Implementation>;
  }
}
