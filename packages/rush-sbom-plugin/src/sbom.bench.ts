import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bench, describe } from 'vitest';
import { attestDeploy, type DeployLink } from './deployBom.js';
import { parseLockfile, type WorkspaceLockfile } from './lockfile.js';
import {
  buildLockfileBom,
  type ShippedImporter,
  type WorkspaceProjectInfo,
} from './lockfileBom.js';
import { runSbom } from './run.js';
import { stampBom } from './stamp.js';
import { realTmpDir } from './testing/realTmpDir.js';
import {
  SYNTHETIC_EDGE_COUNT,
  SYNTHETIC_PROJECT_COUNT,
  SYNTHETIC_SPINE_HOPS,
  buildSyntheticMonorepo,
} from './testing/syntheticMonorepo.js';
import { ntiaMinimumElements, validateCycloneDx } from './validate.js';

// Speed of pnpm v9 lockfile parsing, closure graph traversal + deploy attestation + CycloneDX 1.6
// schema & NTIA validation, and multi-scenario `runSbom` orchestration at large-monorepo scale:
// - 400 workspace importers (2,200 workspace edges, 16-hop spine)
// - 50,000 lockfile snapshots across 15,000 registry packages (~6.5 MiB YAML)
// - 1,200 deployed package roots (800 closure roots + 400 hoist-replica roots)
// - 10 deploy scenarios sharing one workspace lockfile

const LARGE_PACKAGE_COUNT = 15_000;
const LARGE_SNAPSHOT_COUNT = 50_000;
const CLOSURE_ROOT_COUNT = 800;
const HOIST_REPLICA_COUNT = 400;
const DEPLOYED_ROOT_COUNT = CLOSURE_ROOT_COUNT + HOIST_REPLICA_COUNT;
const SCENARIO_COUNT = 10;
const SCENARIO_PACKAGE_COUNT = 2_000;
const SCENARIO_SNAPSHOT_COUNT = 5_000;

const topology = buildSyntheticMonorepo();

function pad5(n: number): string {
  return String(n).padStart(5, '0');
}

function pkgNameOf(index: number): string {
  return `@reg/pkg-${pad5(index)}`;
}

function pkgKeyOf(index: number): string {
  return `${pkgNameOf(index)}@1.0.0`;
}

// Deterministic 64-byte SHA-512 base64 Subresource Integrity digest.
function sriSha512(seed: string): string {
  const h1 = createHash('sha256').update(seed).digest();
  const h2 = createHash('sha256').update(h1).digest();
  return `sha512-${Buffer.concat([h1, h2]).toString('base64')}`;
}

function importerIdFor(projectFolder: string): string {
  return path.posix.relative('common/temp', projectFolder);
}

/**
 * Build a deterministic pnpm v9 lockfile YAML text with all 400 workspace importers,
 * `packageCount` registry packages, and `snapshotCount` snapshot entries (base + peer + patched).
 */
