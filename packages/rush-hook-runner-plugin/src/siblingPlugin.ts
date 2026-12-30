import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ALREADY_REPORTED_ERROR_UUID } from './alreadyReportedError.js';
import { parseJsonc } from './jsonc.js';
import { PLUGIN_NAME } from './options.js';
import {
  ExitCode,
  HookRunnerError,
  type PluginParameterValue,
  type RushConfigurationLike,
  type SiblingDispatchResult,
  type SiblingPluginDispatcher,
} from './types.js';

interface RushPluginsConfigJson {
  readonly plugins?: ReadonlyArray<{
    readonly packageName: string;
    readonly pluginName: string;
    readonly autoinstallerName: string;
  }>;
}

interface PluginManifestEntry {
  readonly pluginName: string;
  readonly entryPoint?: string;
  readonly associatedCommands?: readonly string[];
  readonly commandLineJsonFilePath?: string;
}

interface PluginManifestJson {
  readonly plugins: readonly PluginManifestEntry[];
}

interface CommandLineParameterSpec {
  readonly parameterKind: 'flag' | 'string' | 'stringList' | 'choice' | 'integer';
  readonly longName: string;
  readonly associatedCommands?: readonly string[];
}

interface CommandLineSpecJson {
  readonly parameters?: readonly CommandLineParameterSpec[];
}

interface HookTap {
  (command: unknown): Promise<void>;
}

interface PluginInstance {
  apply(session: unknown, rushConfiguration: unknown): void;
}

type PluginConstructor = new (options: unknown) => PluginInstance;

function isAlreadyReportedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const protoUuid = (error as unknown as Record<symbol, unknown>)[
    Symbol.for('TypeUuid.classPrototypeUuid')
  ];
  return protoUuid === ALREADY_REPORTED_ERROR_UUID || error.name === 'AlreadyReportedError';
}

function buildParameterAdapter(
  longName: string,
  kind: CommandLineParameterSpec['parameterKind'] | undefined,
  provided: PluginParameterValue | undefined,
): {
  readonly longName: string;
  readonly value: unknown;
  readonly values: readonly string[];
  appendToArgList(argList: string[]): void;
} {
  if (kind === 'stringList' || Array.isArray(provided)) {
    const values = Array.isArray(provided)
      ? provided.map(String)
      : typeof provided === 'string'
        ? [provided]
        : [];
    return {
      longName,
      value: undefined,
      values,
      appendToArgList(argList: string[]) {
        for (const item of values) argList.push(longName, item);
      },
    };
  }

  if (kind === 'flag' || typeof provided === 'boolean') {
    const value = provided === true;
    return {
      longName,
      value,
      values: [],
      appendToArgList(argList: string[]) {
        if (value) argList.push(longName);
      },
    };
  }

  const scalar =
    typeof provided === 'number' ? provided : typeof provided === 'string' ? provided : undefined;
  return {
    longName,
    value: scalar,
    values: [],
    appendToArgList(argList: string[]) {
      if (scalar !== undefined) argList.push(longName, String(scalar));
    },
  };
}

interface LoadedCommandHandler {
  readonly pluginName: string;
  readonly tap: HookTap;
  readonly declaredParams: ReadonlyMap<string, CommandLineParameterSpec['parameterKind']>;
  readonly lines: string[];
}

/**
 * Loads and invokes sibling Rush `globalPlugin` commands in-process inside the
 * already-booted Rush Node process.
 *
 * Rush only initializes plugins whose `associatedCommands` include the top-level
 * CLI command (`pre-commit` / `hook-run`), so sibling plugins like `rush-oxfmt-plugin`
 * or `rush-impact-plugin` are discovered on demand from `common/config/rush/rush-plugins.json`
 * and applied once against a lightweight session proxy.
 */
