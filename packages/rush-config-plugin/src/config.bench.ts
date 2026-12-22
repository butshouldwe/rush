import fs from 'node:fs';
import path from 'node:path';
import { bench, describe } from 'vitest';
import { planDrift } from './drift.js';
import { createClient } from './index.js';
import { realTmpDir } from './testing/realTmpDir.js';
import {
  SYNTHETIC_EDGE_COUNT,
  SYNTHETIC_PROJECT_COUNT,
  SYNTHETIC_SPINE_HOPS,
  buildSyntheticMonorepo,
} from './testing/syntheticMonorepo.js';

// Speed of configuration client operations on a 400-project, 2-domain workspace:
// 1. Cold `createClient` + single-project `client.get` (rig-inherited `sonar` envelope)
// 2. Warm `client.get` across 50 changed projects (`workspaceCache` hit path)
// 3. Repository-wide `client.validate()` across 400 projects x 2 domains (rig envelope + native JSON)
// 4. `previewEdits` + `planDrift` revalidation across a rig-shared file inherited by 100 consumers

const RIG_PACKAGE = '@acme/ui-stack-rig';
const RIG_FOLDER = 'rigs/ui-stack-rig';
const RIG_CONSUMER_COUNT = 100;
const LOCAL_SONAR_COUNT = 50;
const CHROMATIC_JSON_COUNT = 60;
const WARM_QUERY_COUNT = 50;

const topology = buildSyntheticMonorepo();
const root = realTmpDir('rush-config-bench-');
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const writtenFiles: string[] = [];
function putJson(relPath: string, value: unknown): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, `${JSON.stringify(value, null, 2)}\n`);
  writtenFiles.push(full);
}

putJson('rush.json', {
  rushVersion: '5.181.0',
  pnpmVersion: '12.6.0',
  projects: topology.projects.map((p) => ({
    packageName: p.packageName,
    projectFolder: p.projectFolder,
  })),
});

putJson('schemas/sonar-fragment.json', {
  type: 'object',
  properties: {
    projectKey: { type: 'string' },
    sources: { type: 'string' },
    exclusions: { type: 'array', items: { type: 'string' } },
  },
  additionalProperties: false,
});

putJson('schemas/sonar-effective.json', {
  type: 'object',
  properties: {
    projectKey: { type: 'string' },
    sources: { type: 'string' },
    exclusions: { type: 'array', items: { type: 'string' } },
  },
  required: ['projectKey', 'exclusions'],
  additionalProperties: false,
});

putJson('schemas/chromatic.json', {
  type: 'object',
  properties: {
    projectId: { type: 'string' },
    onlyChanged: { type: 'boolean' },
    externals: { type: 'array', items: { type: 'string' } },
  },
  required: ['projectId'],
  additionalProperties: false,
});

putJson('common/config/rush-plugins/rush-config-plugin.json', {
  formatVersion: 1,
  packages: {
    [RIG_PACKAGE]: '1.0.0',
  },
  domains: [
    {
      name: 'sonar',
      projectFile: 'config/sonar.json',
      versions: {
        '1.0.0': {
          schema: 'schemas/sonar-effective.json',
          fragmentSchema: 'schemas/sonar-fragment.json',
          merge: { '/exclusions': 'append' },
        },
      },
    },
    {
      name: 'chromatic',
      projectFile: 'chromatic.config.json',
      format: 'json',
      versions: {
        '1.0.0': {
          schema: 'schemas/chromatic.json',
        },
      },
    },
  ],
});

for (const project of topology.projects) {
  putJson(`${project.projectFolder}/package.json`, {
    name: project.packageName,
    version: '1.0.0',
  });
}

// The rig package defines its own `config/sonar.json` base envelope, and its default profile
// extends `../../config/sonar.json` so editing the rig's `sonar` document affects all 100 rig consumers.
putJson(`${RIG_FOLDER}/config/sonar.json`, {
  formatVersion: 1,
  domain: 'sonar',
  contractVersion: '1.0.0',
  values: {
    projectKey: 'acme-monorepo-default',
    sources: 'src',
    exclusions: ['**/*.test.ts'],
  },
});

putJson(`${RIG_FOLDER}/profiles/default/config/sonar.json`, {
  formatVersion: 1,
  domain: 'sonar',
  contractVersion: '1.0.0',
  extends: '../../../config/sonar.json',
  values: {
    exclusions: ['**/*.bench.ts'],
  },
});

const nonRigProjects = topology.projects.filter((p) => p.packageName !== RIG_PACKAGE);
const rigConsumers = nonRigProjects.slice(0, RIG_CONSUMER_COUNT);
const localSonarProjects = nonRigProjects.slice(
  RIG_CONSUMER_COUNT,
  RIG_CONSUMER_COUNT + LOCAL_SONAR_COUNT,
);
const chromaticProjects = nonRigProjects.slice(0, CHROMATIC_JSON_COUNT);

const rigAbsPath = path.join(root, RIG_FOLDER);
for (const consumer of rigConsumers) {
  putJson(`${consumer.projectFolder}/config/rig.json`, {
    rigPackageName: RIG_PACKAGE,
    rigProfile: 'default',
  });
  const scopeNodeModules = path.join(root, consumer.projectFolder, 'node_modules', '@acme');
  fs.mkdirSync(scopeNodeModules, { recursive: true });
  fs.symlinkSync(rigAbsPath, path.join(scopeNodeModules, 'ui-stack-rig'), 'dir');
}

