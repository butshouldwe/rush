import fs from 'node:fs';
import path from 'node:path';
import { bench, describe } from 'vitest';
import { monorepoMarkdown, projectMarkdown } from './report.js';
import { buildRollup } from './rollup.js';
import { baseScope, parseProcessUsage, treeActivity } from './scan.js';
import { realTmpDir } from './testing/realTmpDir.js';
import {
  SYNTHETIC_EDGE_COUNT,
  SYNTHETIC_PROJECT_COUNT,
  SYNTHETIC_SPINE_HOPS,
  buildSyntheticMonorepo,
} from './testing/syntheticMonorepo.js';
import type {
  FallowCheckFinding,
  FallowCombinedOutput,
  FallowDeadCodeOutput,
  RushProject,
  RushRepo,
} from './types.js';

// Speed of rollup attribution, `--base` changed-file project scoping, GFM report rendering, and
// pooled `RunWatch` process-table inspection at large-monorepo scale: 400 projects (including a
// nested project directory), 25,000 root-pass dead-code + architecture findings, 400 per-project
// passes with 1,500 dependency findings, 2,500 changed files, and a 2,000-PID `ps` snapshot across
// 32 workers.

const ROOT_FINDING_COUNT = 25_000;
const PROJECT_DEP_FINDING_COUNT = 1_500;
const CHANGED_FILE_COUNT = 2_500;
const PS_PROCESS_COUNT = 2_000;
const WORKER_COUNT = 32;

const topology = buildSyntheticMonorepo();
const projects: RushProject[] = topology.projects.map((p) => ({
  packageName: p.packageName,
  projectFolder: p.projectFolder,
}));

const scratchRoot = realTmpDir('rush-fallow-bench-');
for (const project of projects) {
  fs.mkdirSync(path.join(scratchRoot, project.projectFolder), { recursive: true });
}
process.on('exit', () => fs.rmSync(scratchRoot, { recursive: true, force: true }));

const repo: RushRepo = {
  rushJsonFolder: scratchRoot,
  projects,
};

function targetPath(i: number): string {
  if (i % 250 === 0) return `common/scripts/helper-${i}.mjs`;
  if (i % 333 === 0) return `scripts/unattributed-${i}.mjs`;
  const project = projects[i % projects.length]!;
  return `${project.projectFolder}/src/mod-${i % 12}/item-${i}.ts`;
}

// 25,000 root-pass findings distributed across all mapped reachability & architecture rules:
// dead_code (24,400): 8,000 unused-file + 9,000 unused-export + 4,000 unused-type +
//   1,500 unused-class-member + 1,500 unresolved-import + 400 duplicate-export.
// architecture (600): 300 circular-dependency + 300 boundary-violation.
const rootDeadCodeFindings: FallowCheckFinding[] = [
  ...Array.from({ length: 8_000 }, (_, i) => ({
    rule: 'unused-file',
    details: { path: targetPath(i) },
  })),
  ...Array.from({ length: 9_000 }, (_, i) => ({
    rule: 'unused-export',
    details: {
      path: targetPath(8_000 + i),
      export_name:
        i % 15 === 0 ? `render|Pipe_${i}` : i % 19 === 0 ? `use\`Tick\`_${i}` : `helper_${i}`,
      line: (i % 200) + 1,
    },
  })),
  ...Array.from({ length: 4_000 }, (_, i) => ({
    rule: 'unused-type',
    details: {
      path: targetPath(17_000 + i),
      export_name: `Props_${i}`,
      line: (i % 120) + 1,
    },
  })),
  ...Array.from({ length: 1_500 }, (_, i) => ({
    rule: 'unused-class-member',
    details: {
      path: targetPath(21_000 + i),
      parent_name: `Service${i % 80}`,
      member_name: `handle${i}`,
      line: (i % 300) + 1,
    },
  })),
  ...Array.from({ length: 1_500 }, (_, i) => ({
    rule: 'unresolved-import',
    details: {
      path: targetPath(22_500 + i),
      specifier: `@missing/pkg-${i % 60}/subpath`,
      line: 4,
    },
  })),
  ...Array.from({ length: 400 }, (_, i) => {
    const first = projects[i % projects.length]!;
    const second = projects[(i + 17) % projects.length]!;
    return {
      rule: 'duplicate-export',
      details: {
        export_name: `SharedSymbol${i}`,
        locations: [
          { path: `${first.projectFolder}/src/a-${i}.ts`, line: 10 },
          { path: `${second.projectFolder}/src/b-${i}.ts`, line: 14 },
        ],
      },
    };
  }),
];

