import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bench, describe } from 'vitest';

import {
  explainPriorities,
  generateConfigFromTelemetry,
  loadWorkspaceModel,
  type RushProjectLike,
} from './cli.js';
import { readOptions, type OperationPriorityOptions } from './options.js';
import { compareOrdinal } from './order.js';
import { applyPriorities, restoreWeights, type ExecutionRecordLike } from './priority.js';
import { realTmpDir } from './testing/realTmpDir.js';

// Speed of the plugin's in-process scheduling, options validation, critical-path explanation, and
// telemetry p50 aggregation at enterprise monorepo scale: 400 projects, 5 phases (2,000 operation
// records), 16-hop layered DAG (~2,200 workspace edges), and 4,000 telemetry operation results.
// Each workload is run once at collection and its result checked so a broken no-op fails
// immediately instead of reporting a fast benchmark.

const require = createRequire(import.meta.url);

function findAsyncOperationQueue(): {
  AsyncOperationQueue: new (
    records: Iterable<BenchRecord>,
    sortFn: (a: BenchRecord, b: BenchRecord) => number,
  ) => unknown;
  OperationStatus: { Ready: unknown; Waiting: unknown };
} {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(dir, 'rush.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('no rush.json above this package');
    dir = parent;
  }
  const rushVersion = /"rushVersion"\s*:\s*"([^"]+)"/.exec(
    fs.readFileSync(path.join(dir, 'rush.json'), 'utf8'),
  )?.[1];
  const opsDir = path.join(
    dir,
    'common/temp/install-run',
    `@microsoft+rush@${rushVersion}`,
    'node_modules/@microsoft/rush-lib/lib-commonjs/logic/operations',
  );
  return {
    AsyncOperationQueue: require(path.join(opsDir, 'AsyncOperationQueue.js')).AsyncOperationQueue,
    OperationStatus: require(path.join(opsDir, 'OperationStatus.js')).OperationStatus,
  };
}

const { AsyncOperationQueue, OperationStatus } = findAsyncOperationQueue();

const PROJECTS = 400;
const LAYERS = 16;
const PHASES = [
  '_phase:build',
  '_phase:typecheck',
  '_phase:lint',
  '_phase:test',
  '_phase:publish-check',
] as const;

interface BenchRecord extends ExecutionRecordLike {
  name: string;
  weight: number;
  status: unknown;
  criticalPathLength: number | undefined;
  dependencies: Set<BenchRecord>;
  consumers: Set<BenchRecord>;
}

const scratchRoot = realTmpDir('rush-op-priority-bench-');
process.on('exit', () => fs.rmSync(scratchRoot, { recursive: true, force: true }));

// Build deterministic 400-project 16-layer workspace topology (~2,200 workspace edges)
const projectNames = Array.from({ length: PROJECTS }, (_, i) => {
  const layer = Math.floor((i * LAYERS) / PROJECTS);
  return i % 3 === 0 ? `@scope/pkg-${layer}-${i}` : `app-${layer}-${i}`;
});

const depsByProject = new Map<string, string[]>();
for (let i = 0; i < PROJECTS; i++) {
  const layer = Math.floor((i * LAYERS) / PROJECTS);
  const deps: string[] = [];
  if (layer > 0) {
    const prevStart = Math.floor(((layer - 1) * PROJECTS) / LAYERS);
    const prevSpan = Math.max(1, Math.floor(PROJECTS / LAYERS));
    for (let k = 0; k < 5; k++) {
      deps.push(projectNames[prevStart + ((i * 7 + k * 3) % prevSpan)]!);
    }
    if (layer > 1) {
      deps.push(projectNames[(i * 11) % prevStart]!);
    }
  }
  depsByProject.set(projectNames[i]!, [...new Set(deps)].sort(compareOrdinal));
}

// Configure ~600 priority entries + ~160 slotWeight entries across phases
const prioritiesConfig: Record<string, Record<string, number>> = {
  '_phase:build': {},
  '_phase:typecheck': {},
  '_phase:lint': {},
  '_phase:test': {},
};
const slotWeightsConfig: Record<string, Record<string, number>> = {
  '_phase:test': {},
};

for (let i = 0; i < PROJECTS; i++) {
  const pkg = projectNames[i]!;
  if (i % 2 === 0) prioritiesConfig['_phase:build']![pkg] = 10 + ((i * 17) % 85);
  if (i % 2 === 0) prioritiesConfig['_phase:test']![pkg] = 15 + ((i * 29) % 210);
  if (i % 4 === 0) prioritiesConfig['_phase:typecheck']![pkg] = 12 + ((i * 13) % 65);
  if (i % 4 === 1) prioritiesConfig['_phase:lint']![pkg] = 10 + ((i * 11) % 50);
  if (i % 5 === 0) slotWeightsConfig['_phase:test']![pkg] = (i % 3) + 2;
}

