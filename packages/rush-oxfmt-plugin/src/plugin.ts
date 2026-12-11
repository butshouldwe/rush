import type {
  IGlobalCommand,
  IRushPlugin,
  RushConfiguration,
  RushSession,
} from '@rushstack/rush-sdk';
import { AlreadyReportedError } from './alreadyReportedError.js';
import { DEFAULT_NAMES, optionsFileFor, type CommandNames } from './names.js';
import { readOptions, type OptionsResult } from './options.js';
import { runOxfmt } from './run.js';
import { ExitCode, type Mode, type PluginOptions, type Scope } from './types.js';

/** The prefix of every line the plugin prints, whichever entry loaded it. */
const LOG_PREFIX = 'rush-oxfmt-plugin';

/** The commands one entry contributes, keyed by name. Mirrors that entry's `command-line*.json`. */
export function commandsFor(names: CommandNames): Readonly<Record<string, Mode>> {
  return { [names.format]: 'write', [names.check]: 'check' };
}

/** The default entry's commands: `rush oxfmt` and `rush oxfmt-check`. */
export const COMMANDS: Readonly<Record<string, Mode>> = commandsFor(DEFAULT_NAMES);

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
  readonly pluginName: string;
  private readonly options: OptionsResult;
  private readonly names: CommandNames;

  /**
   * Rush passes the parsed options file, or `{}` when there is none, and
   * nothing else: an entry with other command names subclasses this one.
   */
  constructor(options?: unknown, names: CommandNames = DEFAULT_NAMES) {
    this.names = names;
    this.pluginName = names.pluginName;
    this.options = readOptions(options);
  }

  apply(session: RushSession, rushConfiguration: RushConfiguration): void {
    const { names, pluginName } = this;
    for (const [commandName, mode] of Object.entries(commandsFor(names))) {
      session.hooks.runGlobalCustomCommand
        .for(commandName)
        .tapPromise(pluginName, async (command: IGlobalCommand) => {
          command.setHandled();
          const { terminal } = session.getLogger(pluginName);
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
              names,
            });
          } else {
            io.err(
              `${LOG_PREFIX}: ${optionsFileFor(pluginName)} is not valid: ` +
                `${this.options.problems.join('; ')}.`,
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
  /** The entry's command names, for the messages. Defaults to `rush oxfmt`. */
  names?: CommandNames;
}

/** Map the command's flags onto a scope, then run. Exported for tests. */
export function runCommand(input: CommandInput): ExitCode {
  const { staged, changed, base, io } = input;
  if (staged && (changed || base !== undefined)) {
    io.err(`${LOG_PREFIX}: --staged cannot be combined with --changed or --base.`);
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
    names: input.names,
  });
}

export default RushOxfmtPlugin;