function buildSyntheticLockfileYaml(packageCount: number, snapshotCount: number): string {
  const lines: string[] = ["lockfileVersion: '9.0'", '', 'importers:'];

  for (const project of topology.projects) {
    const importerId = importerIdFor(project.projectFolder);
    lines.push(`  ${importerId}:`);
    lines.push('    dependencies:');
    for (const depIdx of project.dependencies) {
      const dep = topology.projects[depIdx]!;
      const depImporterId = importerIdFor(dep.projectFolder);
      const relLink = path.posix.relative(importerId, depImporterId);
      lines.push(`      '${dep.packageName}':`);
      lines.push("        specifier: 'workspace:^1.0.0'");
      lines.push(`        version: 'link:${relLink}'`);
    }
    // Main storefront app (spine[16]) anchors the 800-package closure via 16 direct roots (0..15).
    if (project.packageName === 'web-storefront') {
      for (let r = 0; r < 16; r++) {
        lines.push(`      '${pkgNameOf(r)}':`);
        lines.push("        specifier: '1.0.0'");
        lines.push("        version: '1.0.0'");
      }
      lines.push("      '@reg/patched-0':");
      lines.push("        specifier: '1.0.0'");
      lines.push("        version: '1.0.0(patch_hash=0123456789abcdef)'");
    } else {
      const directReg = project.index % 64;
      lines.push(`      '${pkgNameOf(directReg)}':`);
      lines.push("        specifier: '1.0.0'");
      lines.push("        version: '1.0.0'");
    }
  }

  lines.push('', 'packages:');
  // 1 patched registry package + (packageCount - 1) standard registry packages = exact packageCount.
  lines.push("  '@reg/patched-0@1.0.0':");
  lines.push(`    resolution: {integrity: ${sriSha512('patched-0')}}`);
  for (let i = 0; i < packageCount - 1; i++) {
    lines.push(`  '${pkgKeyOf(i)}':`);
    lines.push(`    resolution: {integrity: ${sriSha512(`pkg-${i}`)}}`);
  }

  lines.push('', 'snapshots:');
  // Snapshot 0: patched package; Snapshots 1..packageCount: base snapshots (0..packageCount-2).
  // Note: CLOSURE_ROOT_COUNT - 1 standard packages (0..798) + 1 patched package = 800 closure packages!
  lines.push("  '@reg/patched-0@1.0.0(patch_hash=0123456789abcdef)': {}");
  const stdClosureCount = CLOSURE_ROOT_COUNT - 1; // 799 standard + 1 patched = 800 closure packages

  for (let i = 0; i < packageCount - 1; i++) {
    const children: number[] = [];
    // Build a deterministic DAG across 0 .. stdClosureCount - 1 reachable from 0..15:
    if (i < stdClosureCount) {
      const c1 = i + 16;
      const c2 = i * 2 + 16;
      if (c1 < stdClosureCount) children.push(c1);
      if (c2 < stdClosureCount && c2 !== c1) children.push(c2);
    } else if (i + 1 < packageCount - 1 && i % 3 !== 0) {
      children.push(i + 1);
    }
    if (children.length === 0) {
      lines.push(`  '${pkgKeyOf(i)}': {}`);
    } else {
      lines.push(`  '${pkgKeyOf(i)}':`);
      lines.push('    dependencies:');
      for (const child of children) {
        lines.push(`      '${pkgNameOf(child)}': '1.0.0'`);
      }
    }
  }

  // Remaining peer-qualified snapshots up to exact `snapshotCount`.
  const peerSnapshotCount = snapshotCount - packageCount;
  for (let p = 0; p < peerSnapshotCount; p++) {
    const baseIdx =
      (stdClosureCount + (p % (packageCount - 1 - stdClosureCount))) % (packageCount - 1);
    const peerIdx = p % 32;
    const key = `${pkgKeyOf(baseIdx)}(${pkgNameOf(peerIdx)}@1.0.0)(peer-${Math.floor(p / 32)}@2.0.0)`;
    lines.push(`  '${key}':`);
    lines.push('    dependencies:');
    lines.push(`      '${pkgNameOf(peerIdx)}': '1.0.0'`);
  }

  return `${lines.join('\n')}\n`;
}

const largeLockfileYaml = buildSyntheticLockfileYaml(LARGE_PACKAGE_COUNT, LARGE_SNAPSHOT_COUNT);
const largeLockfile: WorkspaceLockfile = parseLockfile(
  largeLockfileYaml,
  '/synthetic/common/temp/pnpm-lock.yaml',
);

// Compute transitive workspace closure of `web-storefront` (spine[16]).
const mainSpineIndex = topology.spineIndices[SYNTHETIC_SPINE_HOPS]!;
const shippedIndices = new Set<number>();
const visitStack = [mainSpineIndex];
while (visitStack.length > 0) {
  const curr = visitStack.pop()!;
  if (shippedIndices.has(curr)) continue;
  shippedIndices.add(curr);
  for (const dep of topology.projects[curr]!.dependencies) {
    visitStack.push(dep);
  }
}
const shippedSorted = [...shippedIndices].toSorted((a, b) => a - b);

const shippedImportersList: ShippedImporter[] = shippedSorted.map((idx) => {
  const proj = topology.projects[idx]!;
  return {
    name: proj.packageName,
    version: '1.0.0',
    license: 'MIT',
    author: 'Acme Engineering',
    workspaceDependencies: proj.dependencies
      .filter((d) => shippedIndices.has(d))
      .map((d) => topology.projects[d]!.packageName),
    importerId: importerIdFor(proj.projectFolder),
  };
});

