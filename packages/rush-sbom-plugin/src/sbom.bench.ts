import fs from 'node:fs';
import path from 'node:path';
import { bench, describe } from 'vitest';
import { parseLockfile } from './lockfile.js';
import { buildLockfileBom, dependencyPathsByKey } from './lockfileBom.js';
import { runSbom } from './run.js';
import { realTmpDir } from './testing/realTmpDir.js';

// Speed of multi-scenario lockfile reuse (SB-1) and lockfile closure graph traversal (SB-2),
// sized like a large Rush monorepo. Each workload is checked once at collection so a broken
// run fails here instead of reporting a fast benchmark.

const SNAPSHOTS = 5_000;
const SCENARIOS = 10;
const CHAIN_LEN = 20;
const INTEGRITY = `sha512-${Buffer.alloc(64, 0x42).toString('base64')}`;

const root = realTmpDir('rush-sbom-bench-');
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

fs.mkdirSync(path.join(root, 'common', 'config', 'rush'), { recursive: true });
fs.mkdirSync(path.join(root, 'common', 'temp'), { recursive: true });

const rushProjects: Array<{ packageName: string; projectFolder: string }> = [];
const importerLines = ["lockfileVersion: '9.0'", '', 'importers:'];
const scenarioNames: string[] = [];

for (let s = 0; s < SCENARIOS; s++) {
  const appName = `app-${s}`;
  const folder = `apps/${appName}`;
  scenarioNames.push(appName);
  rushProjects.push({ packageName: appName, projectFolder: folder });
  fs.mkdirSync(path.join(root, folder), { recursive: true });
  const entryDep = `@pkg/lib-${s * CHAIN_LEN}`;
  fs.writeFileSync(
    path.join(root, folder, 'package.json'),
    `${JSON.stringify({ name: appName, version: '1.0.0', license: 'MIT', author: 'Bench', dependencies: { [entryDep]: '1.0.0' } }, null, 2)}\n`,
  );
  importerLines.push(
    `  ../../${folder}:`,
    '    dependencies:',
    `      '${entryDep}':`,
    '        specifier: 1.0.0',
    '        version: 1.0.0',
  );
  const deployRel = `common/deploy-${appName}`;
  fs.writeFileSync(
    path.join(root, 'common', 'config', 'rush', `deploy-${appName}.json`),
    `${JSON.stringify({ deploymentProjectNames: [appName], targetFolder: deployRel }, null, 2)}\n`,
  );

  const deployAbs = path.join(root, deployRel);
  const metaFiles = [`${folder}/package.json`];
  fs.mkdirSync(path.join(deployAbs, folder), { recursive: true });
  fs.copyFileSync(
    path.join(root, folder, 'package.json'),
    path.join(deployAbs, folder, 'package.json'),
  );
  for (let k = 0; k < CHAIN_LEN; k++) {
    const idx = s * CHAIN_LEN + k;
    const pName = `@pkg/lib-${idx}`;
    const storeRel = `common/temp/node_modules/.pnpm/@pkg+lib-${idx}@1.0.0/node_modules/@pkg/lib-${idx}`;
    const dst = path.join(deployAbs, storeRel, 'package.json');
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(
      dst,
      `${JSON.stringify({ name: pName, version: '1.0.0', license: 'MIT', author: 'Bench', ...(k < CHAIN_LEN - 1 ? { dependencies: { [`@pkg/lib-${idx + 1}`]: '1.0.0' } } : {}) })}\n`,
    );
    metaFiles.push(`${storeRel}/package.json`);
  }
  fs.writeFileSync(
    path.join(deployAbs, 'extractor-metadata.json'),
    `${JSON.stringify({ mainProjectName: appName, projects: [{ projectName: appName, path: folder }], links: [], files: metaFiles }, null, 2)}\n`,
  );
}

importerLines.push(
  '  ../../apps/deep-app:',
  '    dependencies:',
  "      '@pkg/lib-500':",
  '        specifier: 1.0.0',
  '        version: 1.0.0',
);

