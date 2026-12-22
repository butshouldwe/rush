import { bench, describe } from 'vitest';
import { buildImpactGraph, computeImpact, type FileSystemReader } from './graph.js';
import { formatGithubOutputs } from './jsonFile.js';
import { runImpact } from './run.js';
import {
  ExitCode,
  type ProcessResult,
  type ProcessRunner,
  type ProjectNodeInput,
  type RushConfigurationInput,
} from './types.js';

// Speed of `@butshouldwe/rush-impact-plugin` on a deterministic monorepo topology shaped like a
// 400-project enterprise Rush workspace: 400 projects, 2,200 workspace + rig edges across 16 DAG
// layers (including nested projects), 50 deploy-*.json scenarios, and 500–2,000 changed files.
// Every git call in the end-to-end bench is answered from memory so CodSpeed simulation measures
// deterministic in-process instructions. Speed is reported, never enforced (Valgrind Callgrind
// slows wall-clock time ~17x while counting exact CPU instructions); each workload is run once at
// collection and its output verified so a broken no-op cannot masquerade as a fast benchmark.

const PROJECT_COUNT = 400;
const LAYER_COUNT = 16;
const TARGET_EDGES = 2_200;
const DEPLOY_SCENARIO_COUNT = 50;
const CHANGED_500 = 500;
const CHANGED_2000 = 2_000;

const CATEGORIES = [
  'rigs',
  'packages/core',
  'packages/shared',
  'design-system',
  'react-components',
  'node-components',
  'tools',
  'apps',
] as const;

function makeSyntheticWorkspace(): {
  rushConfig: RushConfigurationInput;
  reader: FileSystemReader;
  edgeCount: number;
} {
  const files: Record<string, string> = {};
  const deployFiles: string[] = [];
  const projects: Array<{
    packageName: string;
    projectFolder: string;
    projectRelativeFolder: string;
    deps: Set<string>;
    tags: string[];
    scripts: Record<string, string>;
  }> = [];

  for (let i = 0; i < PROJECT_COUNT; i++) {
    const layer = Math.floor((i * LAYER_COUNT) / PROJECT_COUNT);
    const cat =
      layer === 0
        ? 'rigs'
        : layer >= LAYER_COUNT - 2
          ? 'apps'
          : CATEGORIES[(layer % (CATEGORIES.length - 2)) + 1]!;
    // Include nested Rush project folders on every 25th package to exercise longest-prefix trie depth.
    const relFolder =
      i > 0 && i % 25 === 0
        ? `${projects[i - 1]!.projectRelativeFolder}/nested-${i}`
        : `${cat}/pkg-${String(i).padStart(3, '0')}`;
    const packageName =
      layer >= LAYER_COUNT - 2
        ? `app-${String(i).padStart(3, '0')}`
        : `@scope/pkg-${String(i).padStart(3, '0')}`;
    projects.push({
      packageName,
      projectFolder: `/repo/${relFolder}`,
      projectRelativeFolder: relFolder,
      deps: new Set<string>(),
      tags: layer >= LAYER_COUNT - 2 ? ['deployable', 'app'] : ['library', `layer-${layer}`],
      scripts: {
        '_phase:build': 'tsdown',
        ...(i % 5 === 0 ? { '_phase:test': '' } : { '_phase:test': 'vitest run' }),
        ...(layer >= LAYER_COUNT - 2 ? { start: 'node dist/server.js' } : {}),
      },
    });
  }

  // Deterministic DAG with exactly TARGET_EDGES (2,200) workspace + rig edges across layers.
  let edgeCount = 0;
  // First wire 60 rig inheritance edges via config/rig.json into layer-0 rigs.
  const rigCount = Math.floor(PROJECT_COUNT / LAYER_COUNT);
  for (let i = rigCount; i < PROJECT_COUNT && edgeCount < 60; i += 5) {
    const rigPkg = projects[i % rigCount]!;
    files[`${projects[i]!.projectFolder}/config/rig.json`] = JSON.stringify({
      rigPackageName: rigPkg.packageName,
      rigProfile: 'default',
    });
    projects[i]!.deps.add(rigPkg.packageName);
    edgeCount++;
  }

  // Fill remaining workspace dependency edges strictly from higher layers to lower layers (DAG).
  let stride = 1;
  while (edgeCount < TARGET_EDGES) {
    for (let i = rigCount; i < PROJECT_COUNT && edgeCount < TARGET_EDGES; i++) {
      const myLayer = Math.floor((i * LAYER_COUNT) / PROJECT_COUNT);
      const upstreamBound = Math.floor((myLayer * PROJECT_COUNT) / LAYER_COUNT);
      if (upstreamBound <= 0) continue;
      const targetIndex = (i * 31 + stride * 17) % upstreamBound;
      const targetName = projects[targetIndex]!.packageName;
      if (!projects[i]!.deps.has(targetName)) {
        projects[i]!.deps.add(targetName);
        edgeCount++;
      }
    }
    stride++;
  }

  for (let s = 0; s < DEPLOY_SCENARIO_COUNT; s++) {
    const appPkg = projects[PROJECT_COUNT - 1 - s]!;
    const fileName = `deploy-${appPkg.packageName}.json`;
    deployFiles.push(fileName);
    files[`/repo/common/config/rush/${fileName}`] = JSON.stringify({
      deploymentProjectNames: [appPkg.packageName],
    });
  }

  const nodeInputs: ProjectNodeInput[] = projects.map((p) => ({
    packageName: p.packageName,
    projectFolder: p.projectFolder,
    projectRelativeFolder: p.projectRelativeFolder,
    dependencyProjects: [...p.deps].map((packageName) => ({ packageName })),
    tags: p.tags,
    packageJson: { scripts: p.scripts },
  }));

  const reader: FileSystemReader = {
    readTextIfExists: (filePath) => files[filePath.replaceAll('\\', '/')],
    listDirIfExists: (dirPath) =>
      dirPath.replaceAll('\\', '/') === '/repo/common/config/rush' ? deployFiles : [],
  };

  return {
    rushConfig: {
      rushJsonFolder: '/repo',
      commonRushConfigFolder: '/repo/common/config/rush',
      projects: nodeInputs,
    },
    reader,
    edgeCount,
  };
}

