import { AlreadyReportedError } from './alreadyReportedError.js';
import {
  ExitCode,
  OPTIONS_FILE,
  runOperationPriorityCommand,
  type RushProjectLike,
} from './cli.js';
import {
  readOptions,
  type MinParallelismOption,
  type OperationPriorityOptions,
} from './options.js';
import {
  planIterationPriorities,
  restoreWeights,
  type AppliedPriority,
  type ExecutionRecordLike,
  type SkippedPhase,
} from './priority.js';

export { AlreadyReportedError, ALREADY_REPORTED_ERROR_UUID } from './alreadyReportedError.js';
export {
  explainPriorities,
  generateConfigFromTelemetry,
  loadWorkspaceModel,
  runOperationPriorityCommand,
  validatePriorityConfig,
  type BottleneckChain,
  type CommandIo,
  type ExplainedChainOperation,
  type ExplainInput,
  type ExplainOutcome,
  type ExplainReport,
  type GenerateTelemetryInput,
  type GenerateTelemetryOutcome,
  type PhaseDefinition,
  type RunCliInput,
  type RushProjectLike,
  type ValidateReport,
  type ValidationIssue,
  type ValidationIssueCode,
  type WorkspaceConfigurationLike,
} from './cli.js';
export {
  minParallelismForPhase,
  readOptions,
  resolveCobuildJitter,
  type CobuildJitterOption,
  type CobuildJitterOptions,
  type MinParallelismByPhase,
  type MinParallelismOption,
  type OperationPriorityOptions,
  type OptionsResult,
  type SlotWeightsByPhase,
} from './options.js';
export {
  applyPriorities,
  computeCobuildJitter,
  fnv1a,
  planIterationPriorities,
  restoreWeights,
  type AppliedPriority,
  type ApplyPrioritiesOptions,
  type ExecutionRecordLike,
  type PlannedPriorities,
  type PrioritiesByPhase,
  type RestoreResult,
  type RestoreWeightsOptions,
  type SkippedPhase,
} from './priority.js';

const HOOK_NAME = 'RushOperationPriorityPlugin';
const COMMAND_NAME = 'operation-priority';
const LOG_PREFIX = '[operation-priority]';
// After Rush's built-in taps on the graph hooks, which register at the default stage (0).
const STAGE = 1000;
// The first Rush release that passes all of src/rushLibContract.test.ts (see the README).
const FIRST_SUPPORTED_RUSH = '5.181.0';
const UNKNOWN_VERSION = '(unknown)';

// Structural views of the rush-sdk types this plugin touches. The package keeps zero runtime
// dependencies, so it does not import @rushstack/rush-sdk; the contract test pins the shapes.
interface Terminal {
  writeLine(line: string): void;
  writeWarningLine(line: string): void;
  writeErrorLine?(line: string): void;
}
interface SyncHook<A extends unknown[]> {
  tap(options: { name: string; stage?: number } | string, fn: (...args: A) => void): void;
}
interface AsyncHook<A extends unknown[]> {
  tapPromise(
    options: { name: string; stage?: number } | string,
    fn: (...args: A) => Promise<unknown>,
  ): void;
}
interface ConfigureIterationOptions {
  readonly startedOperations?: unknown;
}
// Optional: Rush 5.177.2 and older have none of these hooks (they predate the operation graph).
interface OperationGraph {
  readonly parallelism?: number;
  readonly hooks: {
    readonly configureIteration?: SyncHook<
      [ReadonlyMap<unknown, ExecutionRecordLike>, unknown, ConfigureIterationOptions | undefined]
    >;
    readonly beforeExecuteIterationAsync?: AsyncHook<unknown[]>;
  };
}
interface CreateOperationsContext {
  /** The phases the command runs: `rush build` selects `_phase:build`, `rush test` adds `_phase:test`. */
  readonly phaseSelection?: ReadonlySet<{ readonly name: string }>;
  readonly parallelism?: unknown;
}
type CreateOperationsHook = AsyncHook<[Set<unknown>, CreateOperationsContext | undefined]>;
interface PhasedCommand {
  readonly hooks: {
    readonly onGraphCreatedAsync?: AsyncHook<[OperationGraph, CreateOperationsContext | undefined]>;
    // The same hook under two names: `createOperations` up to Rush 5.177.2, then
    // `createOperationsAsync`. Rush calls it after runAnyPhasedCommand, with the selected phases.
    readonly createOperationsAsync?: CreateOperationsHook;
    readonly createOperations?: CreateOperationsHook;
  };
}
interface ParameterLike {
  readonly value?: unknown;
  readonly values?: readonly string[];
}
export interface GlobalCommandLike {
  setHandled(): void;
  getCustomParametersByLongName(longName: string): ParameterLike;
}
export interface RushSessionLike {
  getLogger(name: string): { terminal: Terminal };
  readonly hooks: {
    readonly runAnyPhasedCommand: AsyncHook<[PhasedCommand]>;
    readonly runGlobalCustomCommand?: {
      for(commandName: string): AsyncHook<[GlobalCommandLike]>;
    };
  };
}
export interface RushConfigurationLike {
  readonly rushJsonFolder?: string;
  readonly commonRushConfigFolder?: string;
  readonly rushConfigurationJson?: { readonly rushVersion?: string } | undefined;
  readonly projects?: ReadonlyArray<RushProjectLike>;
}