const benchOptionsRaw: OperationPriorityOptions = {
  supportedRushVersions: ['5.181.0', '5.182.1', '5.183.0'],
  source: 'synthetic 400-project benchmark fixture',
  minParallelism: { '_phase:test': 6 },
  cobuildJitter: { enabled: true, maxJitterSeconds: 3, fanOutThreshold: 3 },
  priorities: prioritiesConfig,
  slotWeights: slotWeightsConfig,
};

// Materialize command-line.json & telemetry fixtures in scratchRoot
const rushConfigDir = path.join(scratchRoot, 'common', 'config', 'rush');
fs.mkdirSync(rushConfigDir, { recursive: true });
fs.writeFileSync(
  path.join(rushConfigDir, 'command-line.json'),
  JSON.stringify(
    {
      phases: [
        { name: '_phase:build', dependencies: { upstream: ['_phase:build'] } },
        { name: '_phase:typecheck', dependencies: { upstream: ['_phase:build'] } },
        { name: '_phase:lint' },
        {
          name: '_phase:test',
          dependencies: { self: ['_phase:build'], upstream: ['_phase:build'] },
        },
        { name: '_phase:publish-check', dependencies: { self: ['_phase:build'] } },
      ],
      commands: [
        {
          commandKind: 'phased',
          name: 'verify',
          phases: [
            '_phase:build',
            '_phase:typecheck',
            '_phase:lint',
            '_phase:test',
            '_phase:publish-check',
          ],
        },
      ],
    },
    null,
    2,
  ),
);

const rushProjects: RushProjectLike[] = projectNames.map((packageName) => ({
  packageName,
  projectFolder: path.join(scratchRoot, 'packages', packageName.replace('@scope/', '')),
  dependencyProjects: (depsByProject.get(packageName) ?? []).map((dep) => ({ packageName: dep })),
  packageJson: {
    scripts: {
      '_phase:build': 'tsdown',
      '_phase:typecheck': 'tsc --noEmit',
      '_phase:lint': 'oxlint .',
      '_phase:test': 'vitest run',
      '_phase:publish-check': 'publint',
    },
  },
}));

const workspaceModel = loadWorkspaceModel({
  rushJsonFolder: scratchRoot,
  commonRushConfigFolder: rushConfigDir,
  rushConfigurationJson: { rushVersion: '5.181.0' },
  projects: rushProjects,
});

const telemetryDir = path.join(scratchRoot, 'telemetry');
fs.mkdirSync(telemetryDir, { recursive: true });
for (let runIdx = 0; runIdx < 10; runIdx++) {
  const operationResults: Record<string, object> = {};
  for (let i = 0; i < PROJECTS; i++) {
    const pkg = projectNames[i]!;
    operationResults[`${pkg} (test)`] = {
      nonCachedDurationMs: (15 + ((i * 29 + runIdx) % 210)) * 1000,
      wasExecutedOnThisMachine: true,
      result: 'Success',
    };
  }
  fs.writeFileSync(
    path.join(telemetryDir, `telemetry-${runIdx}.json`),
    JSON.stringify([{ name: 'test', operationResults }]),
  );
}

function createIterationRecords(): BenchRecord[] {
  const byKey = new Map<string, BenchRecord>();
  for (const phaseName of PHASES) {
    for (const pkg of projectNames) {
      const shortPhase = phaseName.replace('_phase:', '');
      const rec: BenchRecord = {
        name: `${pkg} (${shortPhase})`,
        associatedProject: { packageName: pkg },
        associatedPhase: { name: phaseName },
        runner: {},
        enabled: true,
        weight: 1,
        status: OperationStatus.Ready,
        criticalPathLength: undefined,
        dependencies: new Set(),
        consumers: new Set(),
      };
      byKey.set(`${pkg}\0${phaseName}`, rec);
    }
  }
  for (const pkg of projectNames) {
    const deps = depsByProject.get(pkg)!;
    const selfBuild = byKey.get(`${pkg}\0_phase:build`)!;
    for (const selfConsumerPhase of ['_phase:test', '_phase:publish-check']) {
      const target = byKey.get(`${pkg}\0${selfConsumerPhase}`)!;
      target.dependencies.add(selfBuild);
      selfBuild.consumers.add(target);
      target.status = OperationStatus.Waiting;
    }
    for (const dep of deps) {
      const depBuild = byKey.get(`${dep}\0_phase:build`)!;
      for (const downstreamPhase of ['_phase:build', '_phase:typecheck', '_phase:test']) {
        const target = byKey.get(`${pkg}\0${downstreamPhase}`)!;
        target.dependencies.add(depBuild);
        depBuild.consumers.add(target);
        target.status = OperationStatus.Waiting;
      }
    }
  }
  const records = [...byKey.values()];
  records.sort((a, b) => compareOrdinal(a.name, b.name));
  return records;
}