const shippedProjectsWithPath: Array<WorkspaceProjectInfo & { path: string }> =
  shippedImportersList.map((imp, idx) => ({
    ...imp,
    path: topology.projects[shippedSorted[idx]!]!.projectFolder,
  }));

// In-memory `attestDeploy` fixture: 800 closure packages + 400 hoist replicas = 1,200 deployed roots.
const deployedSet = new Set<string>(['@reg/patched-0@1.0.0']);
const rootsByKey = new Map<string, string[]>();
const deployLinks: DeployLink[] = [];

rootsByKey.set('@reg/patched-0@1.0.0', [
  'node_modules/.pnpm/@reg+patched-0@1.0.0_patch_hash=0123456789abcdef/node_modules/@reg/patched-0',
]);
deployLinks.push({
  kind: 'symlink',
  linkPath: 'react-apps/web-storefront/node_modules/@reg/patched-0',
  targetPath:
    'node_modules/.pnpm/@reg+patched-0@1.0.0_patch_hash=0123456789abcdef/node_modules/@reg/patched-0',
});

const stdClosureCount = CLOSURE_ROOT_COUNT - 1;
for (let i = 0; i < stdClosureCount + HOIST_REPLICA_COUNT; i++) {
  const key = pkgKeyOf(i);
  const name = pkgNameOf(i);
  const storeRoot = `node_modules/.pnpm/@reg+pkg-${pad5(i)}@1.0.0/node_modules/${name}`;
  deployedSet.add(key);
  rootsByKey.set(key, [storeRoot]);
  if (i < 16) {
    deployLinks.push({
      kind: 'symlink',
      linkPath: `react-apps/web-storefront/node_modules/${name}`,
      targetPath: storeRoot,
    });
  } else if (i >= stdClosureCount) {
    // Hoist-replica link inside `node_modules/.pnpm/node_modules/<name>` so `explainExtra`
    // classifies all 400 extras as `hoist-replica`.
    deployLinks.push({
      kind: 'symlink',
      linkPath: `node_modules/.pnpm/node_modules/${name}`,
      targetPath: storeRoot,
    });
  }
}
for (const proj of shippedProjectsWithPath) {
  deployedSet.add(`${proj.name}@${proj.version}`);
}

const staticPkgManifest = { license: 'MIT', author: 'Registry Author' };

function runSingleAppAttestAndValidate(): {
  valid: boolean;
  ntiaSatisfied: boolean;
  count: number;
} {
  const { bom: closure } = buildLockfileBom({
    lockfile: largeLockfile,
    mainProject: 'web-storefront',
    projects: shippedImportersList,
    includeDevDependencies: false,
    deployed: deployedSet,
  });
  const { bom: attested } = attestDeploy({
    closure,
    projects: shippedProjectsWithPath,
    deploy: {
      lockfile: largeLockfile,
      rootsByKey,
      links: deployLinks,
      manifestOf: () => staticPkgManifest,
      scenarioFile: 'common/config/rush/deploy-web-storefront.json',
    },
    linkOnDisk: () => true,
  });
  const stamped = stampBom(attested, {
    scenario: 'web-storefront',
    mainProject: 'web-storefront',
    gitSha: 'a'.repeat(40),
    generator: 'deploy-lockfile-v9',
    toolVersion: '0.4.0',
  });
  const validation = validateCycloneDx(stamped);
  const ntia = ntiaMinimumElements(stamped);
  return {
    valid: validation.valid,
    ntiaSatisfied: ntia.satisfied,
    count: stamped.components?.length ?? 0,
  };
}

// Materialized scratch Rush repo for multi-scenario `runSbom` across 10 scenarios sharing one lockfile.
const scratchRepo = realTmpDir('rush-sbom-bench-');
process.on('exit', () => fs.rmSync(scratchRepo, { recursive: true, force: true }));

