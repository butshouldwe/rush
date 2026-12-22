import type { IRushPlugin } from '@rushstack/rush-sdk';
import { AlreadyReportedError } from './alreadyReportedError.js';
import { OPTIONS_FILE, PLUGIN_NAME, readOptions, type OptionsResult } from './options.js';
import { runImpact } from './run.js';
import { ExitCode, type RushConfigurationInput } from './types.js';

export const COMMAND_NAME = 'impact';

/** Parameters declared in `command-line.json`, in declaration order. */
export const PARAMETERS = [
  '--staged',
  '--base',
  '--fetch',
  '--committed-only',
  '--closure',
  '--filter-script',
  '--filter-tag',
  '--filter-category',
  '--deploy-scenarios',
  '--github-output',
  '--json',
  '--json-file',
] as const;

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

interface ListParameterLike {
  readonly values?: readonly string[];
}

/**
 * Rush plugin entry for `@butshouldwe/rush-impact-plugin`.
 * Reads `rushConfiguration` already loaded in memory by Rush and executes
 * `rush impact` inside the same Node process.
 */
export class RushImpactPlugin {
  readonly pluginName: string = PLUGIN_NAME;
  private readonly options: OptionsResult;

  constructor(options?: unknown) {
    this.options = readOptions(options);
  }

  apply(session: RushSessionLike, rushConfiguration: RushConfigurationInput): void {
    session.hooks.runGlobalCustomCommand
      .for(COMMAND_NAME)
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

        const outcome = runImpact({
          rushConfiguration,
          options: this.options.options,
          staged: readScalar(command, '--staged') === true,
          base: readString(command, '--base'),
          fetch: readScalar(command, '--fetch') === true,
          committedOnly: readScalar(command, '--committed-only') === true,
          closure: readString(command, '--closure'),
          filterScripts: readStringList(command, '--filter-script'),
          filterTags: readStringList(command, '--filter-tag'),
          filterCategories: readStringList(command, '--filter-category'),
          deployScenarios: readScalar(command, '--deploy-scenarios') === true,
          githubOutput: readString(command, '--github-output'),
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

function readStringList(
  command: GlobalCommandLike,
  longName: string,
): readonly string[] | undefined {
  try {
    const values = (command.getCustomParametersByLongName(longName) as unknown as ListParameterLike)
      .values;
    return Array.isArray(values) && values.length > 0 ? values : undefined;
  } catch {
    return undefined;
  }
}

export default RushImpactPlugin satisfies { prototype: IRushPlugin };
