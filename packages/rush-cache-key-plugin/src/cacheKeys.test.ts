import { describe, expect, it } from 'vitest';

import {
  annotateOperationResults,
  collectCacheKeys,
  type BuildCacheConfigurationLike,
  type CacheKey,
  type ExecutionRecordLike,
  type OperationLike,
  type ProjectConfigurationLike,
  type ProjectLike,
} from './cacheKeys.js';

function operation(
  packageName: string,
  phase = 'build',
  extra: Partial<OperationLike> = {},
): OperationLike {
  return {
    name: `${packageName} (${phase})`,
    associatedProject: { packageName },
    associatedPhase: { name: `_phase:${phase}` },
    ...extra,
  };
}

const hashed = (stateHash: string, silent = false): ExecutionRecordLike => ({
  silent,
  getStateHash: () => stateHash,
});

/** A build cache that formats IDs like Rush's default pattern, to show which arguments it got. */
function buildCache(enabled = true): BuildCacheConfigurationLike & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    buildCacheEnabled: enabled,
    getCacheEntryId: (options) => {
      calls.push(options);
      return `${options.projectName}-${options.phaseName}-salted(${options.projectStateHash})`;
    },
  };
}

describe('collectCacheKeys', () => {
  it("records each operation's state hash, cache entry ID, and cacheability posture by operation name", () => {
    const cache = buildCache();
    const keys = new Map<string, CacheKey>();
    const result = collectCacheKeys(
      new Map([
        [operation('@scope/a'), hashed('aaa')],
        [operation('b', 'test'), hashed('bbb')],
      ]),
      cache,
      keys,
    );
    expect(result).toEqual({ hashFailures: 0, idFailures: 0 });
    expect(Object.fromEntries(keys)).toEqual({
      '@scope/a (build)': {
        stateHash: 'aaa',
        cacheEntryId: '@scope/a-_phase:build-salted(aaa)',
        cacheable: true,
        cacheDisabled: false,
      },
      'b (test)': {
        stateHash: 'bbb',
        cacheEntryId: 'b-_phase:test-salted(bbb)',
        cacheable: true,
        cacheDisabled: false,
      },
    });
    // The arguments Rush's build cache passes: package name, full phase name, state hash.
    expect(cache.calls[0]).toEqual({
      projectName: '@scope/a',
      phaseName: '_phase:build',
      projectStateHash: 'aaa',
    });
  });

  it('distinguishes cacheable operations, configuration-disabled operations, and non-cacheable no-ops (CK-1)', () => {
    const cache = buildCache();
    const projCacheable: ProjectLike = { packageName: 'cacheable-pkg' };
    const projDisabledPhase: ProjectLike = { packageName: 'chromatic-pkg' };
    const projMissingConfig: ProjectLike = { packageName: 'unconfigured-pkg' };
    const projNoOp: ProjectLike = { packageName: 'noop-pkg' };

    const projectConfigurations = new Map<ProjectLike, ProjectConfigurationLike>([
      [
        projCacheable,
        {
          getCacheDisabledReason: () => undefined,
        },
      ],
      [
        projDisabledPhase,
        {
          getCacheDisabledReason: (tracked, phaseName) =>
            phaseName === '_phase:chromatic' || [...tracked].includes('dist/leaked.js')
              ? 'Caching has been disabled for this command.'
              : undefined,
        },
      ],
      [
        projNoOp,
        {
          getCacheDisabledReason: (_tracked, _phase, isNoOp) => (isNoOp ? undefined : 'disabled'),
        },
      ],
    ]);

    const keys = new Map<string, CacheKey>();
    collectCacheKeys(
      new Map([
        [operation('cacheable-pkg', 'build', { associatedProject: projCacheable }), hashed('h1')],
        [
          operation('chromatic-pkg', 'chromatic', { associatedProject: projDisabledPhase }),
          hashed('h2'),
        ],
        [
          operation('unconfigured-pkg', 'lint', { associatedProject: projMissingConfig }),
          hashed('h3'),
        ],
        [
          operation('noop-pkg', 'build', {
            associatedProject: projNoOp,
            isNoOp: true,
            runner: { cacheable: false, isNoOp: true },
          }),
          hashed('h4'),
        ],
      ]),
      cache,
      keys,
      {
        projectConfigurations,
        inputsSnapshot: {
          getTrackedFileHashesForOperation: () => new Map([['src/index.ts', 'abc']]),
        },
      },
    );

    expect(Object.fromEntries(keys)).toEqual({
      'cacheable-pkg (build)': {
        stateHash: 'h1',
        cacheEntryId: 'cacheable-pkg-_phase:build-salted(h1)',
        cacheable: true,
        cacheDisabled: false,
      },
      'chromatic-pkg (chromatic)': {
        stateHash: 'h2',
        cacheEntryId: 'chromatic-pkg-_phase:chromatic-salted(h2)',
        cacheable: false,
        cacheDisabled: true,
      },
      'unconfigured-pkg (lint)': {
        stateHash: 'h3',
        cacheEntryId: 'unconfigured-pkg-_phase:lint-salted(h3)',
        cacheable: false,
        cacheDisabled: true,
      },
      'noop-pkg (build)': {
        stateHash: 'h4',
        cacheEntryId: 'noop-pkg-_phase:build-salted(h4)',
        cacheable: false,
        cacheDisabled: false,
      },
    });
  });

  it('supports Rush 5.183.0 explicitly outputless plugin operations without rush-project.json', () => {
    const cache = buildCache();
    const projOutputless: ProjectLike = { packageName: 'outputless-pkg' };
    const projDisabledOutputless: ProjectLike = { packageName: 'disabled-outputless-pkg' };
    const projEnvDep: ProjectLike = { packageName: 'env-dep-pkg' };

    const ops = new Map<OperationLike, ExecutionRecordLike>([
      [
        operation('outputless-pkg', 'lint', {
          associatedProject: projOutputless,
          settings: { operationName: '_phase:lint', outputFolderNames: [] },
        }),
        hashed('h-out'),
      ],
      [
        operation('disabled-outputless-pkg', 'lint', {
          associatedProject: projDisabledOutputless,
          settings: {
            operationName: '_phase:lint',
            outputFolderNames: [],
            disableBuildCacheForOperation: true,
          },
        }),
        hashed('h-dis'),
      ],
      [
        operation('env-dep-pkg', 'lint', {
          associatedProject: projEnvDep,
          settings: {
            operationName: '_phase:lint',
            outputFolderNames: [],
            dependsOnEnvVars: ['CI'],
          },
        }),
        hashed('h-env'),
      ],
    ]);

    // Pre-5.183.0 (`allowOutputlessWithoutProjectConfig` unset/false): missing rush-project.json disables all three.
    const pre5183Keys = new Map<string, CacheKey>();
    collectCacheKeys(ops, cache, pre5183Keys, { projectConfigurations: new Map() });
    expect(pre5183Keys.get('outputless-pkg (lint)')).toMatchObject({
      cacheable: false,
      cacheDisabled: true,
    });

    // Rush 5.183.0+ with empty projectConfigurations map (`allowOutputlessWithoutProjectConfig: true`).
    const fallbackKeys = new Map<string, CacheKey>();
    collectCacheKeys(ops, cache, fallbackKeys, {
      projectConfigurations: new Map(),
      allowOutputlessWithoutProjectConfig: true,
    });
    expect(fallbackKeys.get('outputless-pkg (lint)')).not.toHaveProperty('cacheable');
    expect(fallbackKeys.get('outputless-pkg (lint)')).not.toHaveProperty('cacheDisabled');
    expect(fallbackKeys.get('outputless-pkg (lint)')).toHaveProperty('stateHash');
    expect(fallbackKeys.get('disabled-outputless-pkg (lint)')).toMatchObject({
      cacheable: false,
      cacheDisabled: true,
    });
    expect(fallbackKeys.get('env-dep-pkg (lint)')).toMatchObject({
      cacheable: false,
      cacheDisabled: true,
    });

    // Rush 5.183.0+ with a real RushProjectConfiguration static `getCacheDisabledReasonForProject` method
    // (for example, reporting a hotlinked subspace reason).
    class FakeRushProjectConfig implements ProjectConfigurationLike {
      static getCacheDisabledReasonForProject(opts: {
        readonly projectConfiguration: ProjectConfigurationLike | undefined;
        readonly project?: ProjectLike;
      }): string | undefined {
        if (opts.project === projOutputless) {
          return 'Caching has been disabled for this project because it is in a subspace with hotlinked dependencies.';
        }
        return opts.projectConfiguration ? undefined : 'missing config';
      }
      getCacheDisabledReason(): string | undefined {
        return undefined;
      }
    }
    const hostKeys = new Map<string, CacheKey>();
    collectCacheKeys(ops, cache, hostKeys, {
      projectConfigurations: new Map(),
      allowOutputlessWithoutProjectConfig: true,
      getCacheDisabledReasonForProject: FakeRushProjectConfig.getCacheDisabledReasonForProject,
    });
    expect(hostKeys.get('outputless-pkg (lint)')).toMatchObject({
      cacheable: false,
      cacheDisabled: true,
    });
    const projConfigured: ProjectLike = { packageName: 'configured-pkg' };
    const ctorKeys = new Map<string, CacheKey>();
    collectCacheKeys(ops, cache, ctorKeys, {
      projectConfigurations: new Map([[projConfigured, new FakeRushProjectConfig()]]),
      allowOutputlessWithoutProjectConfig: true,
    });
    expect(ctorKeys.get('outputless-pkg (lint)')).toMatchObject({
      cacheable: false,
      cacheDisabled: true,
    });
  });

  it('falls back to operation.settings.disableBuildCacheForOperation when projectConfigurations is absent', () => {
    const keys = new Map<string, CacheKey>();
    collectCacheKeys(
      new Map([
        [
          operation('a', 'chromatic', {
            settings: { disableBuildCacheForOperation: true },
          }),
          hashed('aaa'),
        ],
      ]),
      buildCache(),
      keys,
    );
    expect(keys.get('a (chromatic)')).toEqual({
      stateHash: 'aaa',
      cacheEntryId: 'a-_phase:chromatic-salted(aaa)',
      cacheable: false,
      cacheDisabled: true,
    });
  });

  it('records no cache entry ID or cacheability fields when the build cache is off or not configured', () => {
    for (const cache of [buildCache(false), undefined]) {
      const keys = new Map<string, CacheKey>();
      collectCacheKeys(new Map([[operation('a'), hashed('aaa')]]), cache, keys);
      expect(Object.fromEntries(keys)).toEqual({ 'a (build)': { stateHash: 'aaa' } });
    }
  });

  it('skips silent records, which Rush leaves out of telemetry', () => {
    const keys = new Map<string, CacheKey>();
    collectCacheKeys(new Map([[operation('a'), hashed('aaa', true)]]), buildCache(), keys);
    expect(keys.size).toBe(0);
  });

  it('skips phases outside options.phases and records their names in skippedByPhase', () => {
    const keys = new Map<string, CacheKey>();
    const skipped = new Set<string>();
    collectCacheKeys(
      new Map([
        [operation('a', 'build'), hashed('aaa')],
        [operation('a', 'test'), hashed('bbb')],
      ]),
      buildCache(),
      keys,
      { phases: new Set(['_phase:test']), skippedByPhase: skipped },
    );
    expect([...keys.keys()]).toEqual(['a (test)']);
    expect([...skipped]).toEqual(['a (build)']);
  });

  it('counts a record whose state hash throws, keeps going, and never throws', () => {
    const keys = new Map<string, CacheKey>();
    const noGit: ExecutionRecordLike = {
      getStateHash: () => {
        throw new Error('Git is not available');
      },
    };
    const empty: ExecutionRecordLike = { getStateHash: () => '' };
    const result = collectCacheKeys(
      new Map([
        [operation('a'), noGit],
        [operation('b'), empty],
        [operation('c'), hashed('ccc')],
      ]),
      buildCache(),
      keys,
    );
    expect(result).toEqual({ hashFailures: 2, idFailures: 0, firstError: 'Git is not available' });
    expect([...keys.keys()]).toEqual(['c (build)']);
  });

  it('keeps the state hash and cacheability posture when the cache entry ID throws', () => {
    const keys = new Map<string, CacheKey>();
    const cache: BuildCacheConfigurationLike = {
      buildCacheEnabled: true,
      getCacheEntryId: () => {
        throw new Error('bad pattern');
      },
    };
    const result = collectCacheKeys(new Map([[operation('a'), hashed('aaa')]]), cache, keys);
    expect(result).toEqual({ hashFailures: 0, idFailures: 1, firstError: 'bad pattern' });
    expect(Object.fromEntries(keys)).toEqual({
      'a (build)': { stateHash: 'aaa', cacheable: true, cacheDisabled: false },
    });
  });
});

