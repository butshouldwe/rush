import { readOptions, type OperationPriorityOptions } from './options.js';
import {
  applyPriorities,
  restoreWeights,
  type AppliedPriority,
  type ExecutionRecordLike,
  type PrioritiesByPhase,
} from './priority.js';

export { readOptions } from './options.js';
export type { OperationPriorityOptions, OptionsResult } from './options.js';
export { applyPriorities, restoreWeights } from './priority.js';
export type { AppliedPriority, ExecutionRecordLike, PrioritiesByPhase } from './priority.js';

const HOOK_NAME = 'RushOperationPriorityPlugin';
const LOG_PREFIX = '[operation-priority]';
const OPTIONS_FILE = 'common/config/rush-plugins/rush-operation-priority-plugin.json';
// After Rush's built-in taps on the graph hooks, which register at the default stage (0).
const STAGE = 1000;
// The first Rush release that passes all of src/rushLibContract.test.ts (see the README).
const FIRST_SUPPORTED_RUSH = '5.181.0';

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
// Optional: Rush 5.177.2 and older have none of these hooks (they predate the operation graph).
interface OperationGraph {
  readonly hooks: {
    readonly configureIteration?: SyncHook<
      [ReadonlyMap<unknown, ExecutionRecordLike>, unknown, ConfigureIterationOptions | undefined]
    >;
    readonly beforeExecuteIterationAsync?: AsyncHook<unknown[]>;
  };
}
interface PhasedCommand {
  readonly hooks: { readonly onGraphCreatedAsync?: AsyncHook<[OperationGraph, ...unknown[]]> };
}
export interface RushSessionLike {
  getLogger(name: string): { terminal: Terminal };
  readonly hooks: { readonly runAnyPhasedCommand: AsyncHook<[PhasedCommand]> };
}
export interface RushConfigurationLike {
  readonly rushConfigurationJson?: { readonly rushVersion?: string } | undefined;
}

type Decision =
  | { readonly off: string; readonly priorities?: undefined }
  | { readonly off?: undefined; readonly priorities: PrioritiesByPhase };

/** Reads the options and the Rush version once, in apply(): either the priorities, or why it is off. */
function decide(rawOptions: unknown, rushVersion: string): Decision {
  const read = readOptions(rawOptions);
  if (!read.ok) return { off: `${OPTIONS_FILE} is not valid: ${read.problems.join('; ')}.` };
  if (Object.keys(read.options).length === 0) {
    return { off: `no options. Add supportedRushVersions and priorities to ${OPTIONS_FILE}.` };
  }
  const { priorities = {}, supportedRushVersions = [] } = read.options;
  if (!supportedRushVersions.includes(rushVersion)) {
    return {
      off:
        `verified for Rush ${supportedRushVersions.join(', ') || '(none)'}, ` +
        `this repo runs ${rushVersion}. Run this plugin's contract tests against the new version, ` +
        `then add it to supportedRushVersions in ${OPTIONS_FILE}.`,
    };
  }
  return { priorities };
}

/**
 * Rush plugin: starts the longest operations first, by expected duration, without changing how
 * many operations run at once.
 */
export default class RushOperationPriorityPlugin {
  readonly pluginName = 'rush-operation-priority-plugin';
  /** What Rush passed: the options file's parsed content, unchecked, or `{}` when it is missing. */
  readonly #rawOptions: unknown;

  constructor(options?: OperationPriorityOptions) {
    this.#rawOptions = options;
  }

  apply(rushSession: RushSessionLike, rushConfiguration: RushConfigurationLike): void {
    const { terminal } = rushSession.getLogger(this.pluginName);
    // rushVersion in rush.json is the version the checked-in installer runs.
    const rushVersion = rushConfiguration.rushConfigurationJson?.rushVersion ?? '(unknown)';
    const decision = decide(this.#rawOptions, rushVersion);
    if (decision.off !== undefined) {
      // Rush loads this plugin for every command, but only phased commands are scheduled, so only
      // they say why it is off. `rush install`, `rush list` and other plugins' commands stay quiet.
      const warning = `${LOG_PREFIX} Off: ${decision.off}`;
      rushSession.hooks.runAnyPhasedCommand.tapPromise(HOOK_NAME, async () => {
        terminal.writeWarningLine(warning);
      });
      return;
    }
    const { priorities } = decision;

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
      onGraphCreatedAsync.tapPromise(HOOK_NAME, async (graph) => {
        const { configureIteration, beforeExecuteIterationAsync } = graph.hooks;
        if (!configureIteration || !beforeExecuteIterationAsync) {
          noHook(configureIteration ? 'beforeExecuteIterationAsync' : 'configureIteration');
          return;
        }
        // One iteration's prioritized records. Rush builds new records for every iteration.
        let applied = new Map<ExecutionRecordLike, AppliedPriority>();

        // Rush passes the iteration's execution records here, before it builds the queue.
        configureIteration.tap(
          { name: HOOK_NAME, stage: STAGE },
          (records, _lastStates, options) => {
            // Extending an iteration that is already dispatching: its queue is sorted already.
            if (options?.startedOperations) return;
            applied = applyPriorities(records.values(), priorities);
          },
        );

        // The queue is sorted by now and nothing has been dispatched yet.
        beforeExecuteIterationAsync.tapPromise({ name: HOOK_NAME, stage: STAGE }, async () => {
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
        });
      });
    });
  }
}
