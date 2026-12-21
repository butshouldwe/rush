import { createHash } from 'node:crypto';
import { bench, describe } from 'vitest';
import {
  annotateOperationResults,
  collectCacheKeys,
  type BuildCacheConfigurationLike,
  type CacheKey,
  type ExecutionRecordLike,
  type InputsSnapshotLike,
  type OperationLike,
  type ProjectConfigurationLike,
  type ProjectLike,
} from './cacheKeys.js';

// Speed of per-iteration cache-key collection and telemetry annotation across a large Rush
// verification graph: 400 projects x 5 phases = 2,000 operations.

const PROJECTS = 400;
const PHASES = [
  '_phase:build',
  '_phase:test',
  '_phase:lint',
  '_phase:typecheck',
  '_phase:chromatic',
] as const;

const records = new Map<OperationLike, ExecutionRecordLike>();
const projectConfigurations = new Map<ProjectLike, ProjectConfigurationLike>();
const emptyTracked = new Map<string, string>();
const inputsSnapshot: InputsSnapshotLike = {
  getTrackedFileHashesForOperation: () => emptyTracked,
};
const operationNames: string[] = [];

for (let p = 0; p < PROJECTS; p++) {
  const project: ProjectLike = { packageName: `@scope/pkg-${p}` };
  if (p >= 10) {
    projectConfigurations.set(project, {
      getCacheDisabledReason: (_files, phaseName, isNoOp) => {
        if (isNoOp) return undefined;
        if (phaseName === '_phase:chromatic') return 'disabled for chromatic';
        return undefined;
      },
    });
  }
  for (const phaseName of PHASES) {
    const short = phaseName.slice('_phase:'.length);
    const name = `${project.packageName} (${short})`;
    operationNames.push(name);
    const isNoOp = phaseName === '_phase:typecheck' && p % 16 === 0;
    const hash = createHash('sha1').update(name).digest('hex');
    records.set(
      {
        name,
        associatedProject: project,
        associatedPhase: { name: phaseName },
        isNoOp,
        runner: { cacheable: !isNoOp, isNoOp },
      },
      { silent: false, getStateHash: () => hash },
    );
  }
}

const buildCache: BuildCacheConfigurationLike = {
  buildCacheEnabled: true,
  getCacheEntryId: ({ projectName, phaseName, projectStateHash }) => {
    const salted = createHash('sha1').update(`${projectStateHash}:salt`).digest('hex');
    return `${projectName.replace('/', '+')}-${phaseName.replace(':', '_')}-${salted}`;
  },
};

function makeTelemetry(): { operationResults: Record<string, Record<string, unknown>> } {
  const operationResults: Record<string, Record<string, unknown>> = {};
  for (const name of operationNames) operationResults[name] = { result: 'Success' };
  return { operationResults };
}

const checkKeys = new Map<string, CacheKey>();
collectCacheKeys(records, buildCache, checkKeys, { projectConfigurations, inputsSnapshot });
const checkTelemetry = makeTelemetry();
const checkRes = annotateOperationResults(checkTelemetry, checkKeys);
if (checkRes.annotated !== operationNames.length || checkRes.missing !== 0) {
  throw new Error(`benchmark fixture mismatch: ${JSON.stringify(checkRes)}`);
}

describe('cache-key telemetry hooks (2,000 operations)', () => {
  bench('collectCacheKeys across 2,000 operations (SHA-1 IDs + cacheability)', () => {
    const into = new Map<string, CacheKey>();
    collectCacheKeys(records, buildCache, into, { projectConfigurations, inputsSnapshot });
  });

  bench('collectCacheKeys + annotateOperationResults end to end (2,000 operations)', () => {
    const into = new Map<string, CacheKey>();
    collectCacheKeys(records, buildCache, into, { projectConfigurations, inputsSnapshot });
    annotateOperationResults(makeTelemetry(), into);
  });
});
