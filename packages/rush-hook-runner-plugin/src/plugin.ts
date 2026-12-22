import type { IRushPlugin } from '@rushstack/rush-sdk';
import { AlreadyReportedError } from './alreadyReportedError.js';
import { OPTIONS_FILE, PLUGIN_NAME, readOptions, type OptionsResult } from './options.js';
import { runHookPipeline } from './run.js';
import { ExitCode, type RushConfigurationLike } from './types.js';

/** Commands declared in `command-line.json` -> implicit hook name (`undefined` reads `--hook`). */
export const COMMAND_HOOKS: Readonly<Record<string, string | undefined>> = {
  'hook-run': undefined,
  'pre-commit': 'pre-commit',
  'pre-push': 'pre-push',
};

const SHARED_PARAMETERS = [
  '--base',
  '--fetch',
  '--mode',
  '--dry-run',
  '--json',
  '--json-file',
] as const;

export const PARAMETERS: Readonly<Record<string, readonly string[]>> = {
  'hook-run': ['--hook', ...SHARED_PARAMETERS],
  'pre-commit': [...SHARED_PARAMETERS],
  'pre-push': [...SHARED_PARAMETERS],
};

/** Only the host methods this plugin uses are part of its public type surface. */
interface GlobalCommandLike {
  setHandled(): void;
  getCustomParametersByLongName(longName: string): unknown;
}

interface RushSessionLike {
  readonly hooks: {
    readonly runGlobalCustomCommand: {
      for(name: string): {
        tapPromise(name: string, callback: (command: GlobalCommandLike) => Promise<void>): void;
      };
    };
  };
  getLogger(name: string): {
    terminal: {
      writeLine(line: string): void;
      writeErrorLine(line: string): void;
    };
  };
}

interface ScalarParameterLike {
  readonly value?: unknown;
}

function readScalar(command: GlobalCommandLike, longName: string): unknown {
  try {
    return (command.getCustomParametersByLongName(longName) as unknown as ScalarParameterLike)
      .value;
  } catch {
    return undefined;
  }
}

function readString(command: GlobalCommandLike, longName: string): string | undefined {
  const value = readScalar(command, longName);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Rush plugin entry for `@butshouldwe/rush-hook-runner-plugin`.
 * Executes `rush hook-run --hook <name>`, `rush pre-commit`, and `rush pre-push`
 * inside a single Rush Node process.
 */
export class RushHookRunnerPlugin {
  readonly pluginName: string = PLUGIN_NAME;
  private readonly options: OptionsResult;

  constructor(options?: unknown) {
    this.options = readOptions(options);
  }

  apply(session: RushSessionLike, rushConfiguration: RushConfigurationLike): void {
    for (const [commandName, fixedHook] of Object.entries(COMMAND_HOOKS)) {
      session.hooks.runGlobalCustomCommand
        .for(commandName)
        .tapPromise(PLUGIN_NAME, async (command: GlobalCommandLike) => {
          command.setHandled();
          const { terminal } = session.getLogger(PLUGIN_NAME);
          const useRawStdout = readScalar(command, '--json') === true;
          const io = {
            out: (line: string) => {
              if (useRawStdout) process.stdout.write(`${line}\n`);
              else terminal.writeLine(line);
            },
            err: (line: string) => terminal.writeErrorLine(line),
          };

          if (!this.options.ok) {
            io.err(
              `${PLUGIN_NAME}: ${OPTIONS_FILE} is not valid: ${this.options.problems.join('; ')}.`,
            );
            process.exitCode = ExitCode.Usage;
            throw new AlreadyReportedError();
          }

          const hookName = fixedHook ?? readString(command, '--hook');
          const outcome = await runHookPipeline({
            rushConfiguration,
            options: this.options.options,
            hookName,
            base: readString(command, '--base'),
            fetch: readScalar(command, '--fetch') === true,
            mode: readString(command, '--mode'),
            dryRun: readScalar(command, '--dry-run') === true,
            json: useRawStdout,
            jsonFile: readString(command, '--json-file'),
            invokedFolder: process.cwd(),
            io,
          });

          if (outcome.exitCode !== ExitCode.Ok) {
            process.exitCode = outcome.exitCode;
            throw new AlreadyReportedError();
          }
        });
    }
  }
}

export default RushHookRunnerPlugin satisfies { prototype: IRushPlugin };
