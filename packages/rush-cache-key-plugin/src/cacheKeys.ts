/**
 * The plugin's two steps, kept free of Rush so they can be tested alone: read each operation's
 * state hash and build cache entry ID from an iteration's execution records, then copy them onto
 * the operation results of the telemetry entry Rush is about to write.
 */

/** What the plugin records for one operation. */
export interface CacheKey {
  /** `getStateHash()`: the hash of every input to the operation, before any salt. */
  readonly stateHash: string;
  /**
   * The build cache entry ID Rush derives from the state hash: the configured
   * `cacheEntryNamePattern` around a salted hash. Unset when the build cache is off for the command,
   * or when the ID could not be computed.
   */
  readonly cacheEntryId?: string;
}

// Structural views of the rush-sdk types this module touches. The package keeps zero runtime
// dependencies, so it does not import @rushstack/rush-sdk; the contract test pins the shapes.
export interface OperationLike {
  /** `"<packageName> (<phase without its _phase: prefix>)"`, the key of `operationResults`. */
  readonly name: string;
  readonly associatedProject: { readonly packageName: string };
  readonly associatedPhase: { readonly name: string };
}
export interface ExecutionRecordLike {
  /** Architectural operations. Rush leaves them out of telemetry, so the plugin does too. */
  readonly silent?: boolean;
  /** Throws when Git is not available. */
  getStateHash(): string;
}
export interface BuildCacheConfigurationLike {
  readonly buildCacheEnabled: boolean;
  readonly getCacheEntryId: (options: {
    readonly projectName: string;
    readonly phaseName: string;
    readonly projectStateHash: string;
  }) => string;
}
export interface TelemetryDataLike {
  readonly operationResults?: Readonly<Record<string, object>>;
}

export interface CollectResult {
  /** Records whose state hash could not be read. They get no cache key. */
  readonly hashFailures: number;
  /** Records with a state hash whose cache entry ID could not be computed. */
  readonly idFailures: number;
  /** The first error's message, to show what went wrong. */
  readonly firstError?: string;
}

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Reads the cache key of every non-silent record into `into`, keyed by operation name. Never
 * throws: a record whose hash or ID cannot be read is counted and skipped.
 *
 * The cache entry ID is computed with the same call and the same arguments Rush's build cache
 * uses (`OperationBuildCache.forOperation`), so it is the key Rush reads and writes.
 */
export function collectCacheKeys(
  records: ReadonlyMap<OperationLike, ExecutionRecordLike>,
  buildCache: BuildCacheConfigurationLike | undefined,
  into: Map<string, CacheKey>,
): CollectResult {
  let hashFailures = 0;
  let idFailures = 0;
  let firstError: string | undefined;
  const fail = (error: unknown): void => {
    firstError ??= messageOf(error);
  };
  const cacheOn = buildCache?.buildCacheEnabled === true;

  for (const [operation, record] of records) {
    if (record.silent) continue;
    let stateHash: string;
    try {
      stateHash = record.getStateHash();
    } catch (error) {
      hashFailures++;
      fail(error);
      continue;
    }
    if (typeof stateHash !== 'string' || stateHash.length === 0) {
      hashFailures++;
      fail(new Error(`${operation.name} has no state hash`));
      continue;
    }
    let cacheEntryId: string | undefined;
    if (cacheOn) {
      try {
        cacheEntryId = buildCache.getCacheEntryId({
          projectName: operation.associatedProject.packageName,
          phaseName: operation.associatedPhase.name,
          projectStateHash: stateHash,
        });
      } catch (error) {
        idFailures++;
        fail(error);
      }
    }
    into.set(
      operation.name,
      cacheEntryId === undefined ? { stateHash } : { stateHash, cacheEntryId },
    );
  }
  return firstError === undefined
    ? { hashFailures, idFailures }
    : { hashFailures, idFailures, firstError };
}

export interface AnnotateResult {
  /** Operation results that now carry a state hash. */
  readonly annotated: number;
  /** Operation results the plugin had no cache key for. */
  readonly missing: number;
}

/**
 * Adds `stateHash`, and `cacheEntryId` when there is one, to each operation result in the
 * telemetry entry that has a cache key. Rush writes the entry after its `beforeLog` taps return, so
 * the fields land in the same record as the operation's result and timings.
 */
export function annotateOperationResults(
  data: TelemetryDataLike,
  keys: ReadonlyMap<string, CacheKey>,
): AnnotateResult {
  let annotated = 0;
  let missing = 0;
  for (const [name, result] of Object.entries(data.operationResults ?? {})) {
    const key = keys.get(name);
    if (!key) {
      missing++;
      continue;
    }
    // The entry's types are readonly; Rush builds a fresh object per operation for each entry.
    const writable = result as Record<string, unknown>;
    writable.stateHash = key.stateHash;
    if (key.cacheEntryId !== undefined) writable.cacheEntryId = key.cacheEntryId;
    annotated++;
  }
  return { annotated, missing };
}
