import type {
  IGlobalCommand,
  IRushPlugin,
  RushConfiguration,
  RushSession,
} from '@rushstack/rush-sdk';
import { AlreadyReportedError } from './alreadyReportedError.js';
import { OPTIONS_FILE, readOptions, type OptionsResult } from './options.js';
import { runOxfmt } from './run.js';
import { ExitCode, type Mode, type PluginOptions, type Scope } from './types.js';

const PLUGIN_NAME = 'rush-oxfmt-plugin';

/** The commands this plugin contributes, keyed by name. Mirrors `command-line.json`. */
export const COMMANDS: Readonly<Record<string, Mode>> = {
  oxfmt: 'write',
  'oxfmt-check': 'check',
};

/** A parameter as this plugin reads it: Rush's flag and string parameters both expose `value`. */
interface ParameterLike {
  readonly value?: unknown;
}

/**
 * Rush plugin entry. Each command runs in-process inside the Rush process:
 * parameter values are read from Rush's parsed command line and handed to
 * `runOxfmt` as data.
 */
export class RushOxfmtPlugin implements IRushPlugin {
  readonly pluginName: string = PLUGIN_NAME;
  private readonly options: OptionsResult;

  /** Rush passes the parsed options file, or `{}` when there is none. */
  constructor(options?: unknown) {
    this.options = readOptions(options);
  }

  apply(session: RushSession, rushConfiguration: RushConfiguration): void {
    for (const [commandName, mode] of Object.entries(COMMANDS)) {
      session.hooks.runGlobalCustomCommand
        .for(commandName)
        .tapPromise(PLUGIN_NAME, async (command: IGlobalCommand) => {
          command.setHandled();
          const { terminal } = session.getLogger(PLUGIN_NAME);
          const read = (longName: string): unknown =>
            (command.getCustomParametersByLongName(longName) as unknown as ParameterLike).value;
          const io = {
            out: (line: string) => terminal.writeLine(line),
            err: (line: string) => terminal.writeErrorLine(line),
          };

          let exitCode: ExitCode;
          if (this.options.ok) {
            exitCode = runCommand({
              mode,
              staged: read('--staged') === true,
              changed: read('--changed') === true,
              base: typeof read('--base') === 'string' ? (read('--base') as string) : undefined,
              repoRoot: rushConfiguration.rushJsonFolder,
              options: this.options.options,
              io,
            });
          } else {
            io.err(
              `${PLUGIN_NAME}: ${OPTIONS_FILE} is not valid: ${this.options.problems.join('; ')}.`,
            );
            exitCode = ExitCode.Usage;
          }
          if (exitCode !== ExitCode.Ok) {
            // Rush resets the exit code to 0 when a command returns normally.
            // On a thrown AlreadyReportedError it prints nothing further and
            // exits with process.exitCode, so the typed code survives.
            process.exitCode = exitCode;
            throw new AlreadyReportedError();
          }
        });
    }
  }
}

export interface CommandInput {
  mode: Mode;
  staged: boolean;
  changed: boolean;
  base: string | undefined;
  repoRoot: string;
  options: PluginOptions;
  io: { out(line: string): void; err(line: string): void };
}

/** Map the command's flags onto a scope, then run. Exported for tests. */
export function runCommand(input: CommandInput): ExitCode {
  const { staged, changed, base, io } = input;
  if (staged && (changed || base !== undefined)) {
    io.err(`${PLUGIN_NAME}: --staged cannot be combined with --changed or --base.`);
    return ExitCode.Usage;
  }
  const scope: Scope = staged ? 'staged' : changed || base !== undefined ? 'changed' : 'all';
  return runOxfmt({
    repoRoot: input.repoRoot,
    mode: input.mode,
    scope,
    base,
    options: input.options,
    io,
  });
}

export default RushOxfmtPlugin;
