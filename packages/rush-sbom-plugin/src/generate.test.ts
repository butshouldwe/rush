import fs from 'node:fs';
import path from 'node:path';
import { dump } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateSbom, selectPackageRoots, shippedProjectInfos } from './generate.js';
import { compareOrdinal as compareCodePoints } from './order.js';
import { ntiaMinimumElements, validateCycloneDx } from './validate.js';
import type { DeployScenario, ExtractorMetadata, RushRepo } from './types.js';
import { realTmpDir } from './testing/realTmpDir.js';

/**
 * generateSbom end to end on disk: a Rush-shaped repo (manifests, the
 * `common/temp` lockfile) and a rush-deploy-shaped folder, so the lockfile
 * reader and the deploy inventory meet exactly as they do in a real run.
 */

let tmp: string;
let targetFolder: string;
let meta: ExtractorMetadata;
let rushProjects: RushRepo['projects'];

const scenario: DeployScenario = {
  name: 'web',
  configPath: '(test)',
  deploymentProjectNames: ['web-app'],
  includeDevDependencies: false,
};

function repo(overrides: Partial<RushRepo> = {}): RushRepo {
  return { rushJsonFolder: tmp, pnpmVersion: '10.30.3', projects: rushProjects, ...overrides };
}

const INTEGRITY = `sha512-${'A'.repeat(86)}==`;

/** Registry packages for {@link writeLockfile}, keyed `name@version`, with
 * their snapshot dependencies (name to version). */
type Registry = Record<
  string,
  { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }
>;

/** An importer section: each dependency pinned to its own version. */
const section = (deps: Record<string, string> = {}) =>
  Object.fromEntries(
    Object.entries(deps).map(([name, version]) => [name, { specifier: version, version }]),
  );

/**
 * Write `common/temp/pnpm-lock.yaml`: web-app links lib-a and depends on
 * `webDependencies`; lib-a has `libOptional` as optional dependencies; every
 * package in `registry` gets a packages entry and a snapshot.
 */
function writeLockfile(options: {
  webDependencies?: Record<string, string>;
  libOptional?: Record<string, string>;
  registry?: Registry;
}): void {
  const registry = options.registry ?? {};
  const text = dump({
    lockfileVersion: '9.0',
    importers: {
      '.': {},
      '../../projects/web-app': {
        dependencies: section({ 'lib-a': 'link:../lib-a', ...options.webDependencies }),
      },
      '../../projects/lib-a': { optionalDependencies: section(options.libOptional) },
    },
    packages: Object.fromEntries(
      Object.keys(registry).map((key) => [key, { resolution: { integrity: INTEGRITY } }]),
    ),
    snapshots: registry,
  });
  fs.mkdirSync(path.join(tmp, 'common', 'temp'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'common', 'temp', 'pnpm-lock.yaml'), text);
}

/** Write a file into the deploy folder and list it in extractor-metadata.json
 * `files`, as Rush's package extractor does for every file it copies. */