fs.writeFileSync(
  path.join(root, 'rush.json'),
  `${JSON.stringify({ rushVersion: '5.181.0', pnpmVersion: '12.6.0', projects: rushProjects }, null, 2)}\n`,
);

const pkgLines = ['', 'packages:'];
const snapLines = ['', 'snapshots:'];
for (let i = 0; i < SNAPSHOTS; i++) {
  const pName = `@pkg/lib-${i}`;
  pkgLines.push(
    `  '${pName}@1.0.0':`,
    `    resolution: {integrity: ${INTEGRITY}, tarball: 'https://registry.npmjs.org/${pName}/-/lib-${i}-1.0.0.tgz'}`,
  );
  const inAppChain = i < SCENARIOS * CHAIN_LEN && i % CHAIN_LEN < CHAIN_LEN - 1;
  const inDeepChain = i >= 500 && i < SNAPSHOTS - 1;
  if (inAppChain || inDeepChain) {
    snapLines.push(`  '${pName}@1.0.0':`, '    dependencies:', `      '@pkg/lib-${i + 1}': 1.0.0`);
  } else {
    snapLines.push(`  '${pName}@1.0.0': {}`);
  }
}

const lockfileText = [...importerLines, ...pkgLines, ...snapLines, ''].join('\n');
const lockfilePath = path.join(root, 'common', 'temp', 'pnpm-lock.yaml');
fs.writeFileSync(lockfilePath, lockfileText);

const parsedLockfile = parseLockfile(lockfileText, lockfilePath);
const deepDeployed = new Set<string>(['deep-app@1.0.0']);
for (let i = 500; i < SNAPSHOTS; i++) deepDeployed.add(`@pkg/lib-${i}@1.0.0`);

function expectEqual(actual: unknown, expected: unknown, what: string): void {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

let outCounter = 0;
function runMultiScenario(): number {
  const outRel = `common/bench-out-${outCounter++}`;
  const res = runSbom({
    cwd: root,
    repoRoot: root,
    scenarios: scenarioNames,
    out: outRel,
    failOnInvalid: true,
  });
  fs.rmSync(path.join(root, outRel), { recursive: true, force: true });
  return res.exitCode;
}

expectEqual(dependencyPathsByKey(parsedLockfile).size, SNAPSHOTS, 'indexed package keys');
expectEqual(
  buildLockfileBom({
    lockfile: parsedLockfile,
    mainProject: 'deep-app',
    projects: [
      {
        name: 'deep-app',
        version: '1.0.0',
        workspaceDependencies: [],
        importerId: '../../apps/deep-app',
        license: 'MIT',
      },
    ],
    includeDevDependencies: false,
    deployed: deepDeployed,
  }).bom.components?.length,
  SNAPSHOTS - 500,
  'deep closure components',
);
expectEqual(runMultiScenario(), 0, 'multi-scenario exit code');

describe('lockfile', () => {
  bench(`parse and validate ${SNAPSHOTS}-snapshot lockfile`, () => {
    parseLockfile(lockfileText, lockfilePath);
  });

  bench(`dependencyPathsByKey memoized lookup (${SNAPSHOTS} snapshots)`, () => {
    dependencyPathsByKey(parsedLockfile);
  });

  bench(`buildLockfileBom over ${SNAPSHOTS - 500}-snapshot chain`, () => {
    buildLockfileBom({
      lockfile: parsedLockfile,
      mainProject: 'deep-app',
      projects: [
        {
          name: 'deep-app',
          version: '1.0.0',
          workspaceDependencies: [],
          importerId: '../../apps/deep-app',
          license: 'MIT',
        },
      ],
      includeDevDependencies: false,
      deployed: deepDeployed,
    });
  });
});

describe('multi-scenario', () => {
  bench(`runSbom across ${SCENARIOS} scenarios sharing one workspace lockfile`, () => {
    runMultiScenario();
  });
});