describe('annotateOperationResults', () => {
  it('adds keys and cacheability flags to matching operation results, ignores phase-skipped ones, and counts unseen ones', () => {
    const data = {
      operationResults: {
        'a (build)': { result: 'Success' },
        'b (chromatic)': { result: 'Success' },
        'c (lint)': { result: 'Success' },
        'd (build)': { result: 'Blocked' },
      },
    };
    const keys = new Map<string, CacheKey>([
      [
        'a (build)',
        { stateHash: 'aaa', cacheEntryId: 'a-id', cacheable: true, cacheDisabled: false },
      ],
      [
        'b (chromatic)',
        { stateHash: 'bbb', cacheEntryId: 'b-id', cacheable: false, cacheDisabled: true },
      ],
    ]);
    expect(annotateOperationResults(data, keys, new Set(['c (lint)']))).toEqual({
      annotated: 2,
      missing: 1,
    });
    expect(data.operationResults).toEqual({
      'a (build)': {
        result: 'Success',
        stateHash: 'aaa',
        cacheEntryId: 'a-id',
        cacheable: true,
        cacheDisabled: false,
      },
      'b (chromatic)': {
        result: 'Success',
        stateHash: 'bbb',
        cacheEntryId: 'b-id',
        cacheable: false,
        cacheDisabled: true,
      },
      'c (lint)': { result: 'Success' },
      'd (build)': { result: 'Blocked' },
    });
  });

  it('does nothing to an entry without operation results', () => {
    expect(annotateOperationResults({}, new Map())).toEqual({ annotated: 0, missing: 0 });
  });
});