export class DefaultSiblingPluginDispatcher implements SiblingPluginDispatcher {
  private readonly requireFn = createRequire(import.meta.url);
  private readonly handlersByCommand = new Map<string, LoadedCommandHandler>();
  private dispatchChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly rushConfiguration: RushConfigurationLike,
    private readonly preRegisteredHandlers?: ReadonlyMap<
      string,
      {
        readonly pluginName?: string;
        readonly tap: HookTap;
        readonly declaredParams?: ReadonlyMap<string, CommandLineParameterSpec['parameterKind']>;
        readonly lines?: string[];
      }
    >,
  ) {}

  async dispatch(input: {
    readonly commandName: string;
    readonly pluginName?: string;
    readonly parameters: Readonly<Record<string, PluginParameterValue>>;
  }): Promise<SiblingDispatchResult> {
    if (
      input.commandName === 'hook-run' ||
      input.commandName === 'pre-commit' ||
      input.commandName === 'pre-push'
    ) {
      throw new HookRunnerError(
        `globalPlugin step cannot recursively invoke "${input.commandName}" (${PLUGIN_NAME}).`,
        ExitCode.Usage,
      );
    }

    // Serialize globalPlugin taps on a mutex so concurrent `process.exitCode` mutations never race.
    const previous = this.dispatchChain;
    let release!: () => void;
    this.dispatchChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;

    try {
      const handler = this.resolveCommandHandler(input.commandName, input.pluginName);
      handler.lines.length = 0;

      for (const paramKey of Object.keys(input.parameters)) {
        if (handler.declaredParams.size > 0 && !handler.declaredParams.has(paramKey)) {
          throw new HookRunnerError(
            `command "${input.commandName}" (${handler.pluginName}) does not declare parameter "${paramKey}".`,
            ExitCode.Usage,
          );
        }
      }

      let handled = false;
      const syntheticCommand = {
        actionName: input.commandName,
        setHandled() {
          handled = true;
        },
        getCustomParametersByLongName(longName: string) {
          if (handler.declaredParams.size > 0 && !handler.declaredParams.has(longName)) {
            throw new Error(
              `The command "${input.commandName}" does not have a custom parameter with long name "${longName}".`,
            );
          }
          const kind = handler.declaredParams.get(longName);
          return buildParameterAdapter(longName, kind, input.parameters[longName]);
        },
      };

      const savedExitCode = process.exitCode;
      process.exitCode = 0;
      let stepExitCode = 0;
      try {
        await handler.tap(syntheticCommand);
        const afterCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
        stepExitCode = afterCode;
      } catch (error) {
        if (isAlreadyReportedError(error)) {
          const code = typeof process.exitCode === 'number' ? process.exitCode : 1;
          stepExitCode = code !== 0 ? code : 1;
        } else {
          const msg = error instanceof Error ? error.message : String(error);
          handler.lines.push(msg);
          stepExitCode = 1;
        }
      } finally {
        process.exitCode = savedExitCode;
      }

      if (!handled) {
        throw new HookRunnerError(
          `plugin "${handler.pluginName}" did not call setHandled() for "${input.commandName}".`,
          ExitCode.StepFailed,
        );
      }

      const output = handler.lines.join('\n');
      const lastLine = handler.lines.at(-1);
      const detail =
        stepExitCode === 0
          ? (lastLine ?? `${input.commandName} passed`)
          : (lastLine ?? `${input.commandName} exited ${stepExitCode}`);

      return {
        exitCode: stepExitCode,
        detail,
        output,
      };
    } finally {
      release();
    }
  }

  private resolveCommandHandler(
    commandName: string,
    expectedPluginName?: string,
  ): LoadedCommandHandler {
    const cached = this.handlersByCommand.get(commandName);
    if (cached !== undefined) {
      if (expectedPluginName !== undefined && cached.pluginName !== expectedPluginName) {
        throw new HookRunnerError(
          `command "${commandName}" is handled by "${cached.pluginName}", not "${expectedPluginName}".`,
          ExitCode.Usage,
        );
      }
      return cached;
    }

    const pre = this.preRegisteredHandlers?.get(commandName);
    if (pre !== undefined) {
      const loaded: LoadedCommandHandler = {
        pluginName: pre.pluginName ?? 'in-memory-plugin',
        tap: pre.tap,
        declaredParams: pre.declaredParams ?? new Map(),
        lines: pre.lines ?? [],
      };
      this.handlersByCommand.set(commandName, loaded);
      return loaded;
    }

    const repoRoot = this.rushConfiguration.rushJsonFolder;
    const rushConfigDir =
      this.rushConfiguration.commonRushConfigFolder ??
      path.join(repoRoot, 'common', 'config', 'rush');
    const rushPluginsFile = path.join(rushConfigDir, 'rush-plugins.json');
    if (!fs.existsSync(rushPluginsFile)) {
      throw new HookRunnerError(
        `Cannot resolve globalPlugin command "${commandName}": ${rushPluginsFile} does not exist.`,
        ExitCode.Usage,
      );
    }

    const rushPluginsJson = parseJsonc<RushPluginsConfigJson>(
      fs.readFileSync(rushPluginsFile, 'utf8'),
    );
    for (const registration of rushPluginsJson.plugins ?? []) {
      if (expectedPluginName !== undefined && registration.pluginName !== expectedPluginName) {
        continue;
      }
      const packageFolder = path.join(
        repoRoot,
        'common',
        'autoinstallers',
        registration.autoinstallerName,
        'node_modules',
        registration.packageName,
      );
      const manifestPath = path.join(packageFolder, 'rush-plugin-manifest.json');
      if (!fs.existsSync(manifestPath)) continue;

      const manifest = parseJsonc<PluginManifestJson>(fs.readFileSync(manifestPath, 'utf8'));
      const entry = manifest.plugins.find((item) => item.pluginName === registration.pluginName);
      if (!entry?.entryPoint || !entry.associatedCommands?.includes(commandName)) continue;

      let parameters: readonly CommandLineParameterSpec[] = [];
      if (entry.commandLineJsonFilePath) {
        const cliPath = path.join(packageFolder, entry.commandLineJsonFilePath);
        if (fs.existsSync(cliPath)) {
          const cliSpec = parseJsonc<CommandLineSpecJson>(fs.readFileSync(cliPath, 'utf8'));
          parameters = cliSpec.parameters ?? [];
        }
      }

      const optionsDir =
        this.rushConfiguration.rushPluginOptionsFolder ??
        path.join(repoRoot, 'common', 'config', 'rush-plugins');
      const optionsPath = path.join(optionsDir, `${registration.pluginName}.json`);
      const pluginOptions = fs.existsSync(optionsPath)
        ? parseJsonc<unknown>(fs.readFileSync(optionsPath, 'utf8'))
        : {};

      const resolvedEntry = path.join(packageFolder, entry.entryPoint);
      const loadedModule = this.requireFn(resolvedEntry) as
        | PluginConstructor
        | { default: PluginConstructor };
      const Ctor = typeof loadedModule === 'function' ? loadedModule : loadedModule.default;
      const instance = new Ctor(pluginOptions);

      const lines: string[] = [];
      const tapped = new Map<string, HookTap>();
      const sessionFacade = {
        hooks: {
          initialize: { tap: () => {}, tapPromise: () => {} },
          runAnyGlobalCustomCommand: { tap: () => {}, tapPromise: () => {} },
          runAnyPhasedCommand: { tap: () => {}, tapPromise: () => {} },
          beforeInstall: { tap: () => {}, tapPromise: () => {} },
          afterInstall: { tap: () => {}, tapPromise: () => {} },
          flushTelemetry: { tap: () => {}, tapPromise: () => {} },
          runPhasedCommand: {
            for: () => ({ tap: () => {}, tapPromise: () => {} }),
          },
          runGlobalCustomCommand: {
            for: (cmdName: string) => ({
              tapPromise: (_tapName: string, fn: HookTap) => {
                tapped.set(cmdName, fn);
              },
              tap: (_tapName: string, fn: (cmd: unknown) => void) => {
                tapped.set(cmdName, async (cmd: unknown) => fn(cmd));
              },
            }),
          },
        },
        getLogger: () => ({
          terminal: {
            writeLine: (line: string) => lines.push(line),
            writeErrorLine: (line: string) => lines.push(line),
            writeWarningLine: (line: string) => lines.push(line),
            writeVerboseLine: () => {},
            writeDebugLine: () => {},
          },
        }),
      };

      instance.apply(sessionFacade, this.rushConfiguration);
      for (const [cmdName, tap] of tapped.entries()) {
        const declaredParams = new Map<string, CommandLineParameterSpec['parameterKind']>();
        for (const param of parameters) {
          if (!param.associatedCommands || param.associatedCommands.includes(cmdName)) {
            declaredParams.set(param.longName, param.parameterKind);
          }
        }
        this.handlersByCommand.set(cmdName, {
          pluginName: registration.pluginName,
          tap,
          declaredParams,
          lines,
        });
      }

      const matched = this.handlersByCommand.get(commandName);
      if (matched !== undefined) return matched;
    }

    throw new HookRunnerError(
      `No registered Rush globalPlugin command "${commandName}" found in ${rushPluginsFile}. ` +
        'Ensure the plugin is installed in its autoinstaller and listed in rush-plugins.json.',
      ExitCode.Usage,
    );
  }
}
