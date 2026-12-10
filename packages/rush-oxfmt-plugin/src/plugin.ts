import type {
  IGlobalCommand,
  IRushPlugin,
  RushConfiguration,
  RushSession,
} from '@rushstack/rush-sdk';
import { runOxfmt } from './run.js';
import { ExitCode, type Mode, type PluginOptions, type Scope } from './types.js';

const PLUGIN_NAME = 'rush-oxfmt-plugin';

/**
 * The type UUID of `AlreadyReportedError` in `@rushstack/node-core-library`.
 * Rush recognises that error through `TypeUuid`, a version-independent
 * `instanceof` keyed by this UUID on the prototype, so a local class that
 * registers the same UUID is recognised without a runtime dependency.
 * `alreadyReportedError.test.ts` pins this against the real class.
 */
export const ALREADY_REPORTED_ERROR_UUID = 'f26b0640-a49b-49d1-9ead-1a516d5920c7';
const TYPE_UUID_SYMBOL = Symbol.for('TypeUuid.classPrototypeUuid');

/** Thrown after the plugin has reported a failure: Rush adds no message of its own. */
export class AlreadyReportedError extends Error {
  constructor() {
    super('An error occurred.');
    this.name = 'AlreadyReportedError';
  }
}
Object.defineProperty(AlreadyReportedError.prototype, TYPE_UUID_SYMBOL, {
  value: ALREADY_REPORTED_ERROR_UUID,
});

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
  private readonly options: PluginOptions;

  constructor(options: PluginOptions = {}) {
    this.options = options;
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

          const exitCode = runCommand({
            mode,
            staged: read('--staged') === true,
            changed: read('--changed') === true,
            base: typeof read('--base') === 'string' ? (read('--base') as string) : undefined,
            repoRoot: rushConfiguration.rushJsonFolder,
            options: this.options,
            io: {
              out: (line) => terminal.writeLine(line),
              err: (line) => terminal.writeErrorLine(line),
            },
          });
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
