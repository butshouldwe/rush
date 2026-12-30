/**
 * The plugin's two steps, kept free of Rush so they can be tested alone: read each operation's
 * state hash, build cache entry ID, and cacheability posture from an iteration's execution records,
 * then copy them onto the operation results of the telemetry entry Rush is about to write.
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
  /**
   * Whether Rush allows this operation to use the build cache (`runner.cacheable` is true and Rush
   * reports no `cacheDisabledReason`). Unset when the build cache is off for the command or
   * eligibility cannot be determined.
   */
  readonly cacheable?: boolean;
  /**
   * Whether project or phase configuration disabled caching for this operation (missing
   * `rush-project.json` unless Rush 5.183.0+ allows an explicitly outputless plugin operation,
   * unconfigured phase, `disableBuildCacheForProject`, `disableBuildCacheForOperation`, hotlinked
   * subspace, or tracked files inside an output folder). `false` for non-cacheable no-op runners,
   * which have no output to cache rather than disabled configuration. Unset when the build cache is
   * off for the command or eligibility cannot be determined.
   */
  readonly cacheDisabled?: boolean;
}

// Structural views of the rush-sdk types this module touches. The package keeps zero runtime
// dependencies, so it does not import @rushstack/rush-sdk; the contract test pins the shapes.
export interface ProjectLike {
  readonly packageName: string;
}
export interface OperationSettingsLike {
  readonly operationName?: string;
  readonly outputFolderNames?: readonly string[];
  readonly dependsOnEnvVars?: readonly string[];
  readonly dependsOnNodeVersion?: boolean;
  readonly dependsOnAdditionalFiles?: readonly string[];
  readonly disableBuildCacheForOperation?: boolean;
}
export interface OperationLike {
  /** `"<packageName> (<phase without its _phase: prefix>)"`, the key of `operationResults`. */
  readonly name: string;
  readonly associatedProject: ProjectLike;
  readonly associatedPhase: { readonly name: string };
  readonly isNoOp?: boolean;
  readonly runner?: { readonly cacheable?: boolean; readonly isNoOp?: boolean } | undefined;
  readonly settings?: OperationSettingsLike | undefined;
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
export interface ProjectConfigurationLike {
  getCacheDisabledReason(
    trackedFileNames: Iterable<string>,
    phaseName: string,
    isNoOp: boolean,
  ): string | undefined;
}
export interface InputsSnapshotLike {
  getTrackedFileHashesForOperation(
    project: ProjectLike,
    operationName?: string,
  ): ReadonlyMap<string, string>;
}
export interface CollectOptions {
  /** Phases in scope; when set, operations of other phases are skipped and added to `skippedByPhase`. */
  readonly phases?: ReadonlySet<string> | undefined;
  /** Loaded `rush-project.json` configurations by project (`context.projectConfigurations`). */
  readonly projectConfigurations?: ReadonlyMap<ProjectLike, ProjectConfigurationLike> | undefined;
  /** Iteration inputs snapshot (`iterationOptions.inputsSnapshot`). */
  readonly inputsSnapshot?: InputsSnapshotLike | undefined;
  /**
   * True on Rush 5.183.0 and later, where explicitly outputless plugin operations (`outputFolderNames: []`
   * with no env/node/additional-file dependencies) do not require a `rush-project.json` file.
   */
  readonly allowOutputlessWithoutProjectConfig?: boolean | undefined;
  /** Authoritative helper from the actual Rush host, even with no configured projects. */
  readonly getCacheDisabledReasonForProject?: RushProjectConfigurationConstructorLike['getCacheDisabledReasonForProject'];
  /** Populated with non-silent operation names skipped because their phase is not in `phases`. */
  readonly skippedByPhase?: Set<string> | undefined;
}
export interface TelemetryDataLike {
  readonly operationResults?: Readonly<Record<string, object>>;
}

export interface CollectResult {
  /** Records whose state hash could not be read. They get no cache key. */
  readonly hashFailures: number;
  /** Records with a state hash whose cache entry ID could not be computed. */
  readonly idFailures: number;
  /** Records whose cacheability status threw while checking `projectConfigurations`. */
  readonly statusFailures?: number;
  /** The first error's message, to show what went wrong. */
  readonly firstError?: string;
}

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export interface RushProjectConfigurationConstructorLike {
  getCacheDisabledReasonForProject?: (options: {
    readonly projectConfiguration: ProjectConfigurationLike | undefined;
    readonly trackedFileNames: Iterable<string>;
    readonly phaseName: string;
    readonly isNoOp: boolean;
    readonly project?: ProjectLike;
    readonly operationSettings?: OperationSettingsLike;
  }) => string | undefined;
}

function findGetCacheDisabledReasonForProject(
  projectConfigurations: ReadonlyMap<ProjectLike, ProjectConfigurationLike>,
): RushProjectConfigurationConstructorLike['getCacheDisabledReasonForProject'] {
  for (const config of projectConfigurations.values()) {
    const ctor = (config as { constructor?: RushProjectConfigurationConstructorLike }).constructor;
    if (typeof ctor?.getCacheDisabledReasonForProject === 'function') {
      return ctor.getCacheDisabledReasonForProject.bind(ctor);
    }
    break;
  }
  return undefined;
}

function isOutputlessPluginOperation(operation: OperationLike): boolean {
  const settings = operation.settings;
  return (
    settings?.operationName === operation.associatedPhase.name &&
    settings.outputFolderNames?.length === 0 &&
    !settings.dependsOnEnvVars?.length &&
    !settings.dependsOnNodeVersion &&
    !settings.dependsOnAdditionalFiles?.length
  );
}

function resolveCachePosture(
  operation: OperationLike,
  options: CollectOptions,
  getReasonForProject: RushProjectConfigurationConstructorLike['getCacheDisabledReasonForProject'],
  onError: (error: unknown) => void,
): { cacheable?: boolean; cacheDisabled?: boolean } {
  const isNoOp = operation.isNoOp === true || operation.runner?.isNoOp === true;
  const runnerCacheable = operation.runner ? operation.runner.cacheable !== false : !isNoOp;
  if (!runnerCacheable) {
    return { cacheable: false, cacheDisabled: false };
  }
  if (options.projectConfigurations !== undefined) {
    const projectConfiguration = options.projectConfigurations.get(operation.associatedProject);
    try {
      const trackedFiles = options.inputsSnapshot
        ? options.inputsSnapshot
            .getTrackedFileHashesForOperation(
              operation.associatedProject,
              operation.associatedPhase.name,
            )
            .keys()
        : [];
      if (getReasonForProject) {
        const disabledReason = getReasonForProject({
          projectConfiguration,
          trackedFileNames: trackedFiles,
          phaseName: operation.associatedPhase.name,
          isNoOp,
          project: operation.associatedProject,
          operationSettings: operation.settings,
        });
        const cacheDisabled = Boolean(disabledReason);
        return { cacheable: !cacheDisabled, cacheDisabled };
      }
      if (!projectConfiguration) {
        if (options.allowOutputlessWithoutProjectConfig && isOutputlessPluginOperation(operation)) {
          // Without the host helper we cannot verify subspace hotlinks. Explicit opt-out
          // is still definitive, otherwise report unknown rather than a false positive.
          return operation.settings?.disableBuildCacheForOperation === true
            ? { cacheable: false, cacheDisabled: true }
            : {};
        }
        return { cacheable: false, cacheDisabled: true };
      }
      const disabledReason = projectConfiguration.getCacheDisabledReason(
        trackedFiles,
        operation.associatedPhase.name,
        isNoOp,
      );
      const cacheDisabled = Boolean(disabledReason);
      return { cacheable: !cacheDisabled, cacheDisabled };
    } catch (error) {
      onError(error);
      return {};
    }
  }
  if (operation.settings !== undefined) {
    const cacheDisabled = operation.settings.disableBuildCacheForOperation === true;
    return { cacheable: !cacheDisabled, cacheDisabled };
  }
  return { cacheable: true, cacheDisabled: false };
}

/**
 * Reads the cache key and cacheability posture of every non-silent record into `into`, keyed by
 * operation name. Never throws: a record whose hash, ID, or cacheability cannot be read is counted
 * and degraded gracefully.
 *
 * The cache entry ID is computed with the same call and the same arguments Rush's build cache
 * uses (`OperationBuildCache.forOperation`), and `cacheable` / `cacheDisabled` follow Rush's
 * `CacheableOperationPlugin` (`runner.cacheable` plus `RushProjectConfiguration.getCacheDisabledReason`).
 */
export function collectCacheKeys(
  records: ReadonlyMap<OperationLike, ExecutionRecordLike>,
  buildCache: BuildCacheConfigurationLike | undefined,
  into: Map<string, CacheKey>,
  options: CollectOptions = {},
): CollectResult {
  let hashFailures = 0;
  let idFailures = 0;
  let statusFailures = 0;
  let firstError: string | undefined;
  const fail = (error: unknown): void => {
    firstError ??= messageOf(error);
  };
  const cacheOn = buildCache?.buildCacheEnabled === true;
  const getReasonForProject =
    cacheOn && options.projectConfigurations
      ? (options.getCacheDisabledReasonForProject ??
        findGetCacheDisabledReasonForProject(options.projectConfigurations))
      : undefined;

  for (const [operation, record] of records) {
    if (record.silent) continue;
    if (options.phases && !options.phases.has(operation.associatedPhase.name)) {
      options.skippedByPhase?.add(operation.name);
      continue;
    }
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
    let posture: { cacheable?: boolean; cacheDisabled?: boolean } = {};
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
      posture = resolveCachePosture(operation, options, getReasonForProject, (error) => {
        statusFailures++;
        fail(error);
      });
    }
    into.set(operation.name, {
      stateHash,
      ...(cacheEntryId === undefined ? {} : { cacheEntryId }),
      ...(posture.cacheable === undefined ? {} : { cacheable: posture.cacheable }),
      ...(posture.cacheDisabled === undefined ? {} : { cacheDisabled: posture.cacheDisabled }),
    });
  }
  return {
    hashFailures,
    idFailures,
    ...(statusFailures > 0 ? { statusFailures } : {}),
    ...(firstError === undefined ? {} : { firstError }),
  };
}