for (const proj of localSonarProjects) {
  putJson(`${proj.projectFolder}/config/sonar.json`, {
    formatVersion: 1,
    domain: 'sonar',
    contractVersion: '1.0.0',
    values: {
      projectKey: proj.packageName.replace('@acme/', 'acme_'),
      sources: 'src',
      exclusions: ['**/*.spec.ts'],
    },
  });
}

for (const [idx, proj] of chromaticProjects.entries()) {
  putJson(`${proj.projectFolder}/chromatic.config.json`, {
    projectId: `Project:acme-${idx}`,
    onlyChanged: true,
    externals: ['public/**'],
  });
}

// `workspaceCache()` refuses to keep a snapshot for files whose `ctimeMs` is within `settledMs`
// (2,000 ms) of `Date.now()`. Shifting `Date.now()` forward by 60 s (matching
// `tests/client-workspace.test.mjs`) lets newly written scratch files settle immediately while
// leaving `performance.now()` / `process.hrtime` untouched for Vitest and CodSpeed.
void writtenFiles;
const realDateNow = Date.now.bind(Date);
Date.now = () => realDateNow() + 60_000;

const singleQueryProject = rigConsumers[0]!.packageName;
const warmProjects = [
  ...rigConsumers.slice(0, 25).map((p) => p.packageName),
  ...localSonarProjects.slice(0, 25).map((p) => p.packageName),
];
const warmClient = createClient({ root });

const projectEditTarget = localSonarProjects[0]!.packageName;
const projectEditRequest = {
  requestVersion: 1 as const,
  edits: [
    {
      project: projectEditTarget,
      domain: 'sonar',
      operation: 'set' as const,
      pointer: '/exclusions/0',
      value: '**/*.stories.tsx',
    },
  ],
};

function expectEqual(actual: unknown, expected: unknown, what: string): void {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

expectEqual(topology.projects.length, SYNTHETIC_PROJECT_COUNT, 'project count');
expectEqual(topology.edgeCount, SYNTHETIC_EDGE_COUNT, 'workspace edge count');
expectEqual(topology.maxDepth, SYNTHETIC_SPINE_HOPS, 'max DAG depth');
expectEqual(warmProjects.length, WARM_QUERY_COUNT, 'warm query project count');

// Prime warmClient and check collection-time invariants for every benchmarked workload.
const initialCold = await createClient({ root }).get({
  project: singleQueryProject,
  domain: 'sonar',
});
expectEqual(initialCold.absent, false, 'rig-inherited sonar present');

const initialWarmFirst = await warmClient.get({ project: warmProjects[0]!, domain: 'sonar' });
expectEqual(initialWarmFirst.absent, false, 'warm client primed');

const initialValidate = await warmClient.validate();
expectEqual(initialValidate.valid, true, 'repository-wide validate valid');
expectEqual(initialValidate.counts.selected, SYNTHETIC_PROJECT_COUNT * 2, 'validate target count');

const initialPreview = await warmClient.previewEdits(projectEditRequest);
expectEqual(initialPreview.scope.evaluated.length, 1, 'preview target scope');
expectEqual(
  initialPreview.unrelated.evaluated.length,
  SYNTHETIC_PROJECT_COUNT * 2 - 1,
  'preview shared-source safety check across all 100 rig consumers + remaining workspace targets',
);
const revalidatedPreview = await warmClient.previewEdits(projectEditRequest);
const initialDrift = planDrift(
  { root: initialPreview.root, planId: initialPreview.planId },
  initialPreview,
  revalidatedPreview,
);
expectEqual(initialDrift, undefined, 'planDrift clean on unchanged workspace');

describe('read', () => {
  bench(`cold createClient + single-project client.get (${SYNTHETIC_PROJECT_COUNT}-project workspace)`, async () => {
    const client = createClient({ root });
    const res = await client.get({ project: singleQueryProject, domain: 'sonar' });
    if (res.absent) throw new Error('expected rig-inherited configuration');
  });

  bench(`warm client.get across ${WARM_QUERY_COUNT} changed projects (workspaceCache hit path)`, async () => {
    for (const project of warmProjects) {
      // eslint-disable-next-line no-await-in-loop -- Sequential client.get calls measure the warm workspaceCache hit path.
      const res = await warmClient.get({ project, domain: 'sonar' });
      if (res.absent) throw new Error(`unexpected absent config for ${project}`);
    }
  });
});

describe('validate', () => {
  bench(`repository-wide client.validate across ${SYNTHETIC_PROJECT_COUNT} projects x 2 domains (rig envelope + native JSON)`, async () => {
    const res = await warmClient.validate();
    if (!res.valid || res.counts.selected !== SYNTHETIC_PROJECT_COUNT * 2) {
      throw new Error('repository validation failed');
    }
  });
});

describe('authoring', () => {
  bench(`previewEdits + planDrift revalidation across workspace with ${RIG_CONSUMER_COUNT} rig consumers`, async () => {
    const fresh = await warmClient.previewEdits(projectEditRequest);
    const drift = planDrift(
      { root: initialPreview.root, planId: initialPreview.planId },
      initialPreview,
      fresh,
    );
    if (drift !== undefined || fresh.targets.length !== 1) {
      throw new Error('unexpected plan drift or target mismatch');
    }
  });
});
