/**
 * Scheduling priority decoupled from execution concurrency slot cost.
 *
 * Rush picks the next ready operation by `criticalPathLength`, which its `AsyncOperationQueue`
 * computes from each execution record's `weight` once, when the queue is built for an iteration.
 * The same `weight` is also the number of concurrency slots the operation takes while it runs
 * inside `OperationGraph` (`Async.forEachAsync(..., { concurrency: graph.parallelism, weighted: true })`).
 * Rush sets `record.weight` when it creates the record: 0 for a no-op, else the operation's weight
 * capped at the run's parallelism.
 *
 * `applyPriorities` raises the record's `weight` in the graph's `configureIteration` hook, before
 * the queue is built, so the sort sees the expected duration (plus optional deterministic cobuild
 * jitter on low-fan-out leaves). `restoreWeights` sets each record's execution concurrency weight
 * to `Math.min(maxParallelism, slotWeight ?? previousWeight)` in `beforeExecuteIterationAsync`,
 * after the sort and before anything is dispatched.
 *
 * Rush adds a consumer's critical path length to each of its dependencies, so raising the listed
 * operation is enough: its own build and the upstream builds inherit the priority through the
 * critical path. `src/rushLibContract.test.ts` checks both invariants against the repo's rush-lib.
 */

import {
  minParallelismForPhase,
  resolveCobuildJitter,
  type CobuildJitterOption,
  type MinParallelismOption,
  type SlotWeightsByPhase,
} from './options.js';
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
  /** The records in the same iteration that wait directly on this one. */
  consumers?: Iterable<ExecutionRecordLike> | undefined;
}

/** Expected duration in whole seconds, by phase name, then by package name. */
export type PrioritiesByPhase = Readonly<Record<string, Readonly<Record<string, number>>>>;

export interface AppliedPriority {
  /** Sort weight placed on `record.weight` during `configureIteration`. */
  readonly priority: number;
  /** Unjittered priority from configuration when `cobuildJitter` shifted `priority`. */
  readonly configuredPriority?: number;
  /** Concurrency weight Rush originally assigned to the record before `configureIteration`. */
  readonly previousWeight: number;
  /** Configured execution concurrency slot cost from `slotWeights`, if any. */
  readonly slotWeight?: number;
  /** True when tracked solely to apply `slotWeights` without raising sort priority. */
  readonly slotOnly?: boolean;
}

export interface ApplyPrioritiesOptions {
  /** Optional execution concurrency slot weights, by phase name, then by package name. */
  readonly slotWeights?: SlotWeightsByPhase;
  /** Minimum parallelism threshold (global or per-phase) below which overrides auto-skip. */
  readonly minParallelism?: MinParallelismOption;
  /** Active graph parallelism (`graph.parallelism`). Used to evaluate `minParallelism`. */
  readonly maxParallelism?: number;
  /** Deterministic FNV-1a cobuild runner jitter configuration. */
  readonly cobuildJitter?: CobuildJitterOption;
  /** Environment variables (defaults to `process.env`) for reading `RUSH_COBUILD_*`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface SkippedPhase {
  readonly phase: string;
  readonly minParallelism: number;
}

export interface PlannedPriorities<R extends ExecutionRecordLike> {
  readonly applied: Map<R, AppliedPriority>;
  /** Phases that had matching operations skipped because `maxParallelism < minParallelism`. */
  readonly skippedPhases: readonly SkippedPhase[];
  /** Set to the cobuild runner ID when deterministic cobuild jitter was active on at least one record. */
  readonly cobuildRunnerId?: string;
}

/** Standard 32-bit FNV-1a hash (unsigned 32-bit integer). */
export function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministic bounded integer jitter in `[-maxJitterSeconds, +maxJitterSeconds]` derived from
 * `fnv1a("${runnerId}:${packageName}")`.
 */
export function computeCobuildJitter(
  runnerId: string,
  packageName: string,
  maxJitterSeconds = 3,
): number {
  const span = 2 * maxJitterSeconds + 1;
  return (fnv1a(`${runnerId}:${packageName}`) % span) - maxJitterSeconds;
}