const rootArchitectureFindings: FallowCheckFinding[] = [
  ...Array.from({ length: 300 }, (_, i) => {
    const first = projects[i % projects.length]!;
    const cross = i % 3 === 0;
    const second = cross ? projects[(i + 9) % projects.length]! : first;
    return {
      rule: 'circular-dependency',
      details: {
        files: [
          `${first.projectFolder}/src/cycle-a-${i}.ts`,
          `${second.projectFolder}/src/cycle-b-${i}.ts`,
        ],
        is_cross_package: cross,
      },
    };
  }),
  ...Array.from({ length: 300 }, (_, i) => {
    const from = projects[i % projects.length]!;
    const to = projects[(i + 31) % projects.length]!;
    return {
      rule: 'boundary-violation',
      details: {
        from_path: `${from.projectFolder}/src/feature-${i}.ts`,
        to_path: `${to.projectFolder}/src/internal-${i}.ts`,
        from_zone: from.projectFolder.split('/')[0] ?? 'libs',
        to_zone: to.projectFolder.split('/')[0] ?? 'apps',
        import_specifier: `${to.packageName}/internal`,
        line: 7,
      },
    };
  }),
];

const rootPass: FallowCombinedOutput = {
  kind: 'combined',
  protocol_version: 1,
  schema_version: 1,
  version: '4.1.0',
  workspace_diagnostics: [
    {
      path: 'node_modules',
      kind: 'node-modules-missing',
      message: 'root node_modules absent in Rush layout',
      degrades_analysis: true,
    },
  ],
  dead_code: {
    schema_version: 1,
    total_findings: rootDeadCodeFindings.length,
    findings: rootDeadCodeFindings,
  },
  architecture: {
    schema_version: 1,
    total_findings: rootArchitectureFindings.length,
    findings: rootArchitectureFindings,
  },
  duplication: {
    schema_version: 1,
    stats: {
      clone_groups: 48,
      clone_instances: 112,
      duplicated_lines: 1_840,
      duplicated_tokens: 14_920,
      duplication_percentage: 1.4,
      total_files: 40_000,
    },
  },
  health: {
    schema_version: 1,
    summary: {
      high_complexity_functions: 34,
      max_cyclomatic_threshold: 20,
      coverage_model: 'static',
    },
  },
};

// 400 per-project passes holding 1,500 dependency findings + 400 excluded reachability entries.
const rootFiles = new Set<string>();
for (const project of projects) {
  rootFiles.add(`${project.projectFolder}/src/index.ts`);
  rootFiles.add(`${project.projectFolder}/src/extra.ts`);
}

const projectPasses = new Map<string, FallowDeadCodeOutput>();
let depFindingsPlaced = 0;
for (const [idx, project] of projects.entries()) {
  const findings: FallowCheckFinding[] = [
    // Each pass also emits 1 reachability finding (`unused-file`) excluded by `accountProjectPass`.
    { rule: 'unused-file', details: { path: 'src/local-only.ts' } },
  ];

  // Place 3 or 4 dependency findings per project so total across 400 projects is exact 1,500:
  // first 300 projects get 4 findings (1,200), remaining 100 projects get 3 findings (300).
  const quota = idx < 300 ? 4 : 3;
  for (let slot = 0; slot < quota; slot++) {
    depFindingsPlaced += 1;
    if (slot === 0) {
      findings.push({
        rule: 'unused-dependency',
        details: { package_name: `@legacy/dep-${idx}`, path: 'package.json' },
      });
    } else if (slot === 1) {
      findings.push({
        rule: 'unused-dev-dependency',
        details: { package_name: `@legacy/dev-${idx}`, path: 'package.json' },
      });
    } else if (slot === 2) {
      findings.push({
        rule: 'unlisted-dependency',
        details: {
          package_name: `@phantom/pkg-${idx}`,
          imported_from: [{ path: 'src/index.ts' }],
        },
      });
    } else {
      findings.push({
        rule: 'dev-dependency-in-production',
        details: { package_name: `@testonly/mock-${idx}`, path: 'package.json' },
      });
    }
  }

  projectPasses.set(project.packageName, {
    kind: 'dead-code',
    protocol_version: 1,
    schema_version: 1,
    version: '4.1.0',
    total_findings: quota + 1,
    findings,
  });
}

const changedFiles = Array.from({ length: CHANGED_FILE_COUNT }, (_, i) => {
  if (i % 50 === 0) return `common/config/rush/change-${i}.json`;
  const project = projects[(i * 7) % projects.length]!;
  return `${project.projectFolder}/src/changed-${i}.ts`;
});

