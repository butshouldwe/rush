import path from 'node:path';
import type { IRushPlugin } from '@rushstack/rush-sdk';
import { AlreadyReportedError } from './alreadyReportedError.js';
import { writeResultFile, jsonFileRefusal } from './jsonFile.js';
import {
  OPTIONS_FILE,
  PLUGIN_NAME,
  optionsFileFor,
  readOptions,
  type OptionsResult,
} from './options.js';
import { runManifestFormat, runManifestLint } from './run.js';
import {
  ExitCode,
  type CommandMode,
  type Io,
  type PluginOptions,
  type ProcessRunner,
  type RushConfigurationLike,
  type Scope,
} from './types.js';

/** Commands contributed by `command-line.json`, keyed by Rush command name. */
export const COMMANDS: Readonly<Record<string, CommandMode>> = {
  'manifest-lint': 'lint',
  'manifest-format': 'format',
};

/** Declared parameters per command, pinned against `command-line.json` in `plugin.test.ts`. */
export const PARAMETERS: Readonly<Record<string, readonly string[]>> = {
  'manifest-lint': [
    '--all',
    '--staged',
    '--changed',
    '--base',
    '--fetch',
    '--project',
    '--json',
    '--json-file',
  ],
  'manifest-format': [
    '--all',
    '--staged',
    '--changed',
    '--base',
    '--fetch',
    '--project',
    '--check',
    '--json',
    '--json-file',
  ],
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
interface ListParameterLike {
  readonly values?: readonly string[];
}

/**
 * Rush plugin entry point (`./dist/plugin.cjs`). Executes `manifest-lint` and
 * `manifest-format` in-process against the `RushConfiguration` Rush already loaded.
 */
export class RushManifestLintPlugin {
  readonly pluginName: string;
  private readonly options: OptionsResult;

  constructor(options?: unknown, pluginName: string = PLUGIN_NAME) {
    this.pluginName = pluginName;
    this.options = readOptions(options);
  }

  apply(
    session: RushSessionLike,
    rushConfiguration: Pick<RushConfigurationLike, 'rushJsonFolder'>,
  ): void {
    const { pluginName } = this;
    for (const [commandName, mode] of Object.entries(COMMANDS)) {
      session.hooks.runGlobalCustomCommand
        .for(commandName)
        .tapPromise(pluginName, async (command: GlobalCommandLike) => {
          command.setHandled();
          const { terminal } = session.getLogger(pluginName);
          const readScalar = (longName: string): unknown => {
            try {
              return (
                command.getCustomParametersByLongName(longName) as unknown as ScalarParameterLike
              ).value;
            } catch {
              return undefined;
            }
          };
          const readList = (longName: string): readonly string[] => {
            try {
              const param = command.getCustomParametersByLongName(
                longName,
              ) as unknown as ListParameterLike;
              return Array.isArray(param.values) ? param.values : [];
            } catch {
              return [];
            }
          };

          const json = readScalar('--json') === true;
          const rawJsonFile = readScalar('--json-file');
          const invokedFolder = process.cwd();
          const io: Io = {
            out: (line: string) => {
              if (json) process.stdout.write(`${line}\n`);
              else terminal.writeLine(line);
            },
            err: (line: string) => terminal.writeErrorLine(line),
          };

          let jsonFile: string | undefined;
          if (rawJsonFile !== undefined) {
            if (typeof rawJsonFile !== 'string' || rawJsonFile.length === 0) {
              io.err(`${PLUGIN_NAME}: --json-file requires a non-empty file path.`);
              process.exitCode = ExitCode.Usage;
              throw new AlreadyReportedError();
            }
            jsonFile = path.resolve(invokedFolder, rawJsonFile);
          }

          let exitCode: ExitCode;
          if (this.options.ok) {
            exitCode = runCommand({
              mode,
              commandName,
              all: readScalar('--all') === true,
              staged: readScalar('--staged') === true,
              changed: readScalar('--changed') === true,
              base:
                typeof readScalar('--base') === 'string'
                  ? (readScalar('--base') as string)
                  : undefined,
              fetch: readScalar('--fetch') === true,
              projects: readList('--project'),
              check: mode === 'format' && readScalar('--check') === true,
              json,
              jsonFile,
              rushConfiguration,
              options: this.options.options,
              optionsFile: optionsFileFor(pluginName),
              io,
            });
          } else {
            if (jsonFile !== undefined) {
              const refusal = jsonFileRefusal(jsonFile);
              if (refusal !== undefined) {
                io.err(`${PLUGIN_NAME}: ${refusal}`);
                process.exitCode = ExitCode.Usage;
                throw new AlreadyReportedError();
              }
            }
            const message = `${optionsFileFor(pluginName)} is not valid: ${this.options.problems.join('; ')}.`;
            io.err(`${PLUGIN_NAME}: ${message}`);
            const errData = { error: message, problems: this.options.problems };
            if (json) io.out(JSON.stringify(errData, null, 2));
            exitCode =
              jsonFile !== undefined
                ? (writeResultFile(jsonFile, ExitCode.Usage, errData, !json, io) as ExitCode)
                : ExitCode.Usage;
          }

          if (exitCode !== ExitCode.Ok) {
            process.exitCode = exitCode;
            throw new AlreadyReportedError();
          }
        });
    }
  }
}

export interface CommandInput {
  mode: CommandMode;
  commandName?: string;
  all?: boolean;
  staged?: boolean;
  changed?: boolean;
  base?: string;
  fetch?: boolean;
  projects?: readonly string[];
  check?: boolean;
  json?: boolean;
  jsonFile?: string;
  rushConfiguration: RushConfigurationLike;
  options: PluginOptions;
  optionsFile?: string;
  io: Io;
  exec?: ProcessRunner;
}

/** Validate CLI scope flags and dispatch to `runManifestLint` or `runManifestFormat`. */
export function runCommand(input: CommandInput): ExitCode {
  const all = input.all === true;
  const staged = input.staged === true;
  const changed = input.changed === true;
  const fetch = input.fetch === true;
  const base = input.base;
  const projects = input.projects ?? [];
  const hasProject = projects.length > 0;
  const changedScope = changed || base !== undefined || fetch;
  const optionsFile = input.optionsFile ?? OPTIONS_FILE;
  const commandName =
    input.commandName ?? (input.mode === 'format' ? 'manifest-format' : 'manifest-lint');

  const failUsage = (message: string): ExitCode => {
    if (input.jsonFile !== undefined) {
      const refusal = jsonFileRefusal(input.jsonFile);
      if (refusal !== undefined) {
        input.io.err(`${PLUGIN_NAME}: ${refusal}`);
        return ExitCode.Usage;
      }
    }
    input.io.err(`${PLUGIN_NAME}: ${message}`);
    const payload = { error: message };
    if (input.json) input.io.out(JSON.stringify(payload, null, 2));
    if (input.jsonFile !== undefined) {
      return writeResultFile(
        input.jsonFile,
        ExitCode.Usage,
        payload,
        input.json !== true,
        input.io,
      ) as ExitCode;
    }
    return ExitCode.Usage;
  };

  if (staged && (changedScope || all || hasProject)) {
    return failUsage(
      '--staged cannot be combined with --all, --changed, --base, --fetch, or --project.',
    );
  }
  if (all && (changedScope || hasProject)) {
    return failUsage(
      '--all cannot be combined with --staged, --changed, --base, --fetch, or --project.',
    );
  }
  if (hasProject && changedScope) {
    return failUsage(
      '--project cannot be combined with --all, --staged, --changed, --base, or --fetch.',
    );
  }

  let scope: Scope;
  if (all) scope = 'all';
  else if (staged) scope = 'staged';
  else if (changedScope) scope = 'changed';
  else if (hasProject) scope = 'project';
  else {
    const fallback = input.options.defaultScope ?? 'all';
    if (fallback === 'none') {
      return failUsage(
        `\`rush ${commandName}\` was given no scope, and defaultScope is "none" in ${optionsFile}. Pass --staged, --changed, --project, or --all.`,
      );
    }
    scope = fallback;
  }

  if (input.mode === 'format') {
    return runManifestFormat({
      rushConfiguration: input.rushConfiguration,
      scope,
      base,
      fetch,
      projects,
      check: input.check === true,
      json: input.json,
      jsonFile: input.jsonFile,
      options: input.options,
      optionsFile,
      io: input.io,
      exec: input.exec,
    });
  }
  return runManifestLint({
    rushConfiguration: input.rushConfiguration,
    scope,
    base,
    fetch,
    projects,
    json: input.json,
    jsonFile: input.jsonFile,
    options: input.options,
    optionsFile,
    io: input.io,
    exec: input.exec,
  });
}

export default RushManifestLintPlugin satisfies { prototype: IRushPlugin };