function activeConsumerCount(record: ExecutionRecordLike): number {
  let count = 0;
  for (const consumer of record.consumers ?? []) {
    if (consumer.enabled !== false) count++;
  }
  return count;
}

/**
 * Computes sort priorities and slot-weight tracking for one iteration, honoring `minParallelism`
 * auto-gating and optional `cobuildJitter`.
 */
export function planIterationPriorities<R extends ExecutionRecordLike>(
  records: Iterable<R>,
  prioritiesByPhase: PrioritiesByPhase | undefined,
  options?: ApplyPrioritiesOptions,
): PlannedPriorities<R> {
  const applied = new Map<R, AppliedPriority>();
  const skippedByPhase = new Map<string, number>();
  const slotWeightsByPhase = options?.slotWeights;
  const maxParallelism = options?.maxParallelism;
  const jitter = resolveCobuildJitter(options?.cobuildJitter);
  const env = options?.env ?? process.env;
  const cobuildContextId = env.RUSH_COBUILD_CONTEXT_ID?.trim();
  const cobuildRunnerId = env.RUSH_COBUILD_RUNNER_ID?.trim();
  const cobuildActive = jitter.enabled && Boolean(cobuildContextId) && Boolean(cobuildRunnerId);
  let jitterApplied = false;

  for (const record of records) {
    // When Rush extends a running iteration it passes plan entries, not records: no weight to raise.
    if (typeof record?.weight !== 'number') continue;
    if (record.enabled === false || record.runner?.isNoOp) continue;
    const phaseName = record.associatedPhase?.name;
    const packageName = record.associatedProject?.packageName;
    if (!phaseName || !packageName) continue;

    const rawPriority = prioritiesByPhase?.[phaseName]?.[packageName];
    const validPriority =
      rawPriority !== undefined && Number.isInteger(rawPriority) && rawPriority > 1
        ? rawPriority
        : undefined;

    const rawSlotWeight = slotWeightsByPhase?.[phaseName]?.[packageName];
    const validSlotWeight =
      rawSlotWeight !== undefined && Number.isInteger(rawSlotWeight) && rawSlotWeight >= 1
        ? rawSlotWeight
        : undefined;

    const wouldRaisePriority = validPriority !== undefined && validPriority > record.weight;
    const wouldSetSlotWeight = validSlotWeight !== undefined;
    if (!wouldRaisePriority && !wouldSetSlotWeight) continue;

    const threshold = minParallelismForPhase(options?.minParallelism, phaseName);
    if (typeof maxParallelism === 'number' && maxParallelism < threshold) {
      if (!skippedByPhase.has(phaseName)) skippedByPhase.set(phaseName, threshold);
      continue;
    }

    if (wouldRaisePriority) {
      let effectivePriority = validPriority;
      if (cobuildActive && activeConsumerCount(record) < jitter.fanOutThreshold) {
        const delta = computeCobuildJitter(cobuildRunnerId!, packageName, jitter.maxJitterSeconds);
        effectivePriority = Math.max(2, validPriority + delta);
        jitterApplied = true;
      }
      if (effectivePriority > record.weight) {
        const entry: AppliedPriority = {
          priority: effectivePriority,
          ...(effectivePriority !== validPriority ? { configuredPriority: validPriority } : {}),
          previousWeight: record.weight,
          ...(validSlotWeight !== undefined ? { slotWeight: validSlotWeight } : {}),
        };
        applied.set(record, entry);
        record.weight = effectivePriority;
        continue;
      }
    }

    if (wouldSetSlotWeight) {
      applied.set(record, {
        priority: record.weight,
        previousWeight: record.weight,
        slotWeight: validSlotWeight,
        slotOnly: true,
      });
    }
  }

  const skippedPhases: SkippedPhase[] = [...skippedByPhase.entries()]
    .sort((a, b) => compareOrdinal(a[0], b[0]))
    .map(([phase, minParallelism]) => ({ phase, minParallelism }));

  return {
    applied,
    skippedPhases,
    ...(jitterApplied && cobuildRunnerId ? { cobuildRunnerId } : {}),
  };
}

