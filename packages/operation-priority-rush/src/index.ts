import {
  applyPriorities,
  restoreWeights,
  type AppliedPriority,
  type ExecutionRecordLike,
  type PrioritiesByPhase,
} from './priority.js';

export { applyPriorities, restoreWeights } from './priority.js';
export type { AppliedPriority, ExecutionRecordLike, PrioritiesByPhase } from './priority.js';

const HOOK_NAME = 'OperationPriorityRushPlugin';
const LOG_PREFIX = '[operation-priority]';
const OPTIONS_FILE = 'common/config/rush-plugins/operation-priority-rush-plugin.json';
// After Rush's built-in taps on the graph hooks, which register at the default stage (0).
const STAGE = 1000;

/** Options read from `common/config/rush-plugins/operation-priority-rush-plugin.json`. */
export interface OperationPriorityOptions {
  /** Rush versions this plugin has been verified against. On any other version it stays off. */
  readonly supportedRushVersions?: readonly string[];
  /** Where the durations came from: the query, its time window and when it was read. */
  readonly source?: string;
  /** Expected duration in whole seconds, by phase name, then by package name. */
  readonly priorities?: PrioritiesByPhase;
}

// Structural views of the rush-sdk types this plugin touches. The package keeps zero runtime
// dependencies, so it does not import @rushstack/rush-sdk; the contract test pins the shapes.
interface Terminal {
  writeLine(line: string): void;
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
interface OperationGraph {
  readonly hooks: {
    readonly configureIteration: SyncHook<
      [ReadonlyMap<unknown, ExecutionRecordLike>, unknown, ConfigureIterationOptions | undefined]
    >;
    readonly beforeExecuteIterationAsync: AsyncHook<unknown[]>;
  };
}
interface PhasedCommand {
  readonly hooks: { readonly onGraphCreatedAsync: AsyncHook<[OperationGraph, ...unknown[]]> };
}
export interface RushSessionLike {
  getLogger(name: string): { terminal: Terminal };
  readonly hooks: { readonly runAnyPhasedCommand: AsyncHook<[PhasedCommand]> };
}
export interface RushConfigurationLike {
  readonly rushConfigurationJson?: { readonly rushVersion?: string } | undefined;
}

/**
 * Rush plugin: starts the longest operations first, by expected duration, without changing how
 * many operations run at once.
 */
export default class OperationPriorityRushPlugin {
  readonly pluginName = 'operation-priority-rush-plugin';
  readonly #options: OperationPriorityOptions;

  constructor(options?: OperationPriorityOptions) {
    this.#options = options ?? {};
  }

  apply(rushSession: RushSessionLike, rushConfiguration: RushConfigurationLike): void {
    const { terminal } = rushSession.getLogger(this.pluginName);
    const { priorities = {}, supportedRushVersions = [] } = this.#options;
    // rushVersion in rush.json is the version the checked-in installer runs.
    const rushVersion = rushConfiguration.rushConfigurationJson?.rushVersion ?? '(unknown)';

    if (!supportedRushVersions.includes(rushVersion)) {
      terminal.writeWarningLine(
        `${LOG_PREFIX} Off: verified for Rush ${supportedRushVersions.join(', ') || '(none)'}, ` +
          `this repo runs ${rushVersion}. Run this plugin's contract tests against the new version, ` +
          `then add it to supportedRushVersions in ${OPTIONS_FILE}.`,
      );
      return;
    }

    rushSession.hooks.runAnyPhasedCommand.tapPromise(HOOK_NAME, async (command) => {
      command.hooks.onGraphCreatedAsync.tapPromise(HOOK_NAME, async (graph) => {
        // One iteration's prioritized records. Rush builds new records for every iteration.
        let applied = new Map<ExecutionRecordLike, AppliedPriority>();

        // Rush passes the iteration's execution records here, before it builds the queue.
        graph.hooks.configureIteration.tap(
          { name: HOOK_NAME, stage: STAGE },
          (records, _lastStates, options) => {
            // Extending an iteration that is already dispatching: its queue is sorted already.
            if (options?.startedOperations) return;
            applied = applyPriorities(records.values(), priorities);
          },
        );

        // The queue is sorted by now and nothing has been dispatched yet.
        graph.hooks.beforeExecuteIterationAsync.tapPromise(
          { name: HOOK_NAME, stage: STAGE },
          async () => {
            const { ordered, unordered } = restoreWeights(applied);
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
          },
        );
      });
    });
  }
}
