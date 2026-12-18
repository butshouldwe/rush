import {
  annotateOperationResults,
  collectCacheKeys,
  messageOf,
  type BuildCacheConfigurationLike,
  type CacheKey,
  type ExecutionRecordLike,
  type OperationLike,
  type TelemetryDataLike,
} from './cacheKeys.js';
import { readOptions, type CacheKeyOptions } from './options.js';

export { annotateOperationResults, collectCacheKeys } from './cacheKeys.js';
export type {
  AnnotateResult,
  BuildCacheConfigurationLike,
  CacheKey,
  CollectResult,
  ExecutionRecordLike,
  OperationLike,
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
const UNKNOWN_VERSION = '(unknown)';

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
}
interface PhasedCommand {
  readonly hooks: {
    readonly onGraphCreatedAsync?: AsyncHook<[OperationGraph, OperationGraphContext | undefined]>;
  };
}
export interface RushSessionLike {
  getLogger(name: string): { terminal: Terminal };
  readonly hooks: { readonly runAnyPhasedCommand: AsyncHook<[PhasedCommand]> };
}
export interface RushConfigurationLike {
  readonly rushConfigurationJson?: { readonly rushVersion?: string } | undefined;
}

/** Reads the options and the Rush version once, in apply(): `undefined` when on, else why off. */
function whyOff(rawOptions: unknown, rushVersion: string): string | undefined {
  const read = readOptions(rawOptions);
  if (!read.ok) return `${OPTIONS_FILE} is not valid: ${read.problems.join('; ')}.`;
  const { supportedRushVersions = [] } = read.options;
  if (supportedRushVersions.length === 0) {
    return `no supportedRushVersions. List the Rush versions it is verified for in ${OPTIONS_FILE}.`;
  }
  if (!supportedRushVersions.includes(rushVersion)) {
    return (
      `verified for Rush ${supportedRushVersions.join(', ')}, this repo runs ${rushVersion}. ` +
      `Run this plugin's contract tests against the new version, then add it to ` +
      `supportedRushVersions in ${OPTIONS_FILE}.`
    );
  }
  return undefined;
}

/**
 * Rush plugin: adds each operation's state hash, and its build cache entry ID when the build cache
 * is on, to the operation results of the telemetry entry Rush writes for a phased command.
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
    const off = whyOff(this.#rawOptions, rushVersion);
    if (off !== undefined) {
      // Rush loads this plugin for every command, but only phased commands write operation
      // results, so only they say why it is off. `rush install` and `rush list` stay quiet.
      rushSession.hooks.runAnyPhasedCommand.tapPromise(HOOK_NAME, async () => {
        terminal.writeWarningLine(`${LOG_PREFIX} Off: ${off}`);
      });
      return;
    }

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
            let keys = new Map<string, CacheKey>();

            // Rush has read every record's state hash by now, so reading it again costs nothing.
            // Every record is here, blocked ones included, which afterExecuteOperationAsync misses.
            configureIteration.tap(
              { name: HOOK_NAME, stage: STAGE },
              (records, _lastStates, options) => {
                safely('Reading state hashes', () => {
                  // A new iteration has new records; extending one adds records to it.
                  if (!options?.startedOperations) keys = new Map();
                  const result = collectCacheKeys(records, buildCache, keys);
                  if (result.hashFailures > 0 || result.idFailures > 0) {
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
                const { missing } = annotateOperationResults(data, keys);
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