type Decision =
  | {
      readonly off: string;
      readonly options?: undefined;
      /**
       * Set when the options are valid and only the Rush version is not listed: the plugin is off
       * on purpose, so it says so only in commands that run one of these phases. Unset for an
       * options problem, which every phased command reports.
       */
      readonly onlyForPhases?: ReadonlySet<string>;
    }
  | { readonly off?: undefined; readonly options: OperationPriorityOptions };

/** Reads the options and the Rush version once, in apply(): either active options, or why it is off. */
function decide(rawOptions: unknown, rushVersion: string): Decision {
  const read = readOptions(rawOptions);
  if (!read.ok) return { off: `${OPTIONS_FILE} is not valid: ${read.problems.join('; ')}.` };
  if (Object.keys(read.options).length === 0) {
    return { off: `no options. Add supportedRushVersions and priorities to ${OPTIONS_FILE}.` };
  }
  const { priorities = {}, slotWeights = {}, supportedRushVersions = [] } = read.options;
  if (!supportedRushVersions.includes(rushVersion)) {
    // An empty list, or a Rush version this plugin could not read, is a setup problem: loud.
    const deliberate = supportedRushVersions.length > 0 && rushVersion !== UNKNOWN_VERSION;
    return {
      off:
        `verified for Rush ${supportedRushVersions.join(', ') || '(none)'}, ` +
        `this repo runs ${rushVersion}. Run this plugin's contract tests against the new version, ` +
        `then add it to supportedRushVersions in ${OPTIONS_FILE}.`,
      onlyForPhases: deliberate
        ? new Set([...Object.keys(priorities), ...Object.keys(slotWeights)])
        : undefined,
    };
  }
  return { options: read.options };
}

/**
 * Whether the command runs a phase in `phases`. A context without a phase selection counts as
 * yes, so a Rush release that changed the hook says the plugin is off rather than hiding it.
 */
function runsAnyPhase(
  context: CreateOperationsContext | undefined,
  phases: ReadonlySet<string>,
): boolean {
  const selection = context?.phaseSelection;
  if (!selection) return true;
  for (const phase of selection) if (phases.has(phase.name)) return true;
  return false;
}

function resolveGraphParallelism(
  graph: OperationGraph,
  context: CreateOperationsContext | undefined,
): number | undefined {
  if (typeof graph.parallelism === 'number' && Number.isFinite(graph.parallelism)) {
    return graph.parallelism;
  }
  if (typeof context?.parallelism === 'number' && Number.isFinite(context.parallelism)) {
    return context.parallelism;
  }
  return undefined;
}