export interface AnnotateResult {
  /** Operation results that now carry a state hash. */
  readonly annotated: number;
  /** Operation results the plugin had no cache key for (excluding phases skipped by `options.phases`). */
  readonly missing: number;
}

/**
 * Adds `stateHash`, and `cacheEntryId` / `cacheable` / `cacheDisabled` when present, to each
 * operation result in the telemetry entry that has a cache key. Rush writes the entry after its
 * `beforeLog` taps return, so the fields land in the same record as the operation's result and timings.
 */
export function annotateOperationResults(
  data: TelemetryDataLike,
  keys: ReadonlyMap<string, CacheKey>,
  skippedByPhase?: ReadonlySet<string>,
): AnnotateResult {
  let annotated = 0;
  let missing = 0;
  for (const [name, result] of Object.entries(data.operationResults ?? {})) {
    const key = keys.get(name);
    if (!key) {
      if (!skippedByPhase?.has(name)) missing++;
      continue;
    }
    // The entry's types are readonly; Rush builds a fresh object per operation for each entry.
    const writable = result as Record<string, unknown>;
    writable.stateHash = key.stateHash;
    if (key.cacheEntryId !== undefined) writable.cacheEntryId = key.cacheEntryId;
    if (key.cacheable !== undefined) writable.cacheable = key.cacheable;
    if (key.cacheDisabled !== undefined) writable.cacheDisabled = key.cacheDisabled;
    annotated++;
  }
  return { annotated, missing };
}