function setupMultiScenarioRepo(root: string): void {
  fs.mkdirSync(path.join(root, 'common', 'config', 'rush'), { recursive: true });
  fs.mkdirSync(path.join(root, 'common', 'temp'), { recursive: true });

  fs.writeFileSync(
    path.join(root, 'rush.json'),
    JSON.stringify(
      {
        rushVersion: '5.181.0',
        pnpmVersion: '12.6.0',
        projects: topology.projects.map((p) => ({
          packageName: p.packageName,
          projectFolder: p.projectFolder,
        })),
      },
      null,
      2,
    ),
  );

  for (const project of topology.projects) {
    const dir = path.join(root, project.projectFolder);
    fs.mkdirSync(dir, { recursive: true });
    const deps: Record<string, string> = {};
    for (const depIdx of project.dependencies) {
      deps[topology.projects[depIdx]!.packageName] = 'workspace:^1.0.0';
    }
    const directReg = project.index % 64;
    deps[pkgNameOf(directReg)] = '1.0.0';
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: project.packageName,
        version: '1.0.0',
        license: 'MIT',
        author: 'Acme Engineering',
        dependencies: deps,
      }),
    );
  }

  const scenarioYaml = buildSyntheticLockfileYaml(SCENARIO_PACKAGE_COUNT, SCENARIO_SNAPSHOT_COUNT);
  fs.writeFileSync(path.join(root, 'common', 'temp', 'pnpm-lock.yaml'), scenarioYaml);

  // Create 10 leaf-app deploy scenarios (`web-app-01` .. `web-app-10`) and materialize their deploy outputs.
  const leafApps = topology.projects
    .filter((p) => p.packageName.startsWith('web-app-'))
    .slice(0, SCENARIO_COUNT);
  for (const [sIdx, app] of leafApps.entries()) {
    const scenarioName = `app-${sIdx}`;
    fs.writeFileSync(
      path.join(root, 'common', 'config', 'rush', `deploy-${scenarioName}.json`),
      JSON.stringify({
        deploymentProjectNames: [app.packageName],
        includeDevDependencies: false,
      }),
    );

    // Transitive workspace closure for `app`.
    const closureIds = new Set<number>();
    const stack = [app.index];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (closureIds.has(id)) continue;
      closureIds.add(id);
      for (const d of topology.projects[id]!.dependencies) stack.push(d);
    }

    // Also compute registry closure reachable in `scenarioYaml` from `closureIds`'s direct reg deps.
    const scenarioParsed = parseLockfile(scenarioYaml, 'pnpm-lock.yaml');
    const regReached = new Set<number>();
    const regStack: number[] = [];
    for (const id of closureIds) {
      regStack.push(topology.projects[id]!.index % 64);
    }
    while (regStack.length > 0) {
      const r = regStack.pop()!;
      if (regReached.has(r)) continue;
      regReached.add(r);
      const snap = scenarioParsed.snapshots[pkgKeyOf(r)];
      for (const depName of Object.keys(snap?.dependencies ?? {})) {
        const depIdx = Number(depName.slice('@reg/pkg-'.length));
        if (!Number.isNaN(depIdx)) regStack.push(depIdx);
      }
    }

    const deployDir = path.join(root, 'common', 'deploy');
    // Custom target folder per scenario (`common/deploy-<scenarioName>`) via Rush's convention:
    // `resolveTargetFolder` defaults `deploy-<name>.json` to `common/deploy-<name>` when `deploy.json` isn't used!
    const targetDir = path.join(root, 'common', `deploy-${scenarioName}`);
    void deployDir;
    fs.mkdirSync(targetDir, { recursive: true });

    const metaProjects: Array<{ projectName: string; path: string }> = [];
    const metaFiles: string[] = [];
    for (const id of [...closureIds].toSorted((a, b) => a - b)) {
      const p = topology.projects[id]!;
      const pDir = path.join(targetDir, p.projectFolder);
      fs.mkdirSync(pDir, { recursive: true });
      const srcManifest = fs.readFileSync(path.join(root, p.projectFolder, 'package.json'));
      fs.writeFileSync(path.join(pDir, 'package.json'), srcManifest);
      metaProjects.push({ projectName: p.packageName, path: p.projectFolder });
      metaFiles.push(`${p.projectFolder}/package.json`);
    }
    for (const r of [...regReached].toSorted((a, b) => a - b)) {
      const relRoot = `node_modules/.pnpm/@reg+pkg-${pad5(r)}@1.0.0/node_modules/${pkgNameOf(r)}`;
      const absRoot = path.join(targetDir, relRoot);
      fs.mkdirSync(absRoot, { recursive: true });
      fs.writeFileSync(
        path.join(absRoot, 'package.json'),
        JSON.stringify({
          name: pkgNameOf(r),
          version: '1.0.0',
          license: 'MIT',
          author: 'Registry Author',
        }),
      );
      metaFiles.push(`${relRoot}/package.json`);
    }
    fs.writeFileSync(
      path.join(targetDir, 'extractor-metadata.json'),
      JSON.stringify({
        mainProjectName: app.packageName,
        projects: metaProjects,
        files: metaFiles,
        links: [],
      }),
    );
  }
}

