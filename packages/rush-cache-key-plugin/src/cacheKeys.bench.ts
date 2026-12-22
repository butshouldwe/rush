import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bench, describe } from 'vitest';
import {
  annotateOperationResults,
  collectCacheKeys,
  type BuildCacheConfigurationLike,
  type CacheKey,
  type ExecutionRecordLike,
  type OperationLike,
} from './cacheKeys.js';
import {
  SYNTHETIC_EDGE_COUNT,
  SYNTHETIC_PROJECT_COUNT,
  SYNTHETIC_SPINE_HOPS,
  buildSyntheticMonorepo,
} from './testing/syntheticMonorepo.js';

// Speed of cache-key collection (with rush-lib's real CacheEntryId pattern formatter) and
// telemetry annotation across 2,000 operations (400 projects x 5 phases).

const require = createRequire(import.meta.url);

function findRushLib(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(dir, 'rush.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('no rush.json above this package');
    dir = parent;
  }
  const rushJson = fs.readFileSync(path.join(dir, 'rush.json'), 'utf8');
  const rushVersion = /"rushVersion"\s*:\s*"([^"]+)"/.exec(rushJson)?.[1];
  if (!rushVersion) throw new Error('rush.json has no rushVersion');
  return path.join(
    dir,
    'common/temp/install-run',
    `@microsoft+rush@${rushVersion}`,
    'node_modules/@microsoft/rush-lib',
  );
}

const { CacheEntryId } = require(
  path.join(findRushLib(), 'lib-commonjs/logic/buildCache/CacheEntryId.js'),
) as {
  CacheEntryId: {
    parsePattern(
      pattern?: string,
    ): (options: { projectName: string; phaseName: string; projectStateHash: string }) => string;
  };
};

const formatCacheEntryId = CacheEntryId.parsePattern(
  '[projectName:normalize]_[phaseName:trimPrefix]_[hash]',
);
const CACHE_SALT = 'ci-cache-salt-v1';

const buildCache: BuildCacheConfigurationLike = {
  buildCacheEnabled: true,
  getCacheEntryId: ({ projectName, phaseName, projectStateHash }) => {
    const salted = createHash('sha1')
      .update(projectStateHash)
      .update(':')
      .update(CACHE_SALT)
      .digest('hex');
    return formatCacheEntryId({ projectName, phaseName, projectStateHash: salted });
  },
};

const topology = buildSyntheticMonorepo();
const PHASES = [
  '_phase:build',
  '_phase:test',
  '_phase:typecheck',
  '_phase:lint',
  '_phase:chromatic',
] as const;

const records = new Map<OperationLike, ExecutionRecordLike>();
const operationNames: string[] = [];

for (const project of topology.projects) {
  for (const phase of PHASES) {
    const shortPhase = phase.replace(/^_phase:/, '');
    const name = `${project.packageName} (${shortPhase})`;
    const stateHash = createHash('sha1').update(`${name}:${project.depth}`).digest('hex');
    const operation: OperationLike = {
      name,
      associatedProject: { packageName: project.packageName },
      associatedPhase: { name: phase },
    };
    const record: ExecutionRecordLike = {
      silent: false,
      getStateHash: () => stateHash,
    };
    records.set(operation, record);
    operationNames.push(name);
  }
}

const precollectedKeys = new Map<string, CacheKey>();
const initialCollect = collectCacheKeys(records, buildCache, precollectedKeys);

function freshTelemetryEntry(): { operationResults: Record<string, Record<string, unknown>> } {
  const operationResults: Record<string, Record<string, unknown>> = {};
  for (const name of operationNames) {
    operationResults[name] = {
      result: 'SUCCESS',
      nonCachedDurationMs: 1200,
    };
  }
  return { operationResults };
}

// Pre-built pool of telemetry records whose fields get overwritten on each benchmark iteration,
// isolating `annotateOperationResults` from unrelated fixture setup work while still exercising
// object-property writes on all 2,000 entries.
const reusableTelemetry = freshTelemetryEntry();

function expectEqual(actual: unknown, expected: unknown, what: string): void {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

expectEqual(topology.projects.length, SYNTHETIC_PROJECT_COUNT, 'project count');
expectEqual(topology.edgeCount, SYNTHETIC_EDGE_COUNT, 'workspace edge count');
expectEqual(topology.maxDepth, SYNTHETIC_SPINE_HOPS, 'max DAG depth');
expectEqual(records.size, 2_000, 'execution record count');
expectEqual(initialCollect.hashFailures, 0, 'hash failures');
expectEqual(initialCollect.idFailures, 0, 'id failures');
expectEqual(precollectedKeys.size, 2_000, 'collected cache keys');

const initialAnnotate = annotateOperationResults(freshTelemetryEntry(), precollectedKeys);
expectEqual(initialAnnotate.annotated, 2_000, 'annotated telemetry entries');
expectEqual(initialAnnotate.missing, 0, 'missing telemetry entries');

describe('cacheKeys', () => {
  bench(`collectCacheKeys + getCacheEntryId over ${records.size} records (400 projects x 5 phases)`, () => {
    const into = new Map<string, CacheKey>();
    const res = collectCacheKeys(records, buildCache, into);
    if (res.hashFailures !== 0 || into.size !== records.size) {
      throw new Error('collectCacheKeys failed');
    }
  });

  bench(`annotateOperationResults over ${operationNames.length} telemetry entries`, () => {
    const res = annotateOperationResults(reusableTelemetry, precollectedKeys);
    if (res.annotated !== operationNames.length || res.missing !== 0) {
      throw new Error('annotateOperationResults failed');
    }
  });

  bench(`configureIteration + beforeLog end to end over ${records.size} operations`, () => {
    const into = new Map<string, CacheKey>();
    collectCacheKeys(records, buildCache, into);
    const telemetry = freshTelemetryEntry();
    const res = annotateOperationResults(telemetry, into);
    if (res.annotated !== records.size) throw new Error('end-to-end cache key pass failed');
  });
});