function formatSkippedMessage(
  skippedPhases: readonly SkippedPhase[],
  maxParallelism: number | undefined,
  minParallelism: MinParallelismOption | undefined,
): string | undefined {
  if (skippedPhases.length === 0 || maxParallelism === undefined) return undefined;
  if (typeof minParallelism === 'number') {
    return `${LOG_PREFIX} Skipped: parallelism ${maxParallelism} is below minParallelism ${minParallelism}.`;
  }
  const detail = skippedPhases
    .map((entry) => `${entry.phase} (minParallelism ${entry.minParallelism})`)
    .join(', ');
  return `${LOG_PREFIX} Skipped: parallelism ${maxParallelism} is below threshold for ${detail}.`;
}

/**
 * Rush plugin: starts the longest operations first, budgets execution concurrency slots via
 * `slotWeights`, auto-gates below `minParallelism`, supports deterministic cobuild tie-breaking,
 * and contributes the `rush operation-priority` diagnostics command.
 */
export default class RushOperationPriorityPlugin {
  readonly pluginName = 'rush-operation-priority-plugin';
  /** What Rush passed: the options file's parsed content, unchecked, or `{}` when it is missing. */
  readonly #rawOptions: unknown;
  readonly #env: Readonly<Record<string, string | undefined>>;

  constructor(
    options?: OperationPriorityOptions,
    env: Readonly<Record<string, string | undefined>> = process.env,
  ) {
    this.#rawOptions = options;
    this.#env = env;
  }