const cobuildEnv = {
  RUSH_COBUILD_CONTEXT_ID: 'bench-ctx-1',
  RUSH_COBUILD_RUNNER_ID: 'runner-3',
};

function expectTrue(condition: boolean, message: string): void {
  if (!condition) throw new Error(`benchmark invariant failed: ${message}`);
}

// Pre-collection invariant checks
{
  const parsed = readOptions(benchOptionsRaw);
  expectTrue(parsed.ok, 'readOptions must accept benchOptionsRaw');

  const records = createIterationRecords();
  expectTrue(records.length === PROJECTS * PHASES.length, 'expected 2,000 records');
  const applied = applyPriorities(records, prioritiesConfig, {
    slotWeights: slotWeightsConfig,
    minParallelism: benchOptionsRaw.minParallelism,
    maxParallelism: 16,
  });
  // eslint-disable-next-line no-new
  new AsyncOperationQueue(records, (a, b) => a.criticalPathLength! - b.criticalPathLength!);
  const restored = restoreWeights(applied, { maxParallelism: 16, slotWeights: slotWeightsConfig });
  expectTrue(restored.unordered.length === 0, 'all prioritized ops must be ordered');
  expectTrue(
    restored.ordered.length === 600,
    `expected 600 ordered ops, got ${restored.ordered.length}`,
  );

  const explained = explainPriorities({
    workspace: workspaceModel,
    options: benchOptionsRaw,
    commandName: 'verify',
    parallelism: 16,
  });
  expectTrue(
    explained.ok && explained.report.activeOperations === 2000,
    'explain verify 2,000 ops',
  );

  const generated = generateConfigFromTelemetry({
    telemetryDir,
    minSeconds: 20,
    workspace: workspaceModel,
  });
  expectTrue(generated.ok && generated.samplesUsed === 4000, 'telemetry 4,000 samples');
}

describe('options & iteration hooks (2,000 operations)', () => {
  const prebuiltRecords = createIterationRecords();
  for (const rec of prebuiltRecords) rec.criticalPathLength = 250;

  bench('readOptions validation (600 priorities + 80 slotWeights)', () => {
    readOptions(benchOptionsRaw);
  });

  bench('applyPriorities + restoreWeights hook overhead only (pre-built 2,000 ops)', () => {
    const applied = applyPriorities(prebuiltRecords, prioritiesConfig, {
      slotWeights: slotWeightsConfig,
      minParallelism: benchOptionsRaw.minParallelism,
      maxParallelism: 16,
    });
    restoreWeights(applied, { maxParallelism: 16, slotWeights: slotWeightsConfig });
    for (const rec of prebuiltRecords) rec.weight = 1;
  });

  bench('applyPriorities + AsyncOperationQueue CPL sort + restoreWeights (2,000 ops)', () => {
    const records = createIterationRecords();
    const applied = applyPriorities(records, prioritiesConfig, {
      slotWeights: slotWeightsConfig,
      minParallelism: benchOptionsRaw.minParallelism,
      maxParallelism: 16,
    });
    // eslint-disable-next-line no-new
    new AsyncOperationQueue(records, (a, b) => a.criticalPathLength! - b.criticalPathLength!);
    restoreWeights(applied, { maxParallelism: 16, slotWeights: slotWeightsConfig });
  });

  bench('applyPriorities with cobuildJitter (FNV-1a + fan-out check) + restoreWeights (2,000 ops)', () => {
    const applied = applyPriorities(prebuiltRecords, prioritiesConfig, {
      slotWeights: slotWeightsConfig,
      cobuildJitter: benchOptionsRaw.cobuildJitter,
      env: cobuildEnv,
    });
    restoreWeights(applied, { maxParallelism: 16, slotWeights: slotWeightsConfig });
    for (const rec of prebuiltRecords) rec.weight = 1;
  });
});

describe('diagnostics & telemetry CLI', () => {
  bench('explainPriorities (--explain --command verify, 400 projects x 5 phases)', () => {
    explainPriorities({
      workspace: workspaceModel,
      options: benchOptionsRaw,
      commandName: 'verify',
      parallelism: 16,
    });
  });

  bench('generateConfigFromTelemetry (--from-telemetry, 10 files / 4,000 op results)', () => {
    generateConfigFromTelemetry({
      telemetryDir,
      minSeconds: 20,
      workspace: workspaceModel,
    });
  });
});
