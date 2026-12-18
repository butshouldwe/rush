import { describe, expect, it } from 'vitest';

import {
  annotateOperationResults,
  collectCacheKeys,
  type BuildCacheConfigurationLike,
  type CacheKey,
  type ExecutionRecordLike,
  type OperationLike,
} from './cacheKeys.js';

function operation(packageName: string, phase = 'build'): OperationLike {
  return {
    name: `${packageName} (${phase})`,
    associatedProject: { packageName },
    associatedPhase: { name: `_phase:${phase}` },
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
  it("records each operation's state hash and the build cache entry ID, by operation name", () => {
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
      },
      'b (test)': { stateHash: 'bbb', cacheEntryId: 'b-_phase:test-salted(bbb)' },
    });
    // The arguments Rush's build cache passes: package name, full phase name, state hash.
    expect(cache.calls[0]).toEqual({
      projectName: '@scope/a',
      phaseName: '_phase:build',
      projectStateHash: 'aaa',
    });
  });

  it('records no cache entry ID when the build cache is off or not configured', () => {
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

  it('keeps the state hash when the cache entry ID throws', () => {
    const keys = new Map<string, CacheKey>();
    const cache: BuildCacheConfigurationLike = {
      buildCacheEnabled: true,
      getCacheEntryId: () => {
        throw new Error('bad pattern');
      },
    };
    const result = collectCacheKeys(new Map([[operation('a'), hashed('aaa')]]), cache, keys);
    expect(result).toEqual({ hashFailures: 0, idFailures: 1, firstError: 'bad pattern' });
    expect(Object.fromEntries(keys)).toEqual({ 'a (build)': { stateHash: 'aaa' } });
  });
});

describe('annotateOperationResults', () => {
  it('adds the keys to the matching operation results and counts the rest', () => {
    const data = {
      operationResults: {
        'a (build)': { result: 'Success' },
        'b (build)': { result: 'FromCache' },
        'c (build)': { result: 'Blocked' },
      },
    };
    const keys = new Map<string, CacheKey>([
      ['a (build)', { stateHash: 'aaa', cacheEntryId: 'a-id' }],
      ['b (build)', { stateHash: 'bbb' }],
    ]);
    expect(annotateOperationResults(data, keys)).toEqual({ annotated: 2, missing: 1 });
    expect(data.operationResults).toEqual({
      'a (build)': { result: 'Success', stateHash: 'aaa', cacheEntryId: 'a-id' },
      'b (build)': { result: 'FromCache', stateHash: 'bbb' },
      'c (build)': { result: 'Blocked' },
    });
  });

  it('does nothing to an entry without operation results', () => {
    expect(annotateOperationResults({}, new Map())).toEqual({ annotated: 0, missing: 0 });
  });
});
