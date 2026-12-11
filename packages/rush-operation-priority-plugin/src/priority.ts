/**
 * Scheduling priority without a concurrency cost.
 *
 * Rush picks the next ready operation by `criticalPathLength`, which its `AsyncOperationQueue`
 * computes from each execution record's `weight` once, when the queue is built for an iteration.
 * The same `weight` is also the number of concurrency slots the operation takes while it runs.
 * Rush sets it when it creates the record: 0 for a no-op, else the operation's weight capped at
 * the run's parallelism.
 *
 * `applyPriorities` raises the record's `weight` in the graph's `configureIteration` hook, before
 * the queue is built, so the sort sees the expected duration. `restoreWeights` puts back the weight
 * Rush gave the record in `beforeExecuteIterationAsync`, after the sort and before anything is
 * dispatched.
 *
 * Rush adds a consumer's critical path length to each of its dependencies, so raising the listed
 * operation is enough: its own build and the upstream builds inherit the priority through the
 * critical path. `src/rushLibContract.test.ts` checks that against the repo's rush-lib.
 */

import { compareOrdinal } from './order.js';

/** The fields of a Rush `OperationExecutionRecord` this plugin reads or writes. */
export interface ExecutionRecordLike {
  weight?: unknown;
  enabled?: boolean;
  name?: string;
  criticalPathLength?: number | undefined;
  runner?: { isNoOp?: boolean } | undefined;
  associatedPhase?: { name?: string } | undefined;
  associatedProject?: { packageName?: string } | undefined;
  /** The records this one waits for in the same iteration. */
  dependencies?: Iterable<ExecutionRecordLike> | undefined;
}

/** Expected duration in whole seconds, by phase name, then by package name. */
export type PrioritiesByPhase = Readonly<Record<string, Readonly<Record<string, number>>>>;

export interface AppliedPriority {
  readonly priority: number;
  readonly previousWeight: number;
}

/**
 * Raises the weight of each execution record listed in `prioritiesByPhase` to its expected
 * duration. Records that will not run (disabled, or a no-op runner) are left alone, and so is a
 * record whose own weight is already at least its priority.
 *
 * @returns every record changed, with the weight Rush gave it
 */
export function applyPriorities<R extends ExecutionRecordLike>(
  records: Iterable<R>,
  prioritiesByPhase: PrioritiesByPhase | undefined,
): Map<R, AppliedPriority> {
  const applied = new Map<R, AppliedPriority>();
  for (const record of records) {
    // When Rush extends a running iteration it passes plan entries, not records: no weight to raise.
    if (typeof record?.weight !== 'number') continue;
    if (record.enabled === false || record.runner?.isNoOp) continue;
    const phaseName = record.associatedPhase?.name;
    const packageName = record.associatedProject?.packageName;
    if (!phaseName || !packageName) continue;
    const priority = prioritiesByPhase?.[phaseName]?.[packageName];
    if (priority === undefined || !Number.isInteger(priority)) continue;
    if (priority <= 1 || priority <= record.weight) continue;
    applied.set(record, { priority, previousWeight: record.weight });
    record.weight = priority;
  }
  return applied;
}

/** "lib-a (test)" from a record's project and phase, the way Rush prints operation names. */
export function displayName(record: ExecutionRecordLike): string {
  if (record.name) return record.name;
  const packageName = record.associatedProject?.packageName ?? '(unknown project)';
  const phase = (record.associatedPhase?.name ?? '(unknown phase)').replace(/^_phase:/, '');
  return `${packageName} (${phase})`;
}

export interface RestoreResult {
  /**
   * Prioritized operations Rush ordered by their priority, longest first. Operations that tie are
   * listed by name in code-unit order, so the log does not depend on the order Rush created them.
   */
  readonly ordered: string[];
  /**
   * Prioritized operations whose critical path length does not reflect their priority, or whose
   * dependencies did not inherit it, so Rush would not start them early.
   */
  readonly unordered: string[];
}

/**
 * True when the queue Rush sorted puts `record` where its priority says: its own critical path
 * length reflects the priority, and so does that of each dependency Rush computed one for. A
 * prioritized test waits for its build, so if the build did not inherit the priority (Rush 5.180.0
 * and older), the test still starts late.
 */
function reflectsPriority(record: ExecutionRecordLike, priority: number): boolean {
  if (typeof record.criticalPathLength !== 'number' || record.criticalPathLength < priority) {
    return false;
  }
  for (const dependency of record.dependencies ?? []) {
    const length = dependency.criticalPathLength;
    if (typeof length === 'number' && length < priority) return false;
  }
  return true;
}

/** Restores the weight of every prioritized record, and checks that Rush ordered it. */
export function restoreWeights<R extends ExecutionRecordLike>(
  applied: ReadonlyMap<R, AppliedPriority>,
): RestoreResult {
  const ordered: { name: string; priority: number }[] = [];
  const unordered: string[] = [];
  for (const [record, { priority, previousWeight }] of applied) {
    record.weight = previousWeight;
    if (reflectsPriority(record, priority)) {
      ordered.push({ name: displayName(record), priority });
    } else {
      unordered.push(displayName(record));
    }
  }
  ordered.sort((a, b) => b.priority - a.priority || compareOrdinal(a.name, b.name));
  return { ordered: ordered.map((entry) => entry.name), unordered };
}
