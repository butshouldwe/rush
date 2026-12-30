import {
  annotateOperationResults,
  collectCacheKeys,
  messageOf,
  type BuildCacheConfigurationLike,
  type CacheKey,
  type ExecutionRecordLike,
  type InputsSnapshotLike,
  type OperationLike,
  type ProjectConfigurationLike,
  type ProjectLike,
  type RushProjectConfigurationConstructorLike,
  type TelemetryDataLike,
} from './cacheKeys.js';
import { readOptions, type CacheKeyOptions } from './options.js';

export { annotateOperationResults, collectCacheKeys } from './cacheKeys.js';
export type {
  AnnotateResult,
  BuildCacheConfigurationLike,
  CacheKey,
  CollectOptions,
  CollectResult,
  ExecutionRecordLike,
  InputsSnapshotLike,
  OperationLike,
  OperationSettingsLike,
  ProjectConfigurationLike,
  ProjectLike,
  TelemetryDataLike,
} from './cacheKeys.js';
export { readOptions } from './options.js';
export type { CacheKeyOptions, OptionsResult } from './options.js';

const HOOK_NAME = 'RushCacheKeyPlugin';
const LOG_PREFIX = '[cache-key]';
const OPTIONS_FILE = 'common/config/rush-plugins/rush-cache-key-plugin.json';
// After Rush's built-in taps on the graph hooks, which register at the default stage (0).
const STAGE = 1000;
// The first Rush release that passes all of src/rushLibContract.test.ts (see the README).
const FIRST_SUPPORTED_RUSH = '5.181.0';
const OUTPUTLESS_WITHOUT_PROJECT_CONFIG_RUSH = '5.183.0';
const UNKNOWN_VERSION = '(unknown)';

// Rush initializes this handoff before loading a plugin; the rush-sdk shim uses
// it to obtain the active host. Treat it as optional, not as a new dependency.
function getHostCacheDisabledReason(): RushProjectConfigurationConstructorLike['getCacheDisabledReasonForProject'] {
  const ctor = (
    globalThis as {
      ___rush___rushLibModule?: {
        RushProjectConfiguration?: RushProjectConfigurationConstructorLike;
      };
    }
    // eslint-disable-next-line no-underscore-dangle -- The Rush SDK host handoff has this exact name.
  ).___rush___rushLibModule?.RushProjectConfiguration;
  return typeof ctor?.getCacheDisabledReasonForProject === 'function'
    ? ctor.getCacheDisabledReasonForProject.bind(ctor)
    : undefined;
}

function versionAtLeast(version: string, floor: string): boolean {
  const mA = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  const mB = /^(\d+)\.(\d+)\.(\d+)/.exec(floor);
  if (!mA || !mB) return false;
  for (let i = 1; i <= 3; i++) {
    const a = Number(mA[i]);
    const b = Number(mB[i]);
    if (a !== b) return a > b;
  }
  return true;
}

// Structural views of the rush-sdk types this plugin touches. The package keeps zero runtime
// dependencies, so it does not import @rushstack/rush-sdk; the contract test pins the shapes.
interface Terminal {
  writeWarningLine(line: string): void;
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
  readonly inputsSnapshot?: InputsSnapshotLike | undefined;
}
// Optional: a Rush release that moves either hook turns the plugin off with a warning.
interface OperationGraph {
  readonly hooks: {
    readonly configureIteration?: SyncHook<
      [
        ReadonlyMap<OperationLike, ExecutionRecordLike>,
        unknown,
        ConfigureIterationOptions | undefined,
      ]
    >;
    readonly beforeLog?: SyncHook<[TelemetryDataLike]>;
  };
}
interface OperationGraphContext {
  /** Set when the build cache is configured for the repository. */
  readonly buildCacheConfiguration?: BuildCacheConfigurationLike | undefined;
  /** Loaded `rush-project.json` configurations for selected projects. */
  readonly projectConfigurations?: ReadonlyMap<ProjectLike, ProjectConfigurationLike> | undefined;
}
interface CreateOperationsContext {
  /** The phases the command runs: `rush build` selects `_phase:build`, `rush test` adds `_phase:test`. */
  readonly phaseSelection?: ReadonlySet<{ readonly name: string }>;
}
type CreateOperationsHook = AsyncHook<[Set<unknown>, CreateOperationsContext | undefined]>;
interface PhasedCommand {
  readonly hooks: {
    readonly onGraphCreatedAsync?: AsyncHook<[OperationGraph, OperationGraphContext | undefined]>;
    // The same hook under two names: `createOperations` up to Rush 5.177.2, then
    // `createOperationsAsync`. Rush calls it after runAnyPhasedCommand, with the selected phases.
    readonly createOperationsAsync?: CreateOperationsHook;
    readonly createOperations?: CreateOperationsHook;
  };
}
export interface RushSessionLike {
  getLogger(name: string): { terminal: Terminal };
  readonly hooks: { readonly runAnyPhasedCommand: AsyncHook<[PhasedCommand]> };
}
export interface RushConfigurationLike {
  readonly rushConfigurationJson?: { readonly rushVersion?: string } | undefined;
}

