/**
 * The plugin's own check of its options file.
 *
 * Rush hands the plugin the parsed content of
 * `common/config/rush-plugins/rush-operation-priority-plugin.json`, or `{}` when the file is
 * missing. The manifest declares no `optionsSchema`, so Rush does not check the content: with a
 * schema, a missing file makes Rush refuse every command, `rush install` and `rush build`
 * included, because this plugin has no associated commands and loads for all of them. Checking
 * here instead lets the plugin turn itself off with a warning while Rush runs as usual.
 */
import type { PrioritiesByPhase } from './priority.js';

/** Execution concurrency slots (positive whole integers), by phase name, then by package name. */
export type SlotWeightsByPhase = Readonly<Record<string, Readonly<Record<string, number>>>>;

/** Per-phase minimum parallelism thresholds, keyed by phase name (`_phase:*`). */
export type MinParallelismByPhase = Readonly<Record<string, number>>;

/** Global minimum parallelism or per-phase minimum parallelism thresholds. */
export type MinParallelismOption = number | MinParallelismByPhase;

/** Fine-grained configuration for deterministic cobuild runner tie-breaking jitter. */
export interface CobuildJitterOptions {
  /** Whether cobuild jitter is active when cobuild env vars are set (default: `true`). */
  readonly enabled?: boolean;
  /** Maximum `±` jitter in whole seconds for low-fan-out operations (default: `3`). */
  readonly maxJitterSeconds?: number;
  /** Direct consumer count at or above which ancestors stay unjittered (default: `3`). */
  readonly fanOutThreshold?: number;
}

/** Boolean shorthand or object settings for deterministic cobuild tie-breaking jitter. */
export type CobuildJitterOption = boolean | CobuildJitterOptions;

/** Options read from `common/config/rush-plugins/rush-operation-priority-plugin.json`. */
export interface OperationPriorityOptions {
  readonly $schema?: string;
  /** Rush versions this plugin has been verified against. On any other version it stays off. */
  readonly supportedRushVersions?: readonly string[];
  /** Where the durations came from: the query, its time window and when it was read. */
  readonly source?: string;
  /**
   * Minimum graph parallelism required before overrides apply. Below this threshold (for example
   * laptop `-p 4` runs when `minParallelism` is `6`), overrides auto-skip with a diagnostic note.
   */
  readonly minParallelism?: MinParallelismOption;
  /**
   * Deterministic FNV-1a tie-breaking jitter when `RUSH_COBUILD_CONTEXT_ID` and
   * `RUSH_COBUILD_RUNNER_ID` are set. Keeps high-fan-out ancestors in strict critical-path order
   * while spreading low-fan-out leaves across matrix runners.
   */
  readonly cobuildJitter?: CobuildJitterOption;
  /** Expected duration in whole seconds, by phase name, then by package name. */
  readonly priorities?: PrioritiesByPhase;
  /** Execution concurrency slot cost (positive whole numbers), by phase name, then package name. */
  readonly slotWeights?: SlotWeightsByPhase;
}

export type OptionsResult =
  | { readonly ok: true; readonly options: OperationPriorityOptions }
  | { readonly ok: false; readonly problems: readonly string[] };

export const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  '$schema',
  'supportedRushVersions',
  'source',
  'minParallelism',
  'cobuildJitter',
  'priorities',
  'slotWeights',
]);

