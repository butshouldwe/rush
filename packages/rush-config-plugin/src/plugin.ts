import type {
  IGlobalCommand,
  IRushPlugin,
  RushConfiguration,
  RushSession,
} from '@rushstack/rush-sdk';
import { AlreadyReportedError } from './alreadyReportedError.js';
import { hostRushLib } from './rush-engine.js';
import type { RunContext } from './run.js';

export const PLUGIN_NAME = 'rush-config-plugin';

/** The `config-rush` arguments each Rush command starts with. Mirrors `command-line.json`. */
export const VERB_ARGS: Readonly<Record<string, readonly string[]>> = {
  'config-discover': ['discover'],
  'config-get': ['get'],
  'config-explain': ['explain'],
  'config-validate': ['validate'],
  'config-preview': ['preview'],
  'config-apply': ['apply'],
  'config-status': ['status'],
  'config-init': ['init'],
  'config-set': ['set'],
  'config-unset': ['unset'],
  'config-suppress': ['suppress'],
  'config-remove-suppression': ['remove-suppression'],
  'config-set-version': ['set-version'],
};

const COMMON = ['--result-file', '--invocation-id', '--json'] as const;
const TARGET = ['--root', '--project', '--domain'] as const;

/**
 * The parameters each command passes on, by long name, in the order `command-line.json`
 * defines them. A unit test pins both tables to `command-line.json`.
 */
export const PARAMETERS: Readonly<Record<string, readonly string[]>> = {
  'config-discover': ['--root', ...COMMON],
  'config-get': [...TARGET, '--optional', ...COMMON],
  'config-explain': [...TARGET, '--optional', ...COMMON],
  'config-validate': [...TARGET, ...COMMON, '--allow-empty'],
  'config-preview': ['--root', ...COMMON, '--request-file'],
  'config-apply': ['--root', ...COMMON, '--plan-file'],
  'config-status': ['--root', ...COMMON, '--operation-id'],
  'config-init': [...TARGET, ...COMMON, '--document-file'],
  'config-set': [...TARGET, ...COMMON, '--pointer', '--value'],
  'config-unset': [...TARGET, ...COMMON, '--pointer'],
  'config-suppress': [...TARGET, ...COMMON, '--pointer'],
  'config-remove-suppression': [...TARGET, ...COMMON, '--pointer'],
  'config-set-version': [...TARGET, ...COMMON, '--contract-version'],
};

/** The shared command runner, as `run.ts` exports it. */
export type RunCommand = (argv: readonly string[], context: RunContext) => Promise<number>;

/** Loads the ESM implementation only when a command runs. */
const loadRun = async (): Promise<RunCommand> => (await import('./run.js')).run;

/**
 * Taps one `runGlobalCustomCommand` hook per command. Each hook turns Rush's parsed
 * parameters back into the binary's argument array and runs it in this process. `load`
 * exists for tests; Rush always uses the default.
 */
export function applyCommands(
  session: RushSession,
  rushConfiguration: RushConfiguration,
  load: () => Promise<RunCommand> = loadRun,
): void {
  for (const [commandName, verbArgs] of Object.entries(VERB_ARGS)) {
    session.hooks.runGlobalCustomCommand
      .for(commandName)
      .tapPromise(PLUGIN_NAME, async (command: IGlobalCommand) => {
        command.setHandled();
        const argv = [...verbArgs];
        for (const longName of PARAMETERS[commandName] ?? [])
          command.getCustomParametersByLongName(longName).appendToArgList(argv);
        const run = await load();
        const rushLib = hostRushLib();
        const exitCode = await run(argv, {
          repoRoot: rushConfiguration.rushJsonFolder,
          invokedFolder: process.cwd(),
          ...(rushLib ? { rushLib } : {}),
        });
        if (exitCode !== 0) {
          // Rush resets the exit code when a hook returns. A thrown AlreadyReportedError keeps
          // process.exitCode and adds no message: the command has already reported its result.
          process.exitCode = exitCode;
          throw new AlreadyReportedError();
        }
      });
  }
}

/** The Rush plugin. Rush constructs the default export and calls `apply`. */
export default class RushConfigPlugin implements IRushPlugin {
  readonly pluginName: string = PLUGIN_NAME;

  apply(session: RushSession, rushConfiguration: RushConfiguration): void {
    applyCommands(session, rushConfiguration);
  }
}