function deployFile(
  relativePath: string,
  content: string,
  deploy = targetFolder,
  into = meta,
): void {
  const file = path.join(deploy, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  into.files = [...(into.files ?? []), relativePath];
}

/** Materialize a third-party package where rush deploy puts it: pnpm's virtual
 * store under common/temp (scoped names use `+` in the store folder name). */
function materializeDeployedPackage(
  name: string,
  version: string,
  extra: Record<string, string> = {},
  deploy = targetFolder,
  into = meta,
): string {
  const root = `common/temp/node_modules/.pnpm/${name.replace('/', '+')}@${version}/node_modules/${name}`;
  deployFile(`${root}/package.json`, JSON.stringify({ name, version }), deploy, into);
  for (const [file, content] of Object.entries(extra))
    deployFile(`${root}/${file}`, content, deploy, into);
  return root;
}

/** A project manifest in the repo and the same manifest in the deploy folder. */
function writeProject(folder: string, manifest: object): void {
  const text = JSON.stringify(manifest);
  fs.mkdirSync(path.join(tmp, folder), { recursive: true });
  fs.writeFileSync(path.join(tmp, folder, 'package.json'), text);
  deployFile(`${folder}/package.json`, text);
}

const PNPM = 'common/temp/node_modules/.pnpm';
const HOIST = `${PNPM}/node_modules`;
const storeRoot = (name: string, version: string): string =>
  `${PNPM}/${name.replace('/', '+')}@${version}/node_modules/${name}`;

/** A link rush deploy recorded, from `linkPath` to `targetPath`, both relative
 * to the deploy folder. `onDisk` also creates it, as rush deploy does. */
function link(linkPath: string, targetPath: string, onDisk = false): void {
  meta.links = [...(meta.links ?? []), { kind: 'folderLink', linkPath, targetPath }];
  if (!onDisk) return;
  const at = path.join(targetFolder, ...linkPath.split('/'));
  fs.mkdirSync(path.dirname(at), { recursive: true });
  const target = path.relative(path.dirname(at), path.join(targetFolder, ...targetPath.split('/')));
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

/** The refusal of deployed packages the lockfile does not list, naming `key`. */
const unlisted = (key: string): RegExp =>
  new RegExp(
    `the deploy output holds (?:[^;]+; )*${key.replaceAll('.', '\\.')} at [^,;]+[,;].*` +
      'pnpm-lock\\.yaml does not list, so (?:it|they) did not come from this install',
  );

/** The edges of an SBOM, by bom-ref, leaving out refs with none. */
const edgesOf = (outcome: ReturnType<typeof generateSbom>): Record<string, string[]> =>
  Object.fromEntries(
    (outcome.bom.dependencies ?? [])
      .filter((d) => (d.dependsOn ?? []).length > 0)
      .map((d) => [d.ref, d.dependsOn ?? []]),
  );

/** The `sbom-rush:deploy-reach` value of each component that has one. */
const reachOf = (outcome: ReturnType<typeof generateSbom>): Record<string, string> =>
  Object.fromEntries(
    (outcome.bom.components ?? []).flatMap((c) =>
      (c.properties ?? [])
        .filter((p) => p.name === 'sbom-rush:deploy-reach')
        .map((p) => [c['bom-ref']!, p.value]),
    ),
  );

const componentRefs = (outcome: ReturnType<typeof generateSbom>): string[] =>
  (outcome.bom.components ?? []).map((c) => c['bom-ref']!);

/** The message generateSbom throws, or '' when it does not throw. */
function failureOf(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return '';
}

beforeEach(() => {
  tmp = realTmpDir('sbom-rush-generate-');
  targetFolder = path.join(tmp, 'deploy');
  rushProjects = [
    { packageName: 'web-app', projectFolder: 'projects/web-app' },
    { packageName: 'lib-a', projectFolder: 'projects/lib-a' },
  ];
  meta = {
    mainProjectName: 'web-app',
    projects: [
      { projectName: 'web-app', path: 'projects/web-app' },
      { projectName: 'lib-a', path: 'projects/lib-a' },
    ],
    files: [],
  };
  writeProject('projects/web-app', {
    name: 'web-app',
    version: '1.0.0',
    dependencies: { 'lib-a': 'workspace:*', ms: '2.1.3' },
  });
  writeProject('projects/lib-a', { name: 'lib-a', version: '1.0.0' });
  writeLockfile({ webDependencies: { ms: '2.1.3' }, registry: { 'ms@2.1.3': {} } });
  materializeDeployedPackage('ms', '2.1.3');
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('generateSbom: what the deploy holds, described from the lockfile', () => {
  it('generates an SBOM of the deployment, generator deploy-lockfile-v9, lifecycle post-build', () => {
    link('projects/web-app/node_modules/ms', storeRoot('ms', '2.1.3'), true);
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(outcome.generator).toBe('deploy-lockfile-v9');
    expect(outcome.notes).toEqual([]);
    expect(outcome.bom.metadata?.lifecycles).toEqual([{ phase: 'post-build' }]);
    expect(outcome.bom.metadata?.component?.['bom-ref']).toBe('pkg:npm/web-app@1.0.0');
    expect(componentRefs(outcome)).toEqual(['pkg:npm/lib-a@1.0.0', 'pkg:npm/ms@2.1.3']);
    expect(outcome.bom.dependencies).toEqual([
      { ref: 'pkg:npm/lib-a@1.0.0', dependsOn: [] },
      { ref: 'pkg:npm/ms@2.1.3', dependsOn: [] },
      { ref: 'pkg:npm/web-app@1.0.0', dependsOn: ['pkg:npm/lib-a@1.0.0', 'pkg:npm/ms@2.1.3'] },
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'runs no pnpm: a pnpm first on PATH is never called',
    () => {
      const bin = path.join(tmp, 'bin');
      const marker = path.join(tmp, 'pnpm-was-called');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'pnpm'), `#!/bin/sh\necho "$@" >> "${marker}"\nexit 1\n`);
      fs.chmodSync(path.join(bin, 'pnpm'), 0o755);
      const originalPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ''}`;
      try {
        expect(generateSbom(repo(), scenario, targetFolder, meta).generator).toBe(
          'deploy-lockfile-v9',
        );
      } finally {
        process.env.PATH = originalPath;
      }
      expect(fs.existsSync(marker)).toBe(false);
    },
  );

  it('imports no child-process module in the generation path', () => {
    for (const file of ['generate.ts', 'lockfile.ts', 'lockfileBom.ts']) {
      const source = fs.readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/child_process/);
    }
  });

  it.each(['9.15.9', '10.30.3', '11.11.0', '12.6.0'])(
    'does not depend on which pnpm installed the repo (%s)',
    (pnpmVersion) => {
      expect(generateSbom(repo({ pnpmVersion }), scenario, targetFolder, meta).generator).toBe(
        'deploy-lockfile-v9',
      );
    },
  );

  it('refuses an npm Rush repo', () => {
    expect(() =>
      generateSbom(
        repo({ pnpmVersion: undefined, npmVersion: '10.0.0' }),
        scenario,
        targetFolder,
        meta,
      ),
    ).toThrow(/uses npm, but sbom-rush reads pnpm workspace lockfiles/);
  });

  it('asks for rush install when the workspace lockfile is missing', () => {
    fs.rmSync(path.join(tmp, 'common', 'temp', 'pnpm-lock.yaml'));
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /workspace lockfile .*pnpm-lock\.yaml is missing - run `rush install`/s,
    );
  });

  it('refuses a lockfile format other than v9, naming it', () => {
    fs.writeFileSync(
      path.join(tmp, 'common', 'temp', 'pnpm-lock.yaml'),
      "lockfileVersion: '6.0'\nimporters: {}\n",
    );
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /declares lockfileVersion "6\.0", but sbom-rush reads lockfile v9 only/,
    );
  });

  describe('with Rush subspaces enabled', () => {
    const writeSubspaces = (text: string): string => {
      const file = path.join(tmp, 'common', 'config', 'rush', 'subspaces.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      return file;
    };

    it('refuses a shipped project whose subspace subspaces.json does not declare', () => {
      const file = writeSubspaces('{ "subspacesEnabled": true, "subspaceNames": ["tools"] }');
      rushProjects = [
        { packageName: 'web-app', projectFolder: 'projects/web-app' },
        { packageName: 'lib-a', projectFolder: 'projects/lib-a', subspaceName: 'other' },
      ];
      expect(failureOf(() => generateSbom(repo(), scenario, targetFolder, meta))).toBe(
        `rush.json puts lib-a in the subspace "other", which ${file} does not declare`,
      );
    });

    it('refuses a deployment that ships projects from more than one subspace', () => {
      writeSubspaces('{ "subspacesEnabled": true, "subspaceNames": ["tools"] }');
      rushProjects = [
        { packageName: 'web-app', projectFolder: 'projects/web-app' },
        { packageName: 'lib-a', projectFolder: 'projects/lib-a', subspaceName: 'tools' },
      ];
      expect(failureOf(() => generateSbom(repo(), scenario, targetFolder, meta))).toBe(
        'the deployment of web-app ships projects from more than one Rush subspace ' +
          '(default: web-app; tools: lib-a); each subspace has its own lockfile, and ' +
          'sbom-rush describes a deployment from one',
      );
    });

    it('treats an empty subspaceName as the default subspace, as Rush does', () => {
      writeSubspaces('{ "subspacesEnabled": true }');
      rushProjects = [
        { packageName: 'web-app', projectFolder: 'projects/web-app', subspaceName: '' },
        { packageName: 'lib-a', projectFolder: 'projects/lib-a' },
      ];
      expect(failureOf(() => generateSbom(repo(), scenario, targetFolder, meta))).toMatch(
        /^the subspace "default" lockfile .*common\/temp\/default\/pnpm-lock\.yaml is missing/,
      );
    });

    it('names subspaces.json when it cannot be read', () => {
      const file = writeSubspaces('{ "subspacesEnabled": "yes" }');
      expect(failureOf(() => generateSbom(repo(), scenario, targetFolder, meta))).toMatch(
        new RegExp(`^cannot read ${file.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}: `),
      );
    });
  });

  it('refuses a deployed version the lockfile does not list: a stale deploy', () => {
    writeLockfile({ webDependencies: { ms: '2.1.4' }, registry: { 'ms@2.1.4': {} } });
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(unlisted('ms@2.1.3'));
  });

  it('refuses a deployed package the lockfile does not list at all', () => {
    materializeDeployedPackage('extra', '1.0.0');
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      unlisted('extra@1.0.0'),
    );
  });

  it('refuses a deployed package whose lockfile snapshot has no packages entry', () => {
    writeLockfile({ webDependencies: { ms: '2.1.3' }, registry: { 'ms@2.1.3': {} } });
    const lockfile = path.join(tmp, 'common', 'temp', 'pnpm-lock.yaml');
    fs.appendFileSync(lockfile, '  extra@1.0.0: {}\n');
    materializeDeployedPackage('extra', '1.0.0');
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /"extra@1\.0\.0" \(deployed at common\/temp\/node_modules\/\.pnpm\/extra@1\.0\.0\/node_modules\/extra\) has no packages entry/,
    );
  });

  it('refuses deploy-vs-workspace version skew instead of describing another build', () => {
    fs.writeFileSync(
      path.join(tmp, 'projects/web-app/package.json'),
      JSON.stringify({ name: 'web-app', version: '2.0.0' }),
    );
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /version skew for workspace project "web-app": the deploy folder shipped 1\.0\.0 but the workspace declares 2\.0\.0.*rush deploy/s,
    );
  });

  it('refuses a shipped project that rush.json does not list', () => {
    rushProjects = rushProjects.filter((p) => p.packageName !== 'lib-a');
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /the shipped project lib-a is not a project in rush\.json/,
    );
  });

  it('fails naming the missing snapshot and the importer', () => {
    writeLockfile({ webDependencies: { ms: '2.1.3' }, registry: {} });
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /has no snapshot "ms@2\.1\.3" for dependency "ms" of importer "\.\.\/\.\.\/projects\/web-app"/,
    );
  });

  it('leaves out an optional package the deployment does not hold, with a note', () => {
    writeLockfile({
      webDependencies: { ms: '2.1.3' },
      libOptional: { 'platform-only': '1.0.0' },
      registry: { 'ms@2.1.3': {}, 'platform-only@1.0.0': {} },
    });
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(componentRefs(outcome)).not.toContain('pkg:npm/platform-only@1.0.0');
    expect(outcome.notes).toEqual([
      'optional: 1 optional package(s) in the lockfile closure are not in the deploy output and ' +
        'were left out: platform-only@1.0.0',
    ]);
  });

  it('keeps an optional package the deployment does hold', () => {
    writeLockfile({
      webDependencies: { ms: '2.1.3' },
      libOptional: { 'platform-only': '1.0.0' },
      registry: { 'ms@2.1.3': {}, 'platform-only@1.0.0': {} },
    });
    materializeDeployedPackage('platform-only', '1.0.0');
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(componentRefs(outcome)).toContain('pkg:npm/platform-only@1.0.0');
    expect(outcome.notes).toEqual([]);
  });

  it('rejects when the main project has no path in extractor-metadata.json', () => {
    meta.projects = meta.projects.filter((p) => p.projectName !== 'web-app');
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /extractor-metadata\.json lists no path for web-app/,
    );
  });

  it('refuses an escaping main-project path', () => {
    const outside = path.join(tmp, 'outside-project');
    fs.mkdirSync(outside);
    fs.writeFileSync(
      path.join(outside, 'package.json'),
      JSON.stringify({ name: 'web-app', version: '1.0.0' }),
    );
    const escapingMeta: ExtractorMetadata = {
      mainProjectName: 'web-app',
      projects: [{ projectName: 'web-app', path: '../outside-project' }],
    };
    expect(() => generateSbom(repo(), scenario, targetFolder, escapingMeta)).toThrow(
      /main project.*projects\[\]\.path.*escapes the deploy folder/s,
    );
  });
});

const fixtureText = (relative: string): string =>
  fs.readFileSync(new URL(`./__fixtures__/${relative}`, import.meta.url), 'utf8');

const scopedScenario: DeployScenario = {
  name: 'web',
  configPath: '(test)',
  deploymentProjectNames: ['@example/web-app'],
  includeDevDependencies: false,
};

/** The scoped fixture workspace as a repo (its manifests and lockfile) plus a
 * rush-deploy-shaped folder holding its shipped projects and the three
 * registry packages in their closure. */
function scopedDeployment(carrierExtras: Record<string, string> = {}): {
  deploy: string;
  scopedMeta: ExtractorMetadata;
} {
  rushProjects = [
    { packageName: '@example/web-app', projectFolder: 'projects/web-app' },
    { packageName: '@example/lib-s', projectFolder: 'projects/lib-s' },
    { packageName: 'lib-a', projectFolder: 'projects/lib-a' },
  ];
  fs.writeFileSync(
    path.join(tmp, 'common/temp/pnpm-lock.yaml'),
    fixtureText('scoped-workspace/common/temp/pnpm-lock.yaml'),
  );
  const deploy = path.join(tmp, 'deploy-scoped');
  const scopedMeta: ExtractorMetadata = {
    mainProjectName: '@example/web-app',
    projects: [
      { projectName: '@example/web-app', path: 'projects/web-app' },
      { projectName: '@example/lib-s', path: 'projects/lib-s' },
      { projectName: 'lib-a', path: 'projects/lib-a' },
    ],
    files: [],
  };
  for (const project of ['web-app', 'lib-s', 'lib-a']) {
    const manifest = fixtureText(`scoped-workspace/projects/${project}/package.json`);
    fs.mkdirSync(path.join(tmp, 'projects', project), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'projects', project, 'package.json'), manifest);
    deployFile(`projects/${project}/package.json`, manifest, deploy, scopedMeta);
  }
  materializeDeployedPackage('@example/registry-dep', '2.0.0', {}, deploy, scopedMeta);
  materializeDeployedPackage('ms', '2.1.3', {}, deploy, scopedMeta);
  materializeDeployedPackage('fixture-carrier', '1.0.0', carrierExtras, deploy, scopedMeta);
  return { deploy, scopedMeta };
}

/** Manifests that real packages ship inside their own folders: a test-fixture
 * workspace (as resolve@1.22.x does), a doc workspace (as effect@4.x does), and
 * fixture packages under a nested node_modules. None is an installed package. */
const NESTED_MANIFESTS: Record<string, string> = {
  'test/resolver/multirepo/package.json': JSON.stringify({
    name: 'nested-fixture-workspace',
    private: true,
    version: '0.0.0',
  }),
  'ai-docs/package.json': JSON.stringify({ name: 'carrier-docs', version: '0.0.0' }),
  'test/node_modules/inner-fixture/package.json': JSON.stringify({
    name: 'inner-fixture',
    version: '9.9.9',
  }),
  'test/node_modules/@inner/scoped-fixture/package.json': JSON.stringify({
    name: '@inner/scoped-fixture',
    version: '9.9.9',
  }),
};

describe('scoped packages end to end', () => {
  it('produces an SBOM for a scoped deployment with scoped workspace and registry packages', () => {
    const { deploy, scopedMeta } = scopedDeployment();
    const outcome = generateSbom(repo(), scopedScenario, deploy, scopedMeta);
    expect(componentRefs(outcome).toSorted()).toEqual([
      'pkg:npm/%40example/lib-s@1.2.0',
      'pkg:npm/%40example/registry-dep@2.0.0',
      'pkg:npm/fixture-carrier@1.0.0',
      'pkg:npm/lib-a@1.0.0',
      'pkg:npm/ms@2.1.3',
    ]);
  });

  it('refuses a deployed scoped package the lockfile does not list', () => {
    const { deploy, scopedMeta } = scopedDeployment();
    materializeDeployedPackage('@example/extra', '3.0.0', {}, deploy, scopedMeta);
    expect(() => generateSbom(repo(), scopedScenario, deploy, scopedMeta)).toThrow(
      unlisted('@example/extra@3.0.0'),
    );
  });

  it('refuses a scoped root whose manifest version differs from its store folder', () => {
    const { deploy, scopedMeta } = scopedDeployment();
    const registryDir = path.join(
      deploy,
      'common/temp/node_modules/.pnpm/@example+registry-dep@2.0.0/node_modules/@example/registry-dep',
    );
    fs.writeFileSync(
      path.join(registryDir, 'package.json'),
      JSON.stringify({ name: '@example/registry-dep', version: '2.0.1' }),
    );
    expect(() => generateSbom(repo(), scopedScenario, deploy, scopedMeta)).toThrow(
      /deployed package root .*@example\/registry-dep declares @example\/registry-dep@2\.0\.1, which does not match its store folder/,
    );
  });

  // A tarball manifest may carry a leading v or =; npm cleans it on publish, so
  // the registry, the lockfile and the store folder all say 2.0.0.
  it.each(['v2.0.0', '=2.0.0', ' v2.0.0 '])(
    'reads a root whose manifest version is %j as the version npm records',
    (declared) => {
      const { deploy, scopedMeta } = scopedDeployment();
      const registryDir = path.join(
        deploy,
        'common/temp/node_modules/.pnpm/@example+registry-dep@2.0.0/node_modules/@example/registry-dep',
      );
      fs.writeFileSync(
        path.join(registryDir, 'package.json'),
        JSON.stringify({ name: '@example/registry-dep', version: declared }),
      );
      const outcome = generateSbom(repo(), scopedScenario, deploy, scopedMeta);
      const component = outcome.bom.components?.find((c) => c.name === 'registry-dep');
      expect(component?.version).toBe('2.0.0');
      expect(component?.purl).toBe('pkg:npm/%40example/registry-dep@2.0.0');
      expect(componentRefs(outcome)).toContain('pkg:npm/%40example/registry-dep@2.0.0');
    },
  );

  it('still refuses a v-prefixed manifest version that differs from its store folder, naming it as declared', () => {
    const { deploy, scopedMeta } = scopedDeployment();
    const registryDir = path.join(
      deploy,
      'common/temp/node_modules/.pnpm/@example+registry-dep@2.0.0/node_modules/@example/registry-dep',
    );
    fs.writeFileSync(
      path.join(registryDir, 'package.json'),
      JSON.stringify({ name: '@example/registry-dep', version: 'v2.0.1' }),
    );
    expect(() => generateSbom(repo(), scopedScenario, deploy, scopedMeta)).toThrow(
      /declares @example\/registry-dep@v2\.0\.1, which does not match its store folder @example\+registry-dep@2\.0\.0/,
    );
  });
});

describe('deploy inventory: package roots from extractor-metadata.json and the disk', () => {
  /** web-app also depends on fixture-carrier, which depends on `carried`. */
  const withCarrier = (carried: Record<string, string> = {}) =>
    writeLockfile({
      webDependencies: { ms: '2.1.3', 'fixture-carrier': '1.0.0' },
      registry: {
        'ms@2.1.3': {},
        'fixture-carrier@1.0.0': { dependencies: carried },
        ...Object.fromEntries(Object.entries(carried).map(([n, v]) => [`${n}@${v}`, {}])),
      },
    });

  it('ignores package.json files nested inside a deployed third-party package', () => {
    withCarrier();
    materializeDeployedPackage('fixture-carrier', '1.0.0', NESTED_MANIFESTS);
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect((outcome.bom.components ?? []).map((c) => c.name)).toEqual([
      'fixture-carrier',
      'lib-a',
      'ms',
    ]);
    expect(outcome.notes).toEqual([]);
  });

  it('ignores package.json files nested inside a shipped workspace project', () => {
    deployFile(
      'projects/lib-a/test/fixtures/node_modules/workspace-fixture/package.json',
      JSON.stringify({ name: 'workspace-fixture', version: '0.0.0' }),
    );
    expect(generateSbom(repo(), scenario, targetFolder, meta).notes).toEqual([]);
  });

  it('ignores nested manifests inside scoped deployments too', () => {
    const { deploy, scopedMeta } = scopedDeployment(NESTED_MANIFESTS);
    expect(generateSbom(repo(), scopedScenario, deploy, scopedMeta).generator).toBe(
      'deploy-lockfile-v9',
    );
  });

  /** A package written to the deploy folder but not listed in `files`. */
  function writeUnlistedPackage(name: string, version: string): void {
    const dir = path.join(
      targetFolder,
      `common/temp/node_modules/.pnpm/${name}@${version}/node_modules/${name}`,
    );
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  }

  it('inventories a package root on disk that files omits, and refuses it unlisted', () => {
    writeUnlistedPackage('stray', '1.0.0');
    const message = failureOf(() => generateSbom(repo(), scenario, targetFolder, meta));
    expect(message).toMatch(unlisted('stray@1.0.0'));
    expect(message).toMatch(
      /\[inventory: 1 package root\(s\) on disk are missing from extractor-metadata\.json files and were inventoried: common\/temp\/node_modules\/\.pnpm\/stray@1\.0\.0\/node_modules\/stray\]/,
    );
  });

  it('accepts a disk-only root that the SBOM reports, and notes that the sources differ', () => {
    writeUnlistedPackage('stray', '1.0.0');
    writeLockfile({
      webDependencies: { ms: '2.1.3', stray: '1.0.0' },
      registry: { 'ms@2.1.3': {}, 'stray@1.0.0': {} },
    });
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(outcome.notes).toHaveLength(1);
    expect(outcome.notes[0]).toMatch(/^inventory: 1 package root\(s\) on disk are missing/);
  });

  const BUNDLED: Record<string, string> = {
    'node_modules/bundled/package.json': JSON.stringify({ name: 'bundled', version: '1.0.0' }),
    'node_modules/@bundle/scoped/package.json': JSON.stringify({
      name: '@bundle/scoped',
      version: '1.0.0',
    }),
    'node_modules/bundled/node_modules/deeper/package.json': JSON.stringify({
      name: 'deeper',
      version: '1.0.0',
    }),
  };

  it('inventories bundled dependencies, and refuses every one the lockfile does not list', () => {
    withCarrier();
    materializeDeployedPackage('fixture-carrier', '1.0.0', BUNDLED);
    const message = failureOf(() => generateSbom(repo(), scenario, targetFolder, meta));
    for (const key of ['@bundle/scoped@1.0.0', 'bundled@1.0.0', 'deeper@1.0.0']) {
      expect(message).toMatch(unlisted(key));
    }
    expect(message).toMatch(/so they did not come/);
  });

  it('accepts bundled dependencies that the SBOM reports', () => {
    withCarrier({ bundled: '1.0.0', '@bundle/scoped': '1.0.0', deeper: '1.0.0' });
    materializeDeployedPackage('fixture-carrier', '1.0.0', BUNDLED);
    expect(generateSbom(repo(), scenario, targetFolder, meta).notes).toEqual([]);
  });

  it("inventories a package in a shipped project's own node_modules", () => {
    deployFile(
      'projects/web-app/node_modules/project-local/package.json',
      JSON.stringify({ name: 'project-local', version: '1.0.0' }),
    );
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      unlisted('project-local@1.0.0'),
    );
  });

  it('does not follow symbolic links while walking the deploy folder', () => {
    const outside = path.join(tmp, 'outside-linked');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(
      path.join(outside, 'package.json'),
      JSON.stringify({ name: 'linked-outside', version: '1.0.0' }),
    );
    const projectModules = path.join(targetFolder, 'projects/web-app/node_modules');
    fs.mkdirSync(projectModules, { recursive: true });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    // Followed, the first would be inventoried and then refused as escaping the
    // deployment; the second would loop the walk.
    fs.symlinkSync(outside, path.join(projectModules, 'linked-outside'), linkType);
    fs.symlinkSync(targetFolder, path.join(projectModules, 'loop'), linkType);

    expect(generateSbom(repo(), scenario, targetFolder, meta).notes).toEqual([]);
  });

  it('fails naming the file when a listed package root is missing from the deploy folder', () => {
    meta.files = [
      ...(meta.files ?? []),
      'common/temp/node_modules/.pnpm/gone@1.0.0/node_modules/gone/package.json',
    ];
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /cannot read deployed package manifest .*gone.*package\.json.*\[inventory: 1 package root\(s\) listed in extractor-metadata\.json files are not real folders on disk/s,
    );
  });

  it('fails when extractor-metadata.json lists no files', () => {
    delete meta.files;
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /extractor-metadata\.json has no "files" list.*rush deploy/s,
    );
  });

  it('refuses a listed package root that resolves outside the deploy folder', () => {
    const outside = path.join(tmp, 'outside-pkg');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(
      path.join(outside, 'package.json'),
      JSON.stringify({ name: 'evil', version: '1.0.0' }),
    );
    const storeDir = path.join(
      targetFolder,
      'common/temp/node_modules/.pnpm/evil@1.0.0/node_modules',
    );
    fs.mkdirSync(storeDir, { recursive: true });
    fs.symlinkSync(
      outside,
      path.join(storeDir, 'evil'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    meta.files = [
      ...(meta.files ?? []),
      'common/temp/node_modules/.pnpm/evil@1.0.0/node_modules/evil/package.json',
    ];
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /escapes the deploy folder/,
    );
  });
});

describe('deployed package roots: manifest identity must match the root', () => {
  const optionalLockfile = () =>
    writeLockfile({
      webDependencies: { ms: '2.1.3' },
      libOptional: { 'optional-native': '1.0.0' },
      registry: { 'ms@2.1.3': {}, 'optional-native@1.0.0': {} },
    });
  const optionalRoot = () =>
    materializeDeployedPackage('optional-native', '1.0.0', { 'index.js': 'module.exports = 1;' });
  const rewriteManifest = (root: string, manifest: unknown) =>
    fs.writeFileSync(path.join(targetFolder, root, 'package.json'), JSON.stringify(manifest));

  it('control: a root whose manifest matches is reported without notes', () => {
    optionalLockfile();
    optionalRoot();
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(componentRefs(outcome)).toContain('pkg:npm/optional-native@1.0.0');
    expect(outcome.notes).toEqual([]);
  });

  it.each([
    ['no version', { name: 'optional-native' }],
    ['an empty manifest', {}],
    ['an empty name', { name: '', version: '1.0.0' }],
    ['an empty version', { name: 'optional-native', version: '' }],
    ['a non-string version', { name: 'optional-native', version: 1 }],
  ])('refuses an optional root whose manifest has %s', (_label, manifest) => {
    optionalLockfile();
    rewriteManifest(optionalRoot(), manifest);
    const message = failureOf(() => generateSbom(repo(), scenario, targetFolder, meta));
    expect(message).toMatch(/optional-native.*without a non-empty string name and version/);
    expect(message).not.toMatch(/left out/);
  });

  it('refuses an optional root whose manifest names another shipped package', () => {
    optionalLockfile();
    rewriteManifest(optionalRoot(), { name: 'ms', version: '2.1.3' });
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /optional-native declares ms@2\.1\.3, which does not match its path/,
    );
  });

  it('refuses an optional root declared at another version', () => {
    optionalLockfile();
    rewriteManifest(optionalRoot(), { name: 'optional-native', version: '9.9.9' });
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /declares optional-native@9\.9\.9, which does not match its store folder/,
    );
  });

  it('control: an extra root the lockfile does not know is refused as unlisted', () => {
    writeLockfile({ webDependencies: { ms: '2.1.3' }, registry: { 'ms@2.1.3': {} } });
    materializeDeployedPackage('extra-root', '6.6.6');
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      unlisted('extra-root@6.6.6'),
    );
  });

  it.each([
    ['an empty manifest', {}],
    ['another shipped package identity', { name: 'ms', version: '2.1.3' }],
  ])('refuses an extra root whose manifest is %s', (_label, manifest) => {
    writeLockfile({ webDependencies: { ms: '2.1.3' }, registry: { 'ms@2.1.3': {} } });
    rewriteManifest(materializeDeployedPackage('extra-root', '6.6.6'), manifest);
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(/extra-root/);
  });

  it('refuses a store folder whose name does not start with the declared name@version', () => {
    writeLockfile({ webDependencies: { ms: '2.1.3' }, registry: { 'ms@2.1.3': {} } });
    deployFile(
      'common/temp/node_modules/.pnpm/other@1.0.0/node_modules/extra-root/package.json',
      JSON.stringify({ name: 'extra-root', version: '1.0.0' }),
    );
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /store folder other@1\.0\.0/,
    );
  });

  it('reads a store folder with a peer suffix after name@version as matching', () => {
    writeLockfile({ webDependencies: { ms: '2.1.3' }, registry: { 'ms@2.1.3': {} } });
    deployFile(
      'common/temp/node_modules/.pnpm/extra-root@1.0.0_peer@2.0.0/node_modules/extra-root/package.json',
      JSON.stringify({ name: 'extra-root', version: '1.0.0' }),
    );
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      unlisted('extra-root@1.0.0'),
    );
  });

  it('refuses a store folder that only starts with the declared name@version', () => {
    writeLockfile({ webDependencies: { ms: '2.1.3' }, registry: { 'ms@2.1.3': {} } });
    deployFile(
      'common/temp/node_modules/.pnpm/ms@2.1.30/node_modules/ms/package.json',
      JSON.stringify({ name: 'ms', version: '2.1.3' }),
    );
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /declares ms@2\.1\.3, which does not match its store folder ms@2\.1\.30/,
    );
  });

  it('reads a store folder with a parenthesised peer suffix after name@version as matching', () => {
    writeLockfile({ webDependencies: { ms: '2.1.3' }, registry: { 'ms@2.1.3': {} } });
    deployFile(
      'common/temp/node_modules/.pnpm/extra-root@1.0.0(peer@2.0.0)/node_modules/extra-root/package.json',
      JSON.stringify({ name: 'extra-root', version: '1.0.0' }),
    );
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      unlisted('extra-root@1.0.0'),
    );
  });

  it('is not a package root: a package.json in a dot folder under node_modules', () => {
    deployFile(
      'projects/web-app/node_modules/.cache/package.json',
      JSON.stringify({ name: 'cache-tool', version: '1.0.0' }),
    );
    expect(generateSbom(repo(), scenario, targetFolder, meta).notes).toEqual([]);
  });

  it('refuses a plain node_modules root whose folder name differs from its manifest name', () => {
    writeLockfile({ webDependencies: { ms: '2.1.3' }, registry: { 'ms@2.1.3': {} } });
    deployFile(
      'projects/web-app/node_modules/folder-name/package.json',
      JSON.stringify({ name: 'manifest-name', version: '1.0.0' }),
    );
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /folder-name declares manifest-name@1\.0\.0, which does not match its path/,
    );
  });

  it('counts peer variants of one name@version, each matching its store folder, as one package', () => {
    writeLockfile({ webDependencies: { ms: '2.1.3' }, registry: { 'ms@2.1.3': {} } });
    deployFile(
      'common/temp/node_modules/.pnpm/ms@2.1.3_peer@1.0.0/node_modules/ms/package.json',
      JSON.stringify({ name: 'ms', version: '2.1.3' }),
    );
    materializeDeployedPackage('ms', '2.1.3');
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(componentRefs(outcome).filter((ref) => ref === 'pkg:npm/ms@2.1.3')).toHaveLength(1);
  });
});

describe("selectPackageRoots: only another package's content is dropped", () => {
  const store = 'common/temp/node_modules/.pnpm';
  const VIRTUAL_STORE = [
    `${store}/ms@2.1.3/node_modules/ms`,
    `${store}/@s+a@1.0.0/node_modules/@s/a`,
    `${store}/a@1.0.0/node_modules/a/node_modules/bundled`,
    `${store}/a@1.0.0/node_modules/a/node_modules/@b/scoped`,
    `${store}/node_modules/hoisted`,
  ];

  it.each([[['common']], [['.']], [['']], [['common', '.']]])(
    'a project at %j drops nothing in the virtual store',
    (projectPaths) => {
      expect(selectPackageRoots(VIRTUAL_STORE, projectPaths)).toEqual(
        VIRTUAL_STORE.toSorted(compareCodePoints),
      );
    },
  );

  it('still drops a fixture inside a store package when a project sits at common', () => {
    const resolveRoot = `${store}/resolve@1.22.12/node_modules/resolve`;
    const fixture = `${resolveRoot}/test/resolver/multirepo/node_modules/fixture`;
    expect(selectPackageRoots([resolveRoot, fixture], ['common'])).toEqual([resolveRoot]);
  });

  it.each([
    ['bundled dependency', 'node_modules/b', true],
    ['scoped bundled dependency', 'node_modules/@s/b', true],
    ['chain of bundled dependencies', 'node_modules/b/node_modules/@s/c/node_modules/d', true],
    ['path through the virtual store', 'x/node_modules/.pnpm/y@1/node_modules/y', true],
    ['test fixture', 'test/node_modules/fixture', false],
    ['scoped test fixture', 'test/fixtures/node_modules/@s/fixture', false],
    ['fixture under a bundled dependency', 'node_modules/b/test/node_modules/fixture', false],
  ])('a %s inside a package root is kept: %s -> %s', (_label, rest, kept) => {
    const container = `${store}/carrier@1.0.0/node_modules/carrier`;
    const candidate = `${container}/${rest}`;
    expect(selectPackageRoots([container, candidate], []).includes(candidate)).toBe(kept);
  });

  it("keeps a project's own node_modules and drops its fixtures", () => {
    const own = 'projects/app/node_modules/x';
    const fixture = 'projects/app/test/node_modules/y';
    expect(selectPackageRoots([own, fixture], ['projects/app'])).toEqual([own]);
  });
});

describe('shippedProjectInfos (audit S5)', () => {
  it('unions dependencies, peerDependencies, and optionalDependencies for workspace edges', () => {
    const dir = path.join(tmp, 'deploy-edges');
    for (const [name, pkg] of Object.entries({
      'web-app': {
        name: 'web-app',
        version: '1.0.0',
        dependencies: { 'lib-a': 'workspace:*' },
        peerDependencies: { 'lib-b': 'workspace:*' },
        optionalDependencies: { 'lib-c': 'workspace:*' },
        devDependencies: { 'lib-d': 'workspace:*' },
      },
      'lib-a': { name: 'lib-a', version: '1.0.0' },
      'lib-b': { name: 'lib-b', version: '1.0.0' },
      'lib-c': { name: 'lib-c', version: '1.0.0' },
      'lib-d': { name: 'lib-d', version: '1.0.0' },
    })) {
      fs.mkdirSync(path.join(dir, name), { recursive: true });
      fs.writeFileSync(path.join(dir, name, 'package.json'), JSON.stringify(pkg));
    }
    const edgeMeta = {
      mainProjectName: 'web-app',
      projects: ['web-app', 'lib-a', 'lib-b', 'lib-c', 'lib-d'].map((n) => ({
        projectName: n,
        path: n,
      })),
    };
    const prod = shippedProjectInfos(dir, edgeMeta, false);
    expect(prod.find((p) => p.name === 'web-app')?.workspaceDependencies.toSorted()).toEqual([
      'lib-a',
      'lib-b',
      'lib-c',
    ]);
    const withDev = shippedProjectInfos(dir, edgeMeta, true);
    expect(withDev.find((p) => p.name === 'web-app')?.workspaceDependencies.toSorted()).toEqual([
      'lib-a',
      'lib-b',
      'lib-c',
      'lib-d',
    ]);
  });

  it('explains a missing package.json instead of a raw ENOENT', () => {
    const dir = path.join(tmp, 'deploy-missing');
    fs.mkdirSync(dir, { recursive: true });
    expect(() =>
      shippedProjectInfos(dir, {
        mainProjectName: 'x',
        projects: [{ projectName: 'x', path: 'x' }],
      }),
    ).toThrow(/cannot read .*package\.json.*patternsToExclude/s);
  });

  it('refuses a deployed workspace manifest without a verifiable version', () => {
    const dir = path.join(tmp, 'deploy-versionless');
    fs.mkdirSync(path.join(dir, 'web-app'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'web-app', 'package.json'),
      JSON.stringify({ name: 'web-app' }),
    );

    expect(() =>
      shippedProjectInfos(dir, {
        mainProjectName: 'web-app',
        projects: [{ projectName: 'web-app', path: 'web-app' }],
      }),
    ).toThrow(/deployed manifest.*web-app.*valid version/s);
  });
});

/** The lines a refusal adds under its first line. */
const lines = (message: string): string[] => message.split('\n').slice(1);

/** A registry package in the deploy, with its own package.json fields. */
function deployPackage(name: string, version: string, manifest: object = {}): string {
  const root = storeRoot(name, version);
  deployFile(`${root}/package.json`, JSON.stringify({ name, version, ...manifest }));
  return root;
}

/** web-app depends on ms@2.1.3 and `dependencies`; the lockfile holds `registry` too. */
function install(dependencies: Record<string, string>, registry: Registry): void {
  writeLockfile({
    webDependencies: { ms: '2.1.3', ...dependencies },
    registry: { 'ms@2.1.3': {}, ...registry },
  });
}

const DEPLOY_NOTE =
  'deploy: the SBOM lists what the deploy output holds, which differs from the lockfile closure: ';

/**
 * Where the deploy and the lockfile closure differ, the SBOM lists what the
 * deploy holds and a note names why each package is on one side only. The
 * classes come from how rush deploy's extractor crawls (unbound.ts); each
 * fixture plants one the way a real pnpm install and rush deploy lay it out.
 */
describe('generateSbom: a deploy that differs from the lockfile closure', () => {
  it('extension edge: leaves out what the deploy lacks, naming the edge package.json does not declare', () => {
    install(
      { logger: '6.0.0' },
      {
        'logger@6.0.0': { dependencies: { pretty: '4.0.0' } },
        'pretty@4.0.0': { dependencies: { colors: '1.0.0' } },
        'colors@1.0.0': {},
      },
    );
    deployPackage('logger', '6.0.0', { dependencies: { 'fast-redact': '^3.0.0' } });
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(componentRefs(outcome)).toEqual([
      'pkg:npm/lib-a@1.0.0',
      'pkg:npm/logger@6.0.0',
      'pkg:npm/ms@2.1.3',
    ]);
    expect(outcome.notes).toHaveLength(1);
    expect(outcome.notes[0]!.split('\n')).toEqual([
      `${DEPLOY_NOTE}2 closure package(s) are not deployed and were left out, and 0 deployed package(s) are outside the closure`,
      "      extension edge, 2 not deployed: the lockfile gives a deployed package a dependency its package.json does not declare, as a package extension adds (Rush's globalPackageExtensions). rush deploy copies only what a package.json declares. No deploy scenario setting changes this.",
      '        logger@6.0.0 -> "pretty": pretty@4.0.0, and 1 reached through it: colors@1.0.0',
    ]);
    expect(reachOf(outcome)).toEqual({});
  });

  it('optional peer: leaves it out with a note that names the class', () => {
    install(
      { client: '1.0.0' },
      {
        'client@1.0.0': { optionalDependencies: { debug: '4.0.0' } },
        'debug@4.0.0': { dependencies: { tiny: '1.0.0' } },
        'tiny@1.0.0': {},
      },
    );
    deployPackage('client', '1.0.0', { peerDependenciesMeta: { debug: { optional: true } } });
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(componentRefs(outcome)).toEqual([
      'pkg:npm/client@1.0.0',
      'pkg:npm/lib-a@1.0.0',
      'pkg:npm/ms@2.1.3',
    ]);
    expect(outcome.notes).toEqual([
      'optional: 2 optional package(s) in the lockfile closure are not in the deploy output and ' +
        'were left out: debug@4.0.0, tiny@1.0.0; optional peer (named only in ' +
        'peerDependenciesMeta, which rush deploy does not read; no deploy scenario setting ' +
        'changes this): client@1.0.0 -> "debug": debug@4.0.0, and 1 reached through it: ' +
        'tiny@1.0.0',
    ]);
  });

  it('optional peer: names the class when the lockfile records the edge as required', () => {
    install(
      { client: '1.0.0' },
      { 'client@1.0.0': { dependencies: { debug: '4.0.0' } }, 'debug@4.0.0': {} },
    );
    deployPackage('client', '1.0.0', { peerDependenciesMeta: { debug: { optional: true } } });
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(componentRefs(outcome)).not.toContain('pkg:npm/debug@4.0.0');
    expect(lines(outcome.notes[0]!)).toEqual([
      '      optional peer, 1 not deployed: a deployed package names the dependency only in peerDependenciesMeta, which rush deploy does not read. No deploy scenario setting changes this.',
      '        client@1.0.0 -> "debug": debug@4.0.0',
    ]);
  });

  it('hoist replica: lists the copies, marks how each shipped and names the setting', () => {
    install({}, { 'axios@0.25.0': { dependencies: { follow: '1.0.0' } }, 'follow@1.0.0': {} });
    const axios = deployPackage('axios', '0.25.0', { license: 'MIT' });
    const follow = deployPackage('follow', '1.0.0');
    link(`${HOIST}/axios`, axios, true);
    link(`${PNPM}/axios@0.25.0/node_modules/follow`, follow, true);
    link(`${HOIST}/ms`, storeRoot('ms', '2.1.3'), true);
    const deployWeb = path.join(tmp, 'common', 'config', 'rush', 'deploy-web.json');
    const outcome = generateSbom(
      repo(),
      { ...scenario, configPath: deployWeb },
      targetFolder,
      meta,
    );
    expect(outcome.notes[0]!.split('\n')).toEqual([
      `${DEPLOY_NOTE}0 closure package(s) are not deployed and were left out, and 2 deployed package(s) are outside the closure`,
      '      hoist replica, 2 deployed outside the lockfile closure: for each package it copies, rush deploy also copies the version pnpm hoisted under that name, and its dependencies. Setting "omitPnpmWorkaroundLinks": true in common/config/rush/deploy-web.json stops these copies, and also changes what ships: the deploy loses the links that let a package load a dependency it does not declare.',
      `        from ${HOIST}: axios@0.25.0`,
      '        as their dependencies: follow@1.0.0 (of axios@0.25.0)',
    ]);
    expect(reachOf(outcome)).toEqual({
      'pkg:npm/axios@0.25.0': 'hoist-replica',
      'pkg:npm/follow@1.0.0': 'hoist-replica-dependency',
    });
    const axiosComponent = outcome.bom.components?.find((c) => c.name === 'axios');
    expect(axiosComponent?.hashes).toEqual([
      { alg: 'SHA-512', content: Buffer.from(INTEGRITY.slice(7), 'base64').toString('hex') },
    ]);
    expect(axiosComponent?.licenses).toEqual([
      { license: { id: 'MIT', acknowledgement: 'declared' } },
    ]);
    expect(edgesOf(outcome)).toEqual({
      'pkg:npm/axios@0.25.0': ['pkg:npm/follow@1.0.0'],
      'pkg:npm/web-app@1.0.0': ['pkg:npm/lib-a@1.0.0'],
    });
  });

  it('names every class at once, each package under its own', () => {
    install(
      { logger: '6.0.0', client: '1.0.0' },
      {
        'logger@6.0.0': { dependencies: { pretty: '4.0.0' } },
        'pretty@4.0.0': {},
        'client@1.0.0': { optionalDependencies: { debug: '4.0.0' } },
        'debug@4.0.0': {},
        'ws@8.0.0': {},
        'stray@1.0.0': {},
      },
    );
    deployPackage('logger', '6.0.0');
    deployPackage('client', '1.0.0', { peerDependenciesMeta: { debug: { optional: true } } });
    link(`${HOIST}/ws`, deployPackage('ws', '8.0.0'));
    deployPackage('stray', '1.0.0');
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(outcome.notes.map((note) => note.split(':')[0])).toEqual(['optional', 'deploy']);
    const deployNote = outcome.notes[1]!;
    expect(deployNote.split('\n')[0]).toBe(
      `${DEPLOY_NOTE}1 closure package(s) are not deployed and were left out, and 2 deployed package(s) are outside the closure`,
    );
    expect(lines(deployNote).map((line) => line.split(':')[0])).toEqual([
      '      extension edge, 1 not deployed',
      '        logger@6.0.0 -> "pretty"',
      '      hoist replica, 1 deployed outside the lockfile closure',
      `        from ${HOIST}`,
      '      no known class, 1',
    ]);
    expect(lines(deployNote).at(-1)).toBe(
      '      no known class, 1: stray@1.0.0. The deploy output may predate the install: run `rush install` and `rush deploy` again.',
    );
    expect(reachOf(outcome)).toEqual({
      'pkg:npm/stray@1.0.0': 'outside-closure',
      'pkg:npm/ws@8.0.0': 'hoist-replica',
    });
  });

  it.each(['dependencies', 'peerDependencies', 'optionalDependencies'])(
    'gives no class to a package whose deployed parent declares it in %s',
    (field) => {
      install(
        { logger: '6.0.0' },
        { 'logger@6.0.0': { dependencies: { pretty: '4.0.0' } }, 'pretty@4.0.0': {} },
      );
      deployPackage('logger', '6.0.0', { [field]: { pretty: '^4.0.0' } });
      const outcome = generateSbom(repo(), scenario, targetFolder, meta);
      expect(lines(outcome.notes[0]!)).toEqual([
        '      no known class, 1: pretty@4.0.0. The deploy output may predate the install: run `rush install` and `rush deploy` again.',
      ]);
    },
  );

  it('refuses a stale deploy, a version the lockfile no longer names, without classifying it', () => {
    writeLockfile({ webDependencies: { ms: '2.1.4' }, registry: { 'ms@2.1.4': {} } });
    const message = failureOf(() => generateSbom(repo(), scenario, targetFolder, meta));
    expect(message).toMatch(unlisted('ms@2.1.3'));
    expect(lines(message)).toEqual([]);
  });

  it('control: a deploy that ships the whole closure has no notes, hoist links and extension edges included', () => {
    install(
      { logger: '6.0.0' },
      { 'logger@6.0.0': { dependencies: { pretty: '4.0.0' } }, 'pretty@4.0.0': {} },
    );
    deployPackage('logger', '6.0.0');
    deployPackage('pretty', '4.0.0');
    link(`${HOIST}/ms`, storeRoot('ms', '2.1.3'));
    link(`${HOIST}/pretty`, storeRoot('pretty', '4.0.0'));
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(outcome.notes).toEqual([]);
    expect(componentRefs(outcome)).toEqual([
      'pkg:npm/lib-a@1.0.0',
      'pkg:npm/logger@6.0.0',
      'pkg:npm/ms@2.1.3',
      'pkg:npm/pretty@4.0.0',
    ]);
    expect(reachOf(outcome)).toEqual({});
  });

  it('refuses a link without string paths, naming extractor-metadata.json', () => {
    install({}, { 'stray@1.0.0': {} });
    const stray = deployPackage('stray', '1.0.0');
    meta.links = [{ kind: 'folderLink', linkPath: 42 as unknown as string, targetPath: stray }];
    expect(() => generateSbom(repo(), scenario, targetFolder, meta)).toThrow(
      /extractor-metadata\.json links\[0\] has no string linkPath and targetPath/,
    );
  });
});

/** web-app depends on logger, which depends on pretty; both are deployed. */
function loggerAndPretty(): { logger: string; pretty: string } {
  install(
    { logger: '6.0.0' },
    { 'logger@6.0.0': { dependencies: { pretty: '4.0.0' } }, 'pretty@4.0.0': {} },
  );
  return { logger: deployPackage('logger', '6.0.0'), pretty: deployPackage('pretty', '4.0.0') };
}

describe('generateSbom: dependency edges are the links the deploy has on disk', () => {
  it('gives an edge for each link on disk, from the package or project whose node_modules holds it', () => {
    const { logger, pretty } = loggerAndPretty();
    link('projects/web-app/node_modules/logger', logger, true);
    link('projects/web-app/node_modules/ms', storeRoot('ms', '2.1.3'), true);
    link(`${PNPM}/logger@6.0.0/node_modules/pretty`, pretty, true);
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(outcome.notes).toEqual([]);
    expect(edgesOf(outcome)).toEqual({
      'pkg:npm/logger@6.0.0': ['pkg:npm/pretty@4.0.0'],
      'pkg:npm/web-app@1.0.0': ['pkg:npm/lib-a@1.0.0', 'pkg:npm/logger@6.0.0', 'pkg:npm/ms@2.1.3'],
    });
  });

  it('gives no edge for a lockfile dependency the deploy has no link for', () => {
    loggerAndPretty();
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(outcome.notes).toEqual([]);
    expect(edgesOf(outcome)).toEqual({ 'pkg:npm/web-app@1.0.0': ['pkg:npm/lib-a@1.0.0'] });
  });

  it('gives no edge for a listed link that is not on disk, and notes it', () => {
    const { pretty } = loggerAndPretty();
    link(`${PNPM}/logger@6.0.0/node_modules/pretty`, pretty);
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(edgesOf(outcome)['pkg:npm/logger@6.0.0']).toBeUndefined();
    expect(outcome.notes).toEqual([
      'links: 1 link(s) extractor-metadata.json lists are not on disk as listed, so they give ' +
        `no dependency edge: ${PNPM}/logger@6.0.0/node_modules/pretty`,
    ]);
  });

  it('gives no edge for a link on disk that resolves somewhere other than its listed target', () => {
    const { pretty } = loggerAndPretty();
    link(`${PNPM}/logger@6.0.0/node_modules/pretty`, storeRoot('ms', '2.1.3'), true);
    meta.links!.at(-1)!.targetPath = pretty;
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(edgesOf(outcome)['pkg:npm/logger@6.0.0']).toBeUndefined();
    expect(outcome.notes).toEqual([expect.stringMatching(/^links: 1 link\(s\)/)]);
  });

  it("gives no edge for a link in pnpm's hidden hoisting folder", () => {
    const { pretty } = loggerAndPretty();
    link(`${HOIST}/pretty`, pretty, true);
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(edgesOf(outcome)).toEqual({ 'pkg:npm/web-app@1.0.0': ['pkg:npm/lib-a@1.0.0'] });
    expect(outcome.notes).toEqual([]);
  });

  it('gives no edge for a link to a folder that is not a deployed package root', () => {
    loggerAndPretty();
    link(`${PNPM}/logger@6.0.0/node_modules/gone`, `${PNPM}/gone@1.0.0/node_modules/gone`);
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(edgesOf(outcome)['pkg:npm/logger@6.0.0']).toBeUndefined();
    expect(outcome.notes).toEqual([]);
  });

  it('gives an edge from each peer variant folder of one package', () => {
    install(
      { logger: '6.0.0' },
      { 'logger@6.0.0': { dependencies: { pretty: '4.0.0' } }, 'pretty@4.0.0': {} },
    );
    const pretty = deployPackage('pretty', '4.0.0');
    deployFile(
      `${PNPM}/logger@6.0.0_peer@1.0.0/node_modules/logger/package.json`,
      JSON.stringify({ name: 'logger', version: '6.0.0' }),
    );
    link(`${PNPM}/logger@6.0.0_peer@1.0.0/node_modules/pretty`, pretty, true);
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(edgesOf(outcome)['pkg:npm/logger@6.0.0']).toEqual(['pkg:npm/pretty@4.0.0']);
  });

  it('gives the edges of every peer variant folder of one package', () => {
    install(
      { logger: '6.0.0' },
      {
        'logger@6.0.0': { dependencies: { pretty: '4.0.0', colors: '1.0.0' } },
        'pretty@4.0.0': {},
        'colors@1.0.0': {},
      },
    );
    deployPackage('logger', '6.0.0');
    const pretty = deployPackage('pretty', '4.0.0');
    const colors = deployPackage('colors', '1.0.0');
    deployFile(
      `${PNPM}/logger@6.0.0_peer@1.0.0/node_modules/logger/package.json`,
      JSON.stringify({ name: 'logger', version: '6.0.0' }),
    );
    link(`${PNPM}/logger@6.0.0/node_modules/pretty`, pretty, true);
    link(`${PNPM}/logger@6.0.0_peer@1.0.0/node_modules/colors`, colors, true);
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(edgesOf(outcome)['pkg:npm/logger@6.0.0']).toEqual([
      'pkg:npm/colors@1.0.0',
      'pkg:npm/pretty@4.0.0',
    ]);
  });

  it('gives no edge from a package to itself, as a link between two of its peer variants', () => {
    install({ logger: '6.0.0' }, { 'logger@6.0.0': {} });
    deployPackage('logger', '6.0.0');
    const variant = `${PNPM}/logger@6.0.0_peer@1.0.0/node_modules/logger`;
    deployFile(`${variant}/package.json`, JSON.stringify({ name: 'logger', version: '6.0.0' }));
    link(`${PNPM}/logger@6.0.0/node_modules/logger-variant`, variant, true);
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(edgesOf(outcome)['pkg:npm/logger@6.0.0']).toBeUndefined();
  });

  it("gives no edge from a real folder in pnpm's hidden hoisting folder", () => {
    const { pretty } = loggerAndPretty();
    install(
      { logger: '6.0.0' },
      {
        'logger@6.0.0': { dependencies: { pretty: '4.0.0' } },
        'pretty@4.0.0': {},
        'real@1.0.0': {},
      },
    );
    deployFile(`${HOIST}/real/package.json`, JSON.stringify({ name: 'real', version: '1.0.0' }));
    link(`${HOIST}/pretty`, pretty, true);
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(componentRefs(outcome)).toContain('pkg:npm/real@1.0.0');
    expect(edgesOf(outcome)).toEqual({ 'pkg:npm/web-app@1.0.0': ['pkg:npm/lib-a@1.0.0'] });
  });

  it('gives an edge from a package to each dependency bundled in its folder', () => {
    install(
      { carrier: '1.0.0' },
      {
        'carrier@1.0.0': {},
        'bundled@1.0.0': {},
        '@bundle/scoped@1.0.0': {},
        'deeper@1.0.0': {},
      },
    );
    const carrier = deployPackage('carrier', '1.0.0');
    deployFile(
      `${carrier}/node_modules/bundled/package.json`,
      JSON.stringify({ name: 'bundled', version: '1.0.0' }),
    );
    deployFile(
      `${carrier}/node_modules/@bundle/scoped/package.json`,
      JSON.stringify({ name: '@bundle/scoped', version: '1.0.0' }),
    );
    deployFile(
      `${carrier}/node_modules/bundled/node_modules/deeper/package.json`,
      JSON.stringify({ name: 'deeper', version: '1.0.0' }),
    );
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(edgesOf(outcome)).toMatchObject({
      'pkg:npm/bundled@1.0.0': ['pkg:npm/deeper@1.0.0'],
      'pkg:npm/carrier@1.0.0': ['pkg:npm/%40bundle/scoped@1.0.0', 'pkg:npm/bundled@1.0.0'],
    });
  });

  it("gives an edge from a project to a package folder in the project's own node_modules", () => {
    install({}, { 'project-local@1.0.0': {} });
    deployFile(
      'projects/web-app/node_modules/project-local/package.json',
      JSON.stringify({ name: 'project-local', version: '1.0.0' }),
    );
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(edgesOf(outcome)['pkg:npm/web-app@1.0.0']).toEqual([
      'pkg:npm/lib-a@1.0.0',
      'pkg:npm/project-local@1.0.0',
    ]);
    expect(reachOf(outcome)).toEqual({ 'pkg:npm/project-local@1.0.0': 'outside-closure' });
  });
});

describe('generateSbom: licences come from the deployed package.json, as declared', () => {
  it.each([
    [
      'an SPDX id, in its canonical case',
      'mit',
      [{ license: { id: 'MIT', acknowledgement: 'declared' } }],
    ],
    [
      'an SPDX expression',
      '(MIT OR Apache-2.0)',
      [{ expression: '(MIT OR Apache-2.0)', acknowledgement: 'declared' }],
    ],
    [
      'a name',
      'SEE LICENSE IN LICENSE.md',
      [{ license: { name: 'SEE LICENSE IN LICENSE.md', acknowledgement: 'declared' } }],
    ],
    ['the legacy object, as none', { type: 'MIT' }, undefined],
    ['an empty string, as none', '', undefined],
  ])('reads %s', (_label, license, expected) => {
    install({}, {});
    fs.writeFileSync(
      path.join(targetFolder, storeRoot('ms', '2.1.3'), 'package.json'),
      JSON.stringify({ name: 'ms', version: '2.1.3', license }),
    );
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(outcome.bom.components?.find((c) => c.name === 'ms')?.licenses).toEqual(expected);
  });
});

describe('generateSbom: workspace links from registry packages, and scenario exclusions', () => {
  const PEER = '@example/peer-plugin';
  const PEER_PATH = `${PEER}@3.0.0(lib-a@..+..+projects+lib-a)`;

  /** web-app depends on PEER, whose peer dependency pnpm resolved to lib-a. */
  function writePeerLockfile(): void {
    const text = dump({
      lockfileVersion: '9.0',
      importers: {
        '.': {},
        '../../projects/web-app': {
          dependencies: section({
            'lib-a': 'link:../lib-a',
            ms: '2.1.3',
            [PEER]: PEER_PATH.slice(`${PEER}@`.length),
          }),
        },
        '../../projects/lib-a': {},
      },
      packages: {
        'ms@2.1.3': { resolution: { integrity: INTEGRITY } },
        [`${PEER}@3.0.0`]: {
          resolution: { integrity: INTEGRITY },
          peerDependencies: { 'lib-a': '^1.0.0' },
        },
      },
      snapshots: {
        'ms@2.1.3': {},
        [PEER_PATH]: { dependencies: { 'lib-a': 'link:../../projects/lib-a' } },
      },
    });
    fs.writeFileSync(path.join(tmp, 'common', 'temp', 'pnpm-lock.yaml'), text);
  }

  it('attests a registry package whose dependency is a link to a shipped project', () => {
    writePeerLockfile();
    writeProject('projects/web-app', {
      name: 'web-app',
      version: '1.0.0',
      dependencies: { 'lib-a': 'workspace:*', ms: '2.1.3', [PEER]: '^3.0.0' },
    });
    const peerRoot = materializeDeployedPackage(PEER, '3.0.0');
    link('projects/web-app/node_modules/ms', storeRoot('ms', '2.1.3'), true);
    link(`projects/web-app/node_modules/${PEER}`, peerRoot, true);
    link('projects/web-app/node_modules/lib-a', 'projects/lib-a', true);
    link(`${path.posix.dirname(path.posix.dirname(peerRoot))}/lib-a`, 'projects/lib-a', true);

    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(outcome.notes).toEqual([]);
    expect(componentRefs(outcome)).toEqual([
      'pkg:npm/%40example/peer-plugin@3.0.0',
      'pkg:npm/lib-a@1.0.0',
      'pkg:npm/ms@2.1.3',
    ]);
    expect(edgesOf(outcome)).toEqual({
      'pkg:npm/%40example/peer-plugin@3.0.0': ['pkg:npm/lib-a@1.0.0'],
      'pkg:npm/web-app@1.0.0': [
        'pkg:npm/%40example/peer-plugin@3.0.0',
        'pkg:npm/lib-a@1.0.0',
        'pkg:npm/ms@2.1.3',
      ],
    });
  });

  /** Ship web-app alone, as a scenario that excludes its dependencies does. */
  function shipMainProjectOnly(keepMs: boolean): void {
    if (!keepMs) fs.rmSync(path.join(targetFolder, 'common'), { recursive: true, force: true });
    meta.projects = [{ projectName: 'web-app', path: 'projects/web-app' }];
    meta.files = (meta.files ?? []).filter(
      (file) => file.startsWith('projects/web-app/') || (keepMs && file.includes('/ms@')),
    );
  }
  const excluding = (include: string[] = []): DeployScenario => ({
    ...scenario,
    configPath: 'common/config/rush/deploy-web.json',
    dependencyFilters: new Map([['web-app', { exclude: ['*'], include }]]),
  });

  it('attests a deploy whose scenario excludes every dependency, naming what it left out', () => {
    shipMainProjectOnly(false);
    expect(failureOf(() => generateSbom(repo(), scenario, targetFolder, meta))).toMatch(
      /links dependencies "lib-a" to "\.\.\/\.\.\/projects\/lib-a", which is not a project extractor-metadata\.json lists as shipped/,
    );

    const outcome = generateSbom(repo(), excluding(), targetFolder, meta);
    expect(componentRefs(outcome)).toEqual([]);
    expect(outcome.notes).toEqual([
      'scenario: common/config/rush/deploy-web.json excludes 2 declared dependencies with ' +
        'dependenciesToExclude, so rush deploy did not follow them and the SBOM leaves them ' +
        'out: lib-a (of web-app), ms (of web-app)',
    ]);
  });

  it('follows a dependency additionalDependenciesToInclude puts back', () => {
    shipMainProjectOnly(true);
    link('projects/web-app/node_modules/ms', storeRoot('ms', '2.1.3'), true);
    const outcome = generateSbom(repo(), excluding(['ms']), targetFolder, meta);
    expect(componentRefs(outcome)).toEqual(['pkg:npm/ms@2.1.3']);
    expect(edgesOf(outcome)).toEqual({ 'pkg:npm/web-app@1.0.0': ['pkg:npm/ms@2.1.3'] });
    expect(outcome.notes).toEqual([
      'scenario: common/config/rush/deploy-web.json excludes 1 declared dependency with ' +
        'dependenciesToExclude, so rush deploy did not follow it and the SBOM leaves it out: ' +
        'lib-a (of web-app)',
    ]);
  });
});

const supplierOfRef = (outcome: ReturnType<typeof generateSbom>) =>
  Object.fromEntries(
    [outcome.bom.metadata!.component!, ...(outcome.bom.components ?? [])].map((c) => [
      c['bom-ref']!,
      {
        supplier: c.supplier,
        source: c.properties?.find((p) => p.name === 'sbom-rush:supplier-source')?.value,
      },
    ]),
  );

describe('generateSbom: every component names its supplier, or says it is unknown', () => {
  beforeEach(() => {
    link('projects/web-app/node_modules/ms', storeRoot('ms', '2.1.3'), true);
    fs.writeFileSync(
      path.join(targetFolder, storeRoot('ms', '2.1.3'), 'package.json'),
      JSON.stringify({ name: 'ms', version: '2.1.3', author: 'Example Author <a@example.com>' }),
    );
    writeProject('projects/lib-a', {
      name: 'lib-a',
      version: '1.0.0',
      repository: { type: 'git', url: 'git+https://github.com/example-org/lib-a.git' },
    });
  });

  it('reads them from the deployed manifests, and marks what none names as unknown', () => {
    const outcome = generateSbom(repo(), scenario, targetFolder, meta);
    expect(supplierOfRef(outcome)).toEqual({
      'pkg:npm/web-app@1.0.0': { supplier: undefined, source: 'unknown' },
      'pkg:npm/lib-a@1.0.0': {
        supplier: { name: 'example-org', url: ['https://github.com/example-org'] },
        source: 'repository',
      },
      'pkg:npm/ms@2.1.3': { supplier: { name: 'Example Author' }, source: 'author' },
    });
    expect(outcome.bom.metadata?.supplier).toBeUndefined();
  });

  it("takes the repo's settings first, and gives the root's supplier as metadata.supplier", () => {
    const outcome = generateSbom(repo(), scenario, targetFolder, meta, {
      suppliers: { workspaceSupplier: 'Example Corp', suppliers: { ms: 'Example Maintainers' } },
    });
    expect(supplierOfRef(outcome)).toEqual({
      'pkg:npm/web-app@1.0.0': { supplier: { name: 'Example Corp' }, source: 'config' },
      'pkg:npm/lib-a@1.0.0': { supplier: { name: 'Example Corp' }, source: 'config' },
      'pkg:npm/ms@2.1.3': { supplier: { name: 'Example Maintainers' }, source: 'config' },
    });
    expect(outcome.bom.metadata?.supplier).toEqual({ name: 'Example Corp' });
    expect(validateCycloneDx(outcome.bom)).toEqual({ valid: true, errors: [] });
    expect(
      ntiaMinimumElements(outcome.bom).fields.find((f) => f.field === 'Supplier name'),
    ).toEqual({
      field: 'Supplier name',
      present: true,
      detail: '3/3 components name a supplier',
    });
  });
});