  apply(rushSession: RushSessionLike, rushConfiguration: RushConfigurationLike): void {
    const { terminal } = rushSession.getLogger(this.pluginName);

    // Register `rush operation-priority` globalPlugin command regardless of phased-command off state,
    // so `--validate`, `--from-telemetry`, and `--explain` work even before the plugin is enabled.
    rushSession.hooks.runGlobalCustomCommand
      ?.for(COMMAND_NAME)
      .tapPromise(this.pluginName, async (command) => {
        command.setHandled();
        const readSafe = (longName: string): ParameterLike | undefined => {
          try {
            return command.getCustomParametersByLongName(longName);
          } catch {
            return undefined;
          }
        };
        const readFlag = (longName: string): boolean => readSafe(longName)?.value === true;
        const readString = (longName: string): string | undefined => {
          const val = readSafe(longName)?.value;
          return typeof val === 'string' ? val : undefined;
        };
        const readStringList = (longName: string): readonly string[] | undefined => {
          const param = readSafe(longName);
          if (Array.isArray(param?.values) && param.values.length > 0) return param.values;
          if (Array.isArray(param?.value) && param.value.length > 0) {
            return param.value.filter((item): item is string => typeof item === 'string');
          }
          return undefined;
        };

        const exitCode = runOperationPriorityCommand({
          validate: readFlag('--validate'),
          fromTelemetry: readString('--from-telemetry'),
          minSeconds: readString('--min-seconds'),
          explain: readFlag('--explain'),
          command: readString('--command'),
          phases: readStringList('--phase'),
          parallelism: readString('--parallelism'),
          top: readString('--top'),
          json: readFlag('--json'),
          jsonFile: readString('--json-file'),
          rawOptions: this.#rawOptions,
          rushConfiguration,
          invokedFolder: process.cwd(),
          env: this.#env,
          io: {
            out: (line) => terminal.writeLine(line),
            err: (line) =>
              terminal.writeErrorLine
                ? terminal.writeErrorLine(line)
                : terminal.writeWarningLine(line),
          },
        });
        if (exitCode !== ExitCode.Ok) {
          process.exitCode = exitCode;
          throw new AlreadyReportedError();
        }
        return undefined;
      });

    // rushVersion in rush.json is the version the checked-in installer runs.
    const rushVersion = rushConfiguration.rushConfigurationJson?.rushVersion ?? UNKNOWN_VERSION;
    const decision = decide(this.#rawOptions, rushVersion);
    if (decision.off !== undefined) {
      // Rush loads this plugin for every command, but only phased commands are scheduled, so only
      // they say why it is off. `rush install`, `rush list` and other plugins' commands stay quiet.
      const warning = `${LOG_PREFIX} Off: ${decision.off}`;
      const { onlyForPhases } = decision;
      rushSession.hooks.runAnyPhasedCommand.tapPromise(HOOK_NAME, async (command) => {
        const createOperations =
          command.hooks.createOperationsAsync ?? command.hooks.createOperations;
        if (!onlyForPhases || !createOperations) {
          terminal.writeWarningLine(warning);
          return;
        }
        // Off on purpose: only a command that runs a prioritized phase (`rush test`, say) says so,
        // once, and `rush build` stays quiet. In watch mode Rush 5.177.2 and older call this hook
        // again for each change, so the warning is not repeated.
        let warned = false;
        createOperations.tapPromise(HOOK_NAME, async (operations, context) => {
          if (!warned && runsAnyPhase(context, onlyForPhases)) {
            warned = true;
            terminal.writeWarningLine(warning);
          }
          return operations;
        });
      });
      return;
    }
    const { priorities, slotWeights, minParallelism, cobuildJitter } = decision.options;

    // Listed, but too old to have the hooks: say so rather than fail the command.
    const noHook = (hook: string): void =>
      terminal.writeWarningLine(
        `${LOG_PREFIX} Off: Rush ${rushVersion} has no ${hook} hook, which this plugin needs. ` +
          `It supports Rush ${FIRST_SUPPORTED_RUSH} and later.`,
      );

    rushSession.hooks.runAnyPhasedCommand.tapPromise(HOOK_NAME, async (command) => {
      const { onGraphCreatedAsync } = command.hooks;
      if (!onGraphCreatedAsync) {
        noHook('onGraphCreatedAsync');
        return;
      }
      onGraphCreatedAsync.tapPromise(HOOK_NAME, async (graph, graphContext) => {
        const { configureIteration, beforeExecuteIterationAsync } = graph.hooks;
        if (!configureIteration || !beforeExecuteIterationAsync) {
          noHook(configureIteration ? 'beforeExecuteIterationAsync' : 'configureIteration');
          return;
        }
        // One iteration's prioritized records. Rush builds new records for every iteration.
        let applied = new Map<ExecutionRecordLike, AppliedPriority>();
        let skippedPhases: readonly SkippedPhase[] = [];
        let iterationParallelism: number | undefined;

        // Rush passes the iteration's execution records here, before it builds the queue.
        configureIteration.tap(
          { name: HOOK_NAME, stage: STAGE },
          (records, _lastStates, options) => {
            // Extending an iteration that is already dispatching: its queue is sorted already.
            if (options?.startedOperations) return;
            iterationParallelism = resolveGraphParallelism(graph, graphContext);
            const planned = planIterationPriorities(records.values(), priorities, {
              slotWeights,
              minParallelism,
              maxParallelism: iterationParallelism,
              cobuildJitter,
              env: this.#env,
            });
            applied = planned.applied;
            skippedPhases = planned.skippedPhases;
          },
        );

        // The queue is sorted by now and nothing has been dispatched yet.
        beforeExecuteIterationAsync.tapPromise({ name: HOOK_NAME, stage: STAGE }, async () => {
          const maxParallelism =
            resolveGraphParallelism(graph, graphContext) ?? iterationParallelism;
          const skippedMessage = formatSkippedMessage(
            skippedPhases,
            maxParallelism,
            minParallelism,
          );
          if (skippedMessage) terminal.writeLine(skippedMessage);
          skippedPhases = [];

          const { ordered, unordered } = restoreWeights(applied, {
            maxParallelism,
            slotWeights,
          });
          applied = new Map();
          if (ordered.length > 0) {
            const shown = ordered.slice(0, 3).join(', ');
            const more = ordered.length > 3 ? ` and ${ordered.length - 3} more` : '';
            terminal.writeLine(`${LOG_PREFIX} Longest first: ${shown}${more}`);
          }
          if (unordered.length > 0) {
            terminal.writeWarningLine(
              `${LOG_PREFIX} Rush ${rushVersion} did not order ${unordered.length} prioritized ` +
                `operation(s) (${unordered.slice(0, 3).join(', ')}): the hook order this plugin ` +
                'relies on may have changed. Concurrency weights are restored either way.',
            );
          }
          return undefined;
        });
      });
    });
  }
}