type Decision =
  | {
      readonly off: string;
      readonly phases?: undefined;
      /**
       * Set when the options are valid, `phases` scopes the plugin to specific phases, and only
       * the Rush version is not listed: the plugin is off on purpose, so it says so only in
       * commands that run one of these phases (matching `rush-operation-priority-plugin`). Unset
       * when all phases are in scope or for an options/setup problem, which every phased command
       * reports.
       */
      readonly onlyForPhases?: ReadonlySet<string>;
    }
  | { readonly off?: undefined; readonly phases: ReadonlySet<string> | undefined };

/** Reads the options and the Rush version once, in apply(): either the phase scope, or why off. */
function decide(rawOptions: unknown, rushVersion: string): Decision {
  const read = readOptions(rawOptions);
  if (!read.ok) return { off: `${OPTIONS_FILE} is not valid: ${read.problems.join('; ')}.` };
  const { supportedRushVersions = [], phases } = read.options;
  if (supportedRushVersions.length === 0) {
    return {
      off: `no supportedRushVersions. List the Rush versions it is verified for in ${OPTIONS_FILE}.`,
    };
  }
  const phaseSet = phases === undefined ? undefined : new Set(phases);
  if (!supportedRushVersions.includes(rushVersion)) {
    const deliberate = rushVersion !== UNKNOWN_VERSION;
    return {
      off:
        `verified for Rush ${supportedRushVersions.join(', ')}, this repo runs ${rushVersion}. ` +
        `Run this plugin's contract tests against the new version, then add it to ` +
        `supportedRushVersions in ${OPTIONS_FILE}.`,
      onlyForPhases: deliberate ? phaseSet : undefined,
    };
  }
  return { phases: phaseSet };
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

/**
 * Rush plugin: adds each operation's state hash, and its build cache entry ID and cacheability
 * posture (`cacheable` / `cacheDisabled`) when the build cache is on, to the operation results of
 * the telemetry entry Rush writes for a phased command.
 *
 * It never fails a command. Rush fails an iteration when a `configureIteration` or `beforeLog` tap
 * throws, so every tap body runs inside a guard that turns an error into one warning per command.
 */
export default class RushCacheKeyPlugin {
  readonly pluginName = 'rush-cache-key-plugin';
  /** What Rush passed: the options file's parsed content, unchecked, or `{}` when it is missing. */
  readonly #rawOptions: unknown;

  constructor(options?: CacheKeyOptions) {
    this.#rawOptions = options;
  }

  apply(rushSession: RushSessionLike, rushConfiguration: RushConfigurationLike): void {
    const { terminal } = rushSession.getLogger(this.pluginName);
    // rushVersion in rush.json is the version the checked-in installer runs.
    const rushVersion = rushConfiguration.rushConfigurationJson?.rushVersion ?? UNKNOWN_VERSION;
    const decision = decide(this.#rawOptions, rushVersion);
    if (decision.off !== undefined) {
      // Rush loads this plugin for every command, but only phased commands write operation
      // results, so only they say why it is off. `rush install` and `rush list` stay quiet.
      const warning = `${LOG_PREFIX} Off: ${decision.off}`;
      const { onlyForPhases } = decision;
      rushSession.hooks.runAnyPhasedCommand.tapPromise(HOOK_NAME, async (command) => {
        const createOperations =
          command.hooks.createOperationsAsync ?? command.hooks.createOperations;
        if (!onlyForPhases || !createOperations) {
          terminal.writeWarningLine(warning);
          return;
        }
        // Off on purpose and scoped to `phases`: only a command that runs one of those phases says
        // so, once, and other phased commands stay quiet. In watch mode Rush 5.177.2 and older call
        // this hook again for each change, so the warning is not repeated.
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
    const { phases } = decision;

    rushSession.hooks.runAnyPhasedCommand.tapPromise(HOOK_NAME, async (command) => {
      // At most one warning per command: in watch mode a problem would repeat on every iteration.
      let warned = false;
      const warnOnce = (text: string): void => {
        if (warned) return;
        warned = true;
        terminal.writeWarningLine(`${LOG_PREFIX} ${text}`);
      };
      const safely = (step: string, fn: () => void): void => {
        try {
          fn();
        } catch (error) {
          warnOnce(
            `${step} failed, so this command's telemetry may carry no cache keys: ` +
              `${messageOf(error)}`,
          );
        }
      };
      const noHook = (hook: string): void =>
        warnOnce(
          `Off: Rush ${rushVersion} has no ${hook} hook, which this plugin needs. ` +
            `It supports Rush ${FIRST_SUPPORTED_RUSH} and later.`,
        );

      safely('Setting up', () => {
        const { onGraphCreatedAsync } = command.hooks;
        if (!onGraphCreatedAsync) {
          noHook('onGraphCreatedAsync');
          return;
        }
        onGraphCreatedAsync.tapPromise(HOOK_NAME, async (graph, context) => {
          safely('Setting up', () => {
            const { configureIteration, beforeLog } = graph.hooks;
            if (!configureIteration || !beforeLog) {
              noHook(configureIteration ? 'beforeLog' : 'configureIteration');
              return;
            }
            const buildCache = context?.buildCacheConfiguration;
            const projectConfigurations = context?.projectConfigurations;
            const allowOutputlessWithoutProjectConfig = versionAtLeast(
              rushVersion,
              OUTPUTLESS_WITHOUT_PROJECT_CONFIG_RUSH,
            );
            const getCacheDisabledReasonForProject = allowOutputlessWithoutProjectConfig
              ? getHostCacheDisabledReason()
              : undefined;
            let keys = new Map<string, CacheKey>();
            let skippedByPhase = new Set<string>();

            // Rush has read every record's state hash by now, so reading it again costs nothing.
            // Every record is here, blocked ones included, which afterExecuteOperationAsync misses.
            configureIteration.tap(
              { name: HOOK_NAME, stage: STAGE },
              (records, _lastStates, options) => {
                safely('Reading state hashes', () => {
                  // A new iteration has new records; extending one adds records to it.
                  if (!options?.startedOperations) {
                    keys = new Map();
                    skippedByPhase = new Set();
                  }
                  const result = collectCacheKeys(records, buildCache, keys, {
                    phases,
                    projectConfigurations,
                    inputsSnapshot: options?.inputsSnapshot,
                    allowOutputlessWithoutProjectConfig,
                    getCacheDisabledReasonForProject,
                    skippedByPhase,
                  });
                  if (
                    result.hashFailures > 0 ||
                    result.idFailures > 0 ||
                    (result.statusFailures ?? 0) > 0
                  ) {
                    warnOnce(
                      `Could not read the state hash of ${result.hashFailures} and the cache ` +
                        `entry ID of ${result.idFailures} operation(s): ${result.firstError}. ` +
                        `Their telemetry records carry no cache key; the rest do.`,
                    );
                  }
                });
              },
            );

            // Rush writes the entry after these taps return, so the keys land in its records.
            beforeLog.tap({ name: HOOK_NAME, stage: STAGE }, (data) => {
              safely('Adding cache keys to telemetry', () => {
                const { missing } = annotateOperationResults(data, keys, skippedByPhase);
                if (missing > 0) {
                  warnOnce(
                    `${missing} operation(s) in Rush ${rushVersion}'s telemetry entry were not ` +
                      'in configureIteration, so they carry no cache key: the hook order this ' +
                      'plugin relies on may have changed.',
                  );
                }
              });
            });
          });
        });
      });
    });
  }
}