const { rushConfig, reader, edgeCount } = makeSyntheticWorkspace();
const graph = buildImpactGraph(rushConfig, reader);

const changedPaths500 = Array.from({ length: CHANGED_500 }, (_, i) => {
  // Touch 12 mid-tree projects across 500 files.
  const proj = rushConfig.projects[120 + (i % 12)]!;
  return `${proj.projectRelativeFolder}/src/module-${i}.ts`;
});

const changedPaths2000 = Array.from({ length: CHANGED_2000 }, (_, i) => {
  const proj = rushConfig.projects[(i * 7) % PROJECT_COUNT]!;
  return `${proj.projectRelativeFolder}/src/feature-${i % 13}/file-${i}.tsx`;
});

const OID_A = 'a'.repeat(40);
const OID_B = 'b'.repeat(40);
const rawDiff500 = Buffer.from(
  changedPaths500.map((p) => `:100644 100644 ${OID_A} ${OID_B} M\0${p}\0`).join(''),
);

function ok(stdout: Buffer | string = ''): ProcessResult {
  return { status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
}

const fakeExec: ProcessRunner = (_bin, args) => {
  if (args[0] === 'rev-parse') return ok('true\n');
  if (args[0] === 'merge-base') return ok(`${OID_A}\n`);
  if (args.includes('diff-index')) return ok(rawDiff500);
  if (args[0] === 'ls-files') return ok('');
  throw new Error(`unexpected git call in benchmark: ${args.join(' ')}`);
};

const quietIo = { out: () => {}, err: () => {} };

function assertCondition(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Benchmark invariant failed: ${message}`);
}

assertCondition(graph.projects.length === PROJECT_COUNT, `expected ${PROJECT_COUNT} projects`);
assertCondition(edgeCount === TARGET_EDGES, `expected ${TARGET_EDGES} edges, got ${edgeCount}`);
assertCondition(graph.rigEdges.length > 0, 'expected discovered rig.json edges');

const sampleReport = computeImpact(graph, {
  scope: { kind: 'working-tree', base: 'origin/main', mergeBase: OID_A },
  changedFiles: changedPaths500,
  closure: 'dependents',
});
assertCondition(sampleReport.packageNames.length > 12, 'expected transitive dependents');

const bothSample = computeImpact(graph, {
  scope: { kind: 'working-tree', base: 'origin/main', mergeBase: OID_A },
  changedFiles: changedPaths500,
  closure: 'both',
  filterScripts: ['_phase:test'],
  includeDeployScenarios: true,
  reader,
});
assertCondition(
  (bothSample.deployScenarios?.length ?? 0) > 0 && formatGithubOutputs(bothSample).length > 0,
  'expected deploy scenarios and formatted GitHub outputs',
);

const e2e = runImpact({
  rushConfiguration: rushConfig,
  base: 'origin/main',
  deployScenarios: true,
  json: true,
  io: quietIo,
  exec: fakeExec,
  reader,
  graph,
});
assertCondition(e2e.exitCode === ExitCode.Ok && e2e.report !== null, 'e2e runImpact succeeded');

describe('attribution & graph construction (400 projects, 2,200 edges)', () => {
  bench(`attribute ${CHANGED_2000} paths via longest-prefix segment trie`, () => {
    let sum = 0;
    for (let i = 0; i < changedPaths2000.length; i++) {
      sum += graph.prefixMatcher.match(changedPaths2000[i]!);
    }
    if (sum < 0) throw new Error('unreachable');
  });

  bench(`build impact graph (${PROJECT_COUNT} projects, ${TARGET_EDGES} edges + rig.json)`, () => {
    buildImpactGraph(rushConfig, reader);
  });
});

describe('impact closure & CI matrix generation (400 projects, 2,200 edges)', () => {
  bench(`dependents closure over ${CHANGED_500} changed files`, () => {
    computeImpact(graph, {
      scope: { kind: 'working-tree', base: 'origin/main', mergeBase: OID_A },
      changedFiles: changedPaths500,
      closure: 'dependents',
    });
  });

  bench(`both closure + filters + ${DEPLOY_SCENARIO_COUNT} deploy scenarios + github outputs`, () => {
    const report = computeImpact(graph, {
      scope: { kind: 'working-tree', base: 'origin/main', mergeBase: OID_A },
      changedFiles: changedPaths500,
      closure: 'both',
      filterScripts: ['_phase:test'],
      includeDeployScenarios: true,
      reader,
    });
    formatGithubOutputs(report);
  });

  bench(`end-to-end runImpact (diff-index parse + closure + JSON, ${CHANGED_500} files)`, () => {
    runImpact({
      rushConfiguration: rushConfig,
      base: 'origin/main',
      deployScenarios: true,
      json: true,
      io: quietIo,
      exec: fakeExec,
      reader,
      graph,
    });
  });
});