setupMultiScenarioRepo(scratchRepo);
const sbomOutDir = path.join(scratchRepo, 'out-sboms');

function expectEqual(actual: unknown, expected: unknown, what: string): void {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

expectEqual(topology.projects.length, SYNTHETIC_PROJECT_COUNT, 'project count');
expectEqual(topology.edgeCount, SYNTHETIC_EDGE_COUNT, 'workspace edge count');
expectEqual(topology.maxDepth, SYNTHETIC_SPINE_HOPS, 'max DAG depth');
expectEqual(Object.keys(largeLockfile.packages).length, LARGE_PACKAGE_COUNT, 'lockfile packages');
expectEqual(
  Object.keys(largeLockfile.snapshots).length,
  LARGE_SNAPSHOT_COUNT,
  'lockfile snapshots',
);
expectEqual(rootsByKey.size, DEPLOYED_ROOT_COUNT, 'deployed root count');

const singleCheck = runSingleAppAttestAndValidate();
expectEqual(singleCheck.valid, true, 'CycloneDX 1.6 schema validity');
expectEqual(singleCheck.ntiaSatisfied, true, 'NTIA minimum elements');
if (singleCheck.count < DEPLOYED_ROOT_COUNT) {
  throw new Error(`expected >= ${DEPLOYED_ROOT_COUNT} components, got ${singleCheck.count}`);
}

const multiCheck = runSbom({
  cwd: scratchRepo,
  repoRoot: scratchRepo,
  out: sbomOutDir,
  failOnInvalid: true,
});
expectEqual(multiCheck.exitCode, 0, 'multi-scenario runSbom exit code');
expectEqual(multiCheck.results.length, SCENARIO_COUNT, 'multi-scenario result count');

describe('lockfile', () => {
  bench(`parseLockfile on ${LARGE_SNAPSHOT_COUNT}-snapshot / ${LARGE_PACKAGE_COUNT}-package pnpm v9 lockfile`, () => {
    const parsed = parseLockfile(largeLockfileYaml, '/synthetic/common/temp/pnpm-lock.yaml');
    if (Object.keys(parsed.snapshots).length !== LARGE_SNAPSHOT_COUNT) {
      throw new Error('snapshot count mismatch');
    }
  });
});

describe('attest', () => {
  bench(`buildLockfileBom + attestDeploy + validateCycloneDx + ntiaMinimumElements (${DEPLOYED_ROOT_COUNT} roots, ${HOIST_REPLICA_COUNT} hoist replicas)`, () => {
    const res = runSingleAppAttestAndValidate();
    if (!res.valid || !res.ntiaSatisfied) throw new Error('SBOM validation failed');
  });
});

describe('scenarios', () => {
  bench(
    `runSbom across ${SCENARIO_COUNT} scenarios sharing one workspace lockfile`,
    () => {
      const res = runSbom({
        cwd: scratchRepo,
        repoRoot: scratchRepo,
        out: sbomOutDir,
        failOnInvalid: true,
      });
      if (res.exitCode !== 0 || res.results.length !== SCENARIO_COUNT) {
        throw new Error(`runSbom failed with exit ${res.exitCode}`);
      }
    },
    { iterations: 5, warmupIterations: 1 },
  );
});