const KNOWN_JITTER_FIELDS: ReadonlySet<string> = new Set([
  'enabled',
  'maxJitterSeconds',
  'fanOutThreshold',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** Resolves the minimum parallelism threshold for `phaseName` (`1` when unset). */
export function minParallelismForPhase(
  minParallelism: MinParallelismOption | undefined,
  phaseName: string,
): number {
  if (minParallelism === undefined) return 1;
  if (typeof minParallelism === 'number') return minParallelism;
  return minParallelism[phaseName] ?? 1;
}

/** Normalizes `cobuildJitter` into concrete settings with defaults (`±3s`, fan-out `>= 3`). */
export function resolveCobuildJitter(
  cobuildJitter: CobuildJitterOption | undefined,
): Required<CobuildJitterOptions> {
  if (cobuildJitter === undefined || cobuildJitter === false) {
    return { enabled: false, maxJitterSeconds: 3, fanOutThreshold: 3 };
  }
  if (cobuildJitter === true) {
    return { enabled: true, maxJitterSeconds: 3, fanOutThreshold: 3 };
  }
  return {
    enabled: cobuildJitter.enabled ?? true,
    maxJitterSeconds: cobuildJitter.maxJitterSeconds ?? 3,
    fanOutThreshold: cobuildJitter.fanOutThreshold ?? 3,
  };
}

/** Checks the options Rush passed. Every problem is reported, not only the first. */
export function readOptions(raw: unknown): OptionsResult {
  if (raw === undefined) return { ok: true, options: {} };
  if (!isPlainObject(raw)) return { ok: false, problems: ['the file must hold a JSON object'] };

  const problems: string[] = [];
  for (const field of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(field)) problems.push(`unknown field "${field}"`);
  }
  const {
    $schema,
    supportedRushVersions,
    source,
    minParallelism,
    cobuildJitter,
    priorities,
    slotWeights,
  } = raw;
  if ($schema !== undefined && typeof $schema !== 'string') {
    problems.push('"$schema" must be a string');
  }
  if (
    supportedRushVersions !== undefined &&
    !(
      Array.isArray(supportedRushVersions) &&
      supportedRushVersions.every((version) => typeof version === 'string')
    )
  ) {
    problems.push('"supportedRushVersions" must be an array of version strings');
  }
  if (source !== undefined && typeof source !== 'string') {
    problems.push('"source" must be a string');
  }
  if (minParallelism !== undefined) {
    if (typeof minParallelism === 'number') {
      if (!isPositiveInteger(minParallelism)) {
        problems.push(
          '"minParallelism" must be a positive whole number, 1 or more, or an object keyed by phase name',
        );
      }
    } else if (isPlainObject(minParallelism)) {
      for (const [phase, threshold] of Object.entries(minParallelism)) {
        if (!isPositiveInteger(threshold)) {
          problems.push(`"minParallelism.${phase}" must be a positive whole number, 1 or more`);
        }
      }
    } else {
      problems.push(
        '"minParallelism" must be a positive whole number, 1 or more, or an object keyed by phase name',
      );
    }
  }
  if (cobuildJitter !== undefined) {
    if (typeof cobuildJitter === 'boolean') {
      // valid shorthand
    } else if (isPlainObject(cobuildJitter)) {
      for (const key of Object.keys(cobuildJitter)) {
        if (!KNOWN_JITTER_FIELDS.has(key)) problems.push(`unknown field "cobuildJitter.${key}"`);
      }
      if (cobuildJitter.enabled !== undefined && typeof cobuildJitter.enabled !== 'boolean') {
        problems.push('"cobuildJitter.enabled" must be a boolean');
      }
      if (
        cobuildJitter.maxJitterSeconds !== undefined &&
        !isPositiveInteger(cobuildJitter.maxJitterSeconds)
      ) {
        problems.push(
          '"cobuildJitter.maxJitterSeconds" must be a positive whole number, 1 or more',
        );
      }
      if (
        cobuildJitter.fanOutThreshold !== undefined &&
        !isPositiveInteger(cobuildJitter.fanOutThreshold)
      ) {
        problems.push('"cobuildJitter.fanOutThreshold" must be a positive whole number, 1 or more');
      }
    } else {
      problems.push('"cobuildJitter" must be a boolean or an object');
    }
  }
  if (priorities !== undefined) {
    if (!isPlainObject(priorities)) {
      problems.push('"priorities" must be an object keyed by phase name');
    } else {
      for (const [phase, byPackage] of Object.entries(priorities)) {
        if (!isPlainObject(byPackage)) {
          problems.push(`"priorities.${phase}" must be an object keyed by package name`);
          continue;
        }
        for (const [packageName, seconds] of Object.entries(byPackage)) {
          if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 0) {
            problems.push(
              `"priorities.${phase}.${packageName}" must be a whole number of seconds, 0 or more`,
            );
          }
        }
      }
    }
  }
  if (slotWeights !== undefined) {
    if (!isPlainObject(slotWeights)) {
      problems.push('"slotWeights" must be an object keyed by phase name');
    } else {
      for (const [phase, byPackage] of Object.entries(slotWeights)) {
        if (!isPlainObject(byPackage)) {
          problems.push(`"slotWeights.${phase}" must be an object keyed by package name`);
          continue;
        }
        for (const [packageName, slots] of Object.entries(byPackage)) {
          if (!isPositiveInteger(slots)) {
            problems.push(
              `"slotWeights.${phase}.${packageName}" must be a positive whole number of slots, 1 or more`,
            );
          }
        }
      }
    }
  }
  return problems.length > 0
    ? { ok: false, problems }
    : { ok: true, options: raw as OperationPriorityOptions };
}