// 2,000-PID `ps -A -o pid= -o ppid= -o state= -o time=` snapshot with 32 active worker trees.
const workerRootPids: number[] = [];
const psLines: string[] = ['    1     0 Ss   00:12.40', '  100     1 S    00:01.05'];
let nextPid = 1_000;
for (let w = 0; w < WORKER_COUNT; w++) {
  const rootPid = nextPid++;
  workerRootPids.push(rootPid);
  psLines.push(`${String(rootPid).padStart(5, ' ')}   100 S    00:0${w % 9}.25`);
  // 3 child processes (e.g. fallow + git cat-file + rayon helper) per worker.
  for (let c = 0; c < 3; c++) {
    const childPid = nextPid++;
    const state = (w + c) % 5 === 0 ? 'R' : 'S';
    psLines.push(
      `${String(childPid).padStart(5, ' ')} ${String(rootPid).padStart(5, ' ')} ${state}    00:0${c}.10`,
    );
  }
}
while (psLines.length < PS_PROCESS_COUNT) {
  const pid = nextPid++;
  psLines.push(`${String(pid).padStart(5, ' ')}     1 S    00:00.02`);
}
const psSnapshot = `${psLines.join('\n')}\n`;

const sampleRollup = buildRollup({
  fallowVersion: '4.1.0',
  gitSha: 'a'.repeat(40),
  changedSince: null,
  projectsFilter: null,
  projects,
  rootPass,
  projectPasses,
  rootFiles,
});

function expectEqual(actual: unknown, expected: unknown, what: string): void {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

expectEqual(projects.length, SYNTHETIC_PROJECT_COUNT, 'project count');
expectEqual(topology.edgeCount, SYNTHETIC_EDGE_COUNT, 'workspace edge count');
expectEqual(topology.maxDepth, SYNTHETIC_SPINE_HOPS, 'max DAG depth');
expectEqual(depFindingsPlaced, PROJECT_DEP_FINDING_COUNT, 'project dependency finding count');
expectEqual(sampleRollup.monorepo.accounting.rootPass.total, ROOT_FINDING_COUNT, 'root accounting');
expectEqual(
  sampleRollup.monorepo.accounting.projectPasses.mapped,
  PROJECT_DEP_FINDING_COUNT,
  'project mapped accounting',
);
expectEqual(psLines.length, PS_PROCESS_COUNT, 'ps row count');

const initialScope = baseScope(repo, projects, changedFiles);
if (initialScope.projectPasses.length === 0 || initialScope.unclaimedFiles.length === 0) {
  throw new Error('baseScope produced empty passes or unclaimed list');
}
const initialMonoMd = monorepoMarkdown(sampleRollup);
if (!initialMonoMd.includes('# Fallow rollup: monorepo')) {
  throw new Error('monorepoMarkdown header missing');
}

describe('rollup', () => {
  bench(`buildRollup over ${projects.length} projects, ${ROOT_FINDING_COUNT} root findings + ${projects.length} project passes (${PROJECT_DEP_FINDING_COUNT} dep findings)`, () => {
    const rollup = buildRollup({
      fallowVersion: '4.1.0',
      gitSha: 'a'.repeat(40),
      changedSince: null,
      projectsFilter: null,
      projects,
      rootPass,
      projectPasses,
      rootFiles,
    });
    if (rollup.projects.length !== projects.length) throw new Error('unexpected project count');
  });
});

describe('scope', () => {
  bench(`baseScope over ${projects.length} projects x ${CHANGED_FILE_COUNT} changed files`, () => {
    const scope = baseScope(repo, projects, changedFiles);
    if (scope.changedFiles !== CHANGED_FILE_COUNT) throw new Error('unexpected changed count');
  });
});

describe('report', () => {
  bench(`monorepoMarkdown + ${projects.length} projectMarkdown renders (${ROOT_FINDING_COUNT + PROJECT_DEP_FINDING_COUNT} findings)`, () => {
    let totalChars = monorepoMarkdown(sampleRollup).length;
    for (const project of projects) {
      totalChars += projectMarkdown(sampleRollup, project.packageName).length;
    }
    if (totalChars === 0) throw new Error('empty markdown output');
  });
});

describe('watch', () => {
  bench(`parseProcessUsage + treeActivity over ${PS_PROCESS_COUNT}-PID ps table x ${WORKER_COUNT} pooled workers`, () => {
    const list = () => parseProcessUsage(psSnapshot);
    let activeCount = 0;
    for (const rootPid of workerRootPids) {
      const activity = treeActivity(rootPid, list);
      if (activity && activity.pids.length === 4) activeCount += 1;
    }
    if (activeCount !== WORKER_COUNT) throw new Error('worker tree missing');
  });
});