/**
 * Raises the weight of each execution record listed in `prioritiesByPhase` to its expected
 * duration. Records that will not run (disabled, or a no-op runner) are left alone, and so is a
 * record whose own weight is already at least its priority (unless tracked for `slotWeights`).
 *
 * @returns every record changed, with the weight Rush gave it
 */
export function applyPriorities<R extends ExecutionRecordLike>(
  records: Iterable<R>,
  prioritiesByPhase: PrioritiesByPhase | undefined,
  options?: ApplyPrioritiesOptions,
): Map<R, AppliedPriority> {
  return planIterationPriorities(records, prioritiesByPhase, options).applied;
}

/** "lib-a (test)" from a record's project and phase, the way Rush prints operation names. */
export function displayName(record: ExecutionRecordLike): string {
  if (record.name) return record.name;
  const packageName = record.associatedProject?.packageName ?? '(unknown project)';
  const phase = (record.associatedPhase?.name ?? '(unknown phase)').replace(/^_phase:/, '');
  return `${packageName} (${phase})`;
}

export interface RestoreWeightsOptions {
  /**
   * Maximum concurrency slots for the iteration (`graph.parallelism`). When provided, restored
   * execution weights are clamped via `Math.min(maxParallelism, slotWeight ?? previousWeight)`.
   */
  readonly maxParallelism?: number;
  /** Optional `slotWeights` map if not already passed to `applyPriorities`. */
  readonly slotWeights?: SlotWeightsByPhase;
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
 * length reflects the priority, and so does that of each enabled dependency Rush computed one for.
 * A prioritized test waits for its build, so if the build did not inherit the priority (Rush
 * 5.180.0 and older), the test still starts late.
 */
function reflectsPriority(record: ExecutionRecordLike, priority: number): boolean {
  if (typeof record.criticalPathLength !== 'number' || record.criticalPathLength < priority) {
    return false;
  }
  for (const dependency of record.dependencies ?? []) {
    if (dependency.enabled === false) continue;
    const length = dependency.criticalPathLength;
    if (typeof length === 'number' && length < priority) return false;
  }
  return true;
}

/**
 * Restores the execution concurrency weight of every tracked record as
 * `Math.min(maxParallelism, slotWeight ?? previousWeight)`, and checks that Rush ordered every
 * prioritized operation.
 */
export function restoreWeights<R extends ExecutionRecordLike>(
  applied: ReadonlyMap<R, AppliedPriority>,
  options?: RestoreWeightsOptions,
): RestoreResult {
  const ordered: { name: string; priority: number }[] = [];
  const unordered: string[] = [];
  const maxParallelism =
    typeof options?.maxParallelism === 'number' &&
    Number.isFinite(options.maxParallelism) &&
    options.maxParallelism >= 1
      ? Math.floor(options.maxParallelism)
      : undefined;

  for (const [record, entry] of applied) {
    const phaseName = record.associatedPhase?.name;
    const packageName = record.associatedProject?.packageName;
    const fallbackSlot =
      phaseName && packageName ? options?.slotWeights?.[phaseName]?.[packageName] : undefined;
    const configuredSlot =
      entry.slotWeight ??
      (fallbackSlot !== undefined && Number.isInteger(fallbackSlot) && fallbackSlot >= 1
        ? fallbackSlot
        : undefined);
    const targetWeight = configuredSlot ?? entry.previousWeight;
    record.weight =
      maxParallelism !== undefined ? Math.min(maxParallelism, targetWeight) : targetWeight;

    if (entry.slotOnly) continue;

    if (reflectsPriority(record, entry.priority)) {
      ordered.push({
        name: displayName(record),
        priority: entry.configuredPriority ?? entry.priority,
      });
    } else {
      unordered.push(displayName(record));
    }
  }
  ordered.sort((a, b) => b.priority - a.priority || compareOrdinal(a.name, b.name));
  return { ordered: ordered.map((entry) => entry.name), unordered };
}
