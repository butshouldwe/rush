import fs from 'node:fs';
import { dump } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import {
  dependencyPathOf,
  packageKeyOf,
  parseLockfile,
  patchHashOf,
  type WorkspaceLockfile,
} from './lockfile.js';
import {
  buildLockfileBom,
  dependencyPathsByKey,
  integrityHashes,
  isExcludedByScenario,
  missingShippedProjects,
  type ShippedImporter,
} from './lockfileBom.js';
import { validateCycloneDx } from './validate.js';
import type { CdxBom, CdxComponent } from './types.js';

const fixture = (relative: string): string =>
  fs.readFileSync(new URL(`./__fixtures__/${relative}`, import.meta.url), 'utf8');

/** Lockfiles pnpm 10.30.3, 11.11.0 and 12.6.0 wrote for the same workspace
 * (`__fixtures__/lockfiles/README.md`). */
const LOCKFILES = [
  'pnpm-10.30.3',
  'pnpm-11.11.0',
  'pnpm-12.6.0',
  'pnpm-12.6.0-two-documents',
] as const;

const readLockfile = (dir: string): WorkspaceLockfile =>
  parseLockfile(fixture(`lockfiles/${dir}/pnpm-lock.yaml`), `${dir}/pnpm-lock.yaml`);

/** pnpm 11.11.0 `sbom --lockfile-only --prod --filter '@example/web-app...' --split`
 * on the pnpm 11.11.0 lockfile: one document per selected workspace package. */
const pnpmSplits = (file: string): CdxBom[] =>
  fixture(file)
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as CdxBom);

interface Manifest {
  name: string;
  version: string;
  license?: string;
  description?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/** Shipped projects as generate.ts derives them, from fixture manifests. */
function shipped(
  dir: string,
  folders: string[],
  includeDevDependencies = false,
): ShippedImporter[] {
  const manifests = folders.map(
    (folder) => JSON.parse(fixture(`${dir}/projects/${folder}/package.json`)) as Manifest,
  );
  const names = new Set(manifests.map((m) => m.name));
  return manifests.map((m, index) => {
    const project: ShippedImporter = {
      name: m.name,
      version: m.version,
      importerId: `../../projects/${folders[index]}`,
      workspaceDependencies: Object.keys({
        ...m.dependencies,
        ...m.optionalDependencies,
        ...(includeDevDependencies ? m.devDependencies : {}),
      }).filter((name) => names.has(name)),
    };
    if (m.license) project.license = m.license;
    if (m.description) project.description = m.description;
    return project;
  });
}

/** A BOM without the fields that differ on every run. */
const withoutRunFields = (bom: CdxBom) => ({
  ...bom,
  serialNumber: '',
  metadata: { ...bom.metadata, timestamp: '' },
});

const SHIPPED = ['web-app', 'lib-s', 'lib-a'];

/** Every registry package of the collateral workspace's production closure. */
const DEPLOYED_REGISTRY = [
  '@types/ms@2.1.0',
  'js-tokens@4.0.0',
  'kleur@4.1.5',
  'loose-envify@1.4.0',
  'mri@1.2.0',
  'ms@2.1.2',
  'ms@2.1.3',
  'react@18.3.1',
  'use-sync-external-store@1.2.0',
];

const workspaceKeys = (projects: ShippedImporter[]): string[] =>
  projects.map((p) => `${p.name}@${p.version}`);

function collateralBom(
  dir: string,
  options: { deployed?: string[]; folders?: string[]; includeDevDependencies?: boolean } = {},
) {
  const projects = shipped('lockfiles', options.folders ?? SHIPPED, options.includeDevDependencies);
  return buildLockfileBom({
    lockfile: readLockfile(dir),
    mainProject: '@example/web-app',
    projects,
    includeDevDependencies: options.includeDevDependencies ?? false,
    deployed: new Set([...workspaceKeys(projects), ...(options.deployed ?? DEPLOYED_REGISTRY)]),
  });
}

const edgesOf = (bom: CdxBom): Map<string, string[]> =>
  new Map((bom.dependencies ?? []).map((d) => [d.ref, d.dependsOn ?? []]));

/** The registry refs reachable from `root` without passing through a
 * workspace project: what pnpm's split for that project lists. */
function registryClosure(bom: CdxBom, root: string): string[] {
  const edges = edgesOf(bom);
  const workspace = new Set(
    (bom.components ?? [])
      .filter((c) => c.properties?.some((p) => p.name === 'sbom-rush:workspace-project'))
      .map((c) => c['bom-ref']),
  );
  const seen = new Set<string>();
  const stack = [...(edges.get(root) ?? [])];
  while (stack.length > 0) {
    const ref = stack.pop()!;
    if (seen.has(ref) || workspace.has(ref)) continue;
    seen.add(ref);
    stack.push(...(edges.get(ref) ?? []));
  }
  return [...seen].toSorted();
}

describe('parseLockfile', () => {
  it.each(LOCKFILES)('reads the project document of the %s lockfile', (dir) => {
    const lockfile = readLockfile(dir);
    expect(Object.keys(lockfile.importers).toSorted()).toEqual([
      '.',
      '../../projects/build-tool',
      '../../projects/lib-a',
      '../../projects/lib-s',
      '../../projects/web-app',
    ]);
    expect(Object.keys(lockfile.snapshots)).toContain(
      'mri@1.2.0(patch_hash=f65c54edf85146e816977287737bc93f1cc51a0548d859faa5ba8f8cec405d38)',
    );
  });

  it("takes pnpm 12's second document, not its boot document", () => {
    const text = fixture('lockfiles/pnpm-12.6.0-two-documents/pnpm-lock.yaml');
    expect(text.startsWith('---\n')).toBe(true);
    const lockfile = parseLockfile(text, 'pnpm-lock.yaml');
    expect(lockfile.importers['.']).toEqual({});
    expect(Object.keys(lockfile.packages).some((key) => key.startsWith('@pnpm/exe'))).toBe(false);
    expect({ ...lockfile, file: '' }).toEqual({ ...readLockfile('pnpm-12.6.0'), file: '' });
  });

  it.each([
    [
      "lockfileVersion: '6.0'\nimporters: {}\n",
      /declares lockfileVersion "6\.0", but sbom-rush reads lockfile v9 only \(lockfileVersion '9\.0'/,
    ],
    ['lockfileVersion: 9.0\nimporters: {}\n', /declares lockfileVersion 9, but/],
    ["lockfileVersion: '9'\nimporters: {}\n", /declares lockfileVersion "9", but/],
    ['importers: {}\n', /declares no lockfileVersion, but/],
    [
      "---\nlockfileVersion: '9.0'\nimporters: {}\n---\nlockfileVersion: '6.0'\nimporters: {}\n",
      /declares lockfileVersion "6\.0" in YAML document 2, but/,
    ],
  ])('refuses anything but lockfile v9 (%#)', (text, message) => {
    expect(() => parseLockfile(text, 'pnpm-lock.yaml')).toThrow(message);
  });

  it('names the remedy when it refuses a lockfile version', () => {
    expect(() => parseLockfile("lockfileVersion: '6.0'\n", 'x.yaml')).toThrow(
      /upgrade the repo's pnpm \(rush\.json "pnpmVersion"\) and run `rush update`/,
    );
  });

  it('refuses more than two documents', () => {
    const doc = "lockfileVersion: '9.0'\nimporters: {}\n";
    expect(() => parseLockfile(`---\n${doc}---\n${doc}---\n${doc}`, 'x.yaml')).toThrow(
      /holds 3 YAML documents/,
    );
  });

  it('refuses YAML aliases and duplicated keys, which pnpm never writes', () => {
    expect(() =>
      parseLockfile("lockfileVersion: '9.0'\nimporters:\n  a: &x {}\n  b: *x\n", 'x.yaml'),
    ).toThrow(/cannot parse x\.yaml as YAML.*maxAliases/s);
    expect(() =>
      parseLockfile("lockfileVersion: '9.0'\nimporters: {}\nimporters: {}\n", 'x.yaml'),
    ).toThrow(/cannot parse x\.yaml as YAML.*duplicated mapping key/s);
  });

  it('refuses a v9 document without the lockfile shape', () => {
    expect(() => parseLockfile("lockfileVersion: '9.0'\n", 'x.yaml')).toThrow(
      /x\.yaml is not a pnpm v9 lockfile.*importers/s,
    );
  });
});

describe('lockfile dependency paths (the pnpm rules)', () => {
  it.each([
    ['1.2.0', 'mri', 'mri@1.2.0'],
    ['1.2.0(patch_hash=abc)', 'mri', 'mri@1.2.0(patch_hash=abc)'],
    [
      '1.2.0(react@18.3.1)',
      'use-sync-external-store',
      'use-sync-external-store@1.2.0(react@18.3.1)',
    ],
    ['ms@2.1.2', 'ms-legacy', 'ms@2.1.2'],
    ['@types/ms@2.1.0', 'ms-types', '@types/ms@2.1.0'],
    ['link:../lib-a', 'lib-a', undefined],
  ])('reference %j of %j is %j', (reference, name, expected) => {
    expect(dependencyPathOf(reference, name)).toBe(expected);
  });

  it.each([
    ['mri@1.2.0', 'mri@1.2.0'],
    ['mri@1.2.0(patch_hash=abc)', 'mri@1.2.0'],
    ['a@1.0.0(patch_hash=abc)(react@18.3.1)', 'a@1.0.0'],
    ['a@1.0.0(b@1.0.0(c@2.0.0))', 'a@1.0.0'],
    ['@s/a@1.0.0(react@18.3.1)', '@s/a@1.0.0'],
  ])('the packages key of %j is %j', (dependencyPath, key) => {
    expect(packageKeyOf(dependencyPath)).toBe(key);
  });

  it.each([
    ['mri@1.2.0', undefined],
    ['mri@1.2.0(patch_hash=abc)', 'abc'],
    ['a@1.0.0(patch_hash=abc)(react@18.3.1)', 'abc'],
    ['a@1.0.0(react@18.3.1)', undefined],
    ['@s/a@1.0.0(patch_hash=abc)', 'abc'],
  ])('the patch hash of %j is %j', (dependencyPath, hash) => {
    expect(patchHashOf(dependencyPath)).toBe(hash);
  });

  it('turns integrity into hex hashes, as pnpm does', () => {
    expect(
      integrityHashes(
        'sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==',
      ),
    ).toEqual([
      {
        alg: 'SHA-512',
        content:
          'e85973b9b4cb646dc9d9afcd542025784863ceae68c601f268253dc985ef70bb2fa1568726afece715c8ebf5d73fab73ed1f7100eb479d23bfb57b45dd645394',
      },
    ]);
    expect(integrityHashes('sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=')).toEqual([
      { alg: 'SHA-1', content: 'da39a3ee5e6b4b0d3255bfef95601890afd80709' },
    ]);
    expect(integrityHashes('md5-abc')).toBeUndefined();
    expect(integrityHashes('sha512-tooshort')).toBeUndefined();
  });
});

describe('buildLockfileBom on lockfiles pnpm 10, 11 and 12 wrote', () => {
  const reference = pnpmSplits('lockfiles/pnpm-11.11.0-sbom-split.ndjson');
  const referenceOf = (name: string): CdxBom =>
    reference.find((bom) =>
      `${bom.metadata?.component?.group ?? ''}/${bom.metadata?.component?.name}`.endsWith(
        `/${name}`,
      ),
    )!;

  it.each(LOCKFILES)(
    '%s: each shipped project reaches the packages pnpm sbom lists for it',
    (dir) => {
      const { bom } = collateralBom(dir);
      for (const [name, ref] of [
        ['web-app', 'pkg:npm/%40example/web-app@1.0.0'],
        ['lib-s', 'pkg:npm/%40example/lib-s@1.2.0'],
        ['lib-a', 'pkg:npm/lib-a@1.0.0'],
      ] as const) {
        const pnpm = (referenceOf(name).components ?? []).map((c) => c['bom-ref']).toSorted();
        expect(registryClosure(bom, ref), name).toEqual(pnpm);
      }
    },
  );

  it.each(LOCKFILES)('%s: hashes match the ones pnpm sbom reports', (dir) => {
    const { bom } = collateralBom(dir);
    const pnpmHashes = new Map(
      reference
        .flatMap((split) => split.components ?? [])
        .map((c) => [
          c['bom-ref'],
          (c.externalReferences as Array<{ hashes: unknown }>)[0]!.hashes,
        ]),
    );
    // A patched package's tarball hashes sit on its ancestor (the published tarball).
    const published = (c: CdxComponent): CdxComponent | undefined =>
      c.hashes === undefined ? (c.pedigree as { ancestors?: CdxComponent[] })?.ancestors?.[0] : c;
    const registry = (bom.components ?? []).filter((c) => published(c)?.hashes !== undefined);
    expect(registry.map((c) => c['bom-ref']).toSorted()).toEqual(
      DEPLOYED_REGISTRY.map((key) => {
        const at = key.indexOf('@', 1);
        return `pkg:npm/${key.slice(0, at).replace(/^@/, '%40')}@${key.slice(at + 1)}`;
      }).toSorted(),
    );
    for (const component of registry) {
      expect(published(component)!.hashes, component['bom-ref']).toEqual(
        pnpmHashes.get(component['bom-ref']),
      );
      // The lockfile records no tarball URL for default-registry packages.
      expect(published(component)!.externalReferences).toBeUndefined();
    }
  });

  it.each(LOCKFILES)('%s: produces the same SBOM from every lockfile shape', (dir) => {
    expect(withoutRunFields(collateralBom(dir).bom)).toEqual(
      withoutRunFields(collateralBom('pnpm-11.11.0').bom),
    );
  });

  it('resolves an npm alias to the real package, a patched package to its version, and peer variants to one component', () => {
    const { bom } = collateralBom('pnpm-11.11.0');
    const refs = (bom.components ?? []).map((c) => c['bom-ref']);
    expect(refs).toContain('pkg:npm/ms@2.1.2');
    expect(refs).not.toContain('pkg:npm/ms-legacy@2.1.2');
    expect(refs.filter((r) => r?.startsWith('pkg:npm/mri@'))).toEqual(['pkg:npm/mri@1.2.0']);
    expect(refs.filter((r) => r?.startsWith('pkg:npm/use-sync-external-store@'))).toEqual([
      'pkg:npm/use-sync-external-store@1.2.0',
    ]);
    expect(edgesOf(bom).get('pkg:npm/%40example/web-app@1.0.0')).toEqual([
      'pkg:npm/%40example/lib-s@1.2.0',
      'pkg:npm/lib-a@1.0.0',
      'pkg:npm/ms@2.1.2',
      'pkg:npm/ms@2.1.3',
    ]);
  });

  it.each(LOCKFILES)(
    '%s: describes a patched package as its tarball with a patch applied',
    (dir) => {
      const { bom } = collateralBom(dir);
      const identity = {
        type: 'library',
        name: 'mri',
        version: '1.2.0',
        purl: 'pkg:npm/mri@1.2.0',
      };
      expect(bom.components?.find((c) => c.name === 'mri')).toEqual({
        ...identity,
        'bom-ref': 'pkg:npm/mri@1.2.0',
        pedigree: {
          ancestors: [
            {
              ...identity,
              hashes: [
                {
                  alg: 'SHA-512',
                  content:
                    'b73cec91bddb1bc2ef606145fe60d3a6ade3a48e90f707372c49816a086ef83742b2c77515a90dec17348553661321aad5bab74607e409bddc9902e934f3aba0',
                },
              ],
            },
          ],
          patches: [{ type: 'unofficial' }],
        },
        properties: [
          {
            name: 'sbom-rush:pnpm-patch-hash',
            value: 'f65c54edf85146e816977287737bc93f1cc51a0548d859faa5ba8f8cec405d38',
          },
        ],
      });
      expect(validateCycloneDx(bom)).toEqual({ valid: true, errors: [] });
    },
  );

  it("records every edge a snapshot lists, including ones pnpm sbom's walk drops", () => {
    const { bom } = collateralBom('pnpm-11.11.0');
    // The snapshot `use-sync-external-store@1.2.0(react@18.3.1)` depends on
    // react@18.3.1, which lib-s also depends on directly. pnpm 11.11.0's
    // output lists no edge from use-sync-external-store.
    expect(edgesOf(bom).get('pkg:npm/use-sync-external-store@1.2.0')).toEqual([
      'pkg:npm/react@18.3.1',
    ]);
    const pnpmEdges = new Map(
      (referenceOf('lib-s').dependencies ?? []).map((d) => [d.ref, d.dependsOn ?? []]),
    );
    expect(pnpmEdges.get('pkg:npm/use-sync-external-store@1.2.0')).toEqual([]);
  });

  it('marks workspace projects and takes their licences, as declared, and descriptions from their manifests', () => {
    const { bom } = collateralBom('pnpm-11.11.0');
    expect(bom.metadata?.component).toEqual({
      type: 'library',
      name: 'web-app',
      version: '1.0.0',
      purl: 'pkg:npm/%40example/web-app@1.0.0',
      'bom-ref': 'pkg:npm/%40example/web-app@1.0.0',
      group: '@example',
      licenses: [{ license: { id: 'MIT', acknowledgement: 'declared' } }],
      description: 'Collateral deployable application',
    });
    const byRef = new Map((bom.components ?? []).map((c) => [c['bom-ref'], c]));
    expect(byRef.get('pkg:npm/%40example/lib-s@1.2.0')).toMatchObject({
      group: '@example',
      name: 'lib-s',
      licenses: [{ license: { id: 'Apache-2.0', acknowledgement: 'declared' } }],
      properties: [{ name: 'sbom-rush:workspace-project', value: 'true' }],
    });
    expect(byRef.get('pkg:npm/lib-a@1.0.0')?.licenses).toEqual([
      { expression: 'MIT OR Apache-2.0', acknowledgement: 'declared' },
    ]);
    expect(byRef.get('pkg:npm/%40types/ms@2.1.0')).toMatchObject({ group: '@types', name: 'ms' });
  });

  it('leaves out an optional package the deployment does not hold, and says so', () => {
    const { bom, skippedOptional } = collateralBom('pnpm-11.11.0', {
      deployed: DEPLOYED_REGISTRY.filter((key) => key !== 'kleur@4.1.5'),
    });
    expect(skippedOptional).toEqual(['kleur@4.1.5']);
    const refs = (bom.components ?? []).map((c) => c['bom-ref']);
    expect(refs).not.toContain('pkg:npm/kleur@4.1.5');
    expect(edgesOf(bom).get('pkg:npm/lib-a@1.0.0')).toEqual(['pkg:npm/mri@1.2.0']);
    for (const targets of edgesOf(bom).values())
      expect(targets).not.toContain('pkg:npm/kleur@4.1.5');
  });

  it('keeps a required package the deployment does not hold, so the inventory check rejects it', () => {
    const { bom, skippedOptional } = collateralBom('pnpm-11.11.0', {
      deployed: DEPLOYED_REGISTRY.filter((key) => key !== 'mri@1.2.0'),
    });
    expect(skippedOptional).toEqual([]);
    expect((bom.components ?? []).map((c) => c['bom-ref'])).toContain('pkg:npm/mri@1.2.0');
  });

  it('leaves dev dependencies out unless the scenario ships them', () => {
    const prod = collateralBom('pnpm-11.11.0').bom;
    expect((prod.components ?? []).map((c) => c.name)).not.toContain('picocolors');

    const dev = collateralBom('pnpm-11.11.0', {
      folders: [...SHIPPED, 'build-tool'],
      includeDevDependencies: true,
      deployed: [...DEPLOYED_REGISTRY, 'picocolors@1.1.1'],
    }).bom;
    expect(edgesOf(dev).get('pkg:npm/%40example/web-app@1.0.0')).toContain(
      'pkg:npm/%40example/build-tool@0.0.1',
    );
    expect(edgesOf(dev).get('pkg:npm/%40example/build-tool@0.0.1')).toEqual([
      'pkg:npm/picocolors@1.1.1',
    ]);
  });

  it('refuses a dev link to a project the deployment did not ship', () => {
    expect(() => collateralBom('pnpm-11.11.0', { includeDevDependencies: true })).toThrow(
      /importer "\.\.\/\.\.\/projects\/web-app" links devDependencies "@example\/build-tool" to "\.\.\/\.\.\/projects\/build-tool", which is not a project extractor-metadata\.json lists as shipped/,
    );
  });
});

describe('buildLockfileBom on the scoped fixture workspace', () => {
  it('reaches the packages pnpm sbom lists for each scoped and unscoped project', () => {
    const projects = shipped('scoped-workspace', SHIPPED);
    const { bom } = buildLockfileBom({
      lockfile: parseLockfile(
        fixture('scoped-workspace/common/temp/pnpm-lock.yaml'),
        'pnpm-lock.yaml',
      ),
      mainProject: '@example/web-app',
      projects,
      includeDevDependencies: false,
      deployed: new Set([
        ...workspaceKeys(projects),
        '@example/registry-dep@2.0.0',
        'fixture-carrier@1.0.0',
        'ms@2.1.3',
      ]),
    });
    const reference = pnpmSplits('pnpm-11.11.0-scoped-split.ndjson');
    for (const split of reference) {
      const root = split.metadata!.component!;
      if (root.name === 'build-tool') continue; // a dev-only project: never shipped
      expect(registryClosure(bom, root['bom-ref']!), root['bom-ref']).toEqual(
        (split.components ?? []).map((c) => c['bom-ref']).toSorted(),
      );
    }
    expect(edgesOf(bom).get('pkg:npm/%40example/lib-s@1.2.0')).toEqual([
      'pkg:npm/%40example/registry-dep@2.0.0',
      'pkg:npm/lib-a@1.0.0',
    ]);
  });
});

/** A one-project lockfile around `app`, for the refusal cases. */
function synthetic(overrides: {
  dependencies?: Record<string, string>;
  packages?: Record<string, unknown>;
  snapshots?: Record<string, unknown>;
}): WorkspaceLockfile {
  const text = dump({
    lockfileVersion: '9.0',
    importers: {
      '../../projects/app': {
        dependencies: Object.fromEntries(
          Object.entries(overrides.dependencies ?? { dep: '1.0.0' }).map(([name, version]) => [
            name,
            { specifier: version, version },
          ]),
        ),
      },
    },
    packages: overrides.packages ?? {
      'dep@1.0.0': { resolution: { integrity: `sha512-${'A'.repeat(86)}==` } },
    },
    snapshots: overrides.snapshots ?? { 'dep@1.0.0': {} },
  });
  return parseLockfile(text, 'pnpm-lock.yaml');
}

function buildApp(lockfile: WorkspaceLockfile, deployed: string[] = ['app@1.0.0', 'dep@1.0.0']) {
  return buildLockfileBom({
    lockfile,
    mainProject: 'app',
    projects: [
      {
        name: 'app',
        version: '1.0.0',
        importerId: '../../projects/app',
        workspaceDependencies: [],
      },
    ],
    includeDevDependencies: false,
    deployed: new Set(deployed),
  });
}

const INTEGRITY = `sha512-${'A'.repeat(86)}==`;

/** A registry package whose peer dependency pnpm resolved to a workspace
 * project, as pnpm writes it: the snapshot's peer suffix and its `link:` are
 * relative to the lockfile's folder, the importer's own `link:` to the importer.
 * The app sits one folder deeper than the lockfile, so the two bases differ. */
const PLUGIN_PATH = '@example/peer-plugin@3.0.0(@example/peer-host@..+..+projects+peer-host)';
const APP: ShippedImporter = {
  name: 'app',
  version: '1.0.0',
  importerId: '../../projects/apps/app',
  workspaceDependencies: ['@example/peer-host'],
};
const HOST: ShippedImporter = {
  name: '@example/peer-host',
  version: '2.0.0',
  importerId: '../../projects/peer-host',
  workspaceDependencies: [],
};

function peerLink(
  snapshotLink = 'link:../../projects/peer-host',
  importerLinksHost = true,
): { lockfile: WorkspaceLockfile } {
  const text = dump({
    lockfileVersion: '9.0',
    importers: {
      '../../projects/apps/app': {
        dependencies: {
          ...(importerLinksHost
            ? {
                '@example/peer-host': { specifier: 'workspace:*', version: 'link:../../peer-host' },
              }
            : {}),
          '@example/peer-plugin': {
            specifier: '^3.0.0',
            version: PLUGIN_PATH.slice('@example/peer-plugin@'.length),
          },
        },
      },
      '../../projects/peer-host': {},
    },
    packages: {
      '@example/peer-plugin@3.0.0': {
        resolution: { integrity: INTEGRITY },
        peerDependencies: { '@example/peer-host': '^2.0.0' },
      },
    },
    snapshots: { [PLUGIN_PATH]: { dependencies: { '@example/peer-host': snapshotLink } } },
  });
  return { lockfile: parseLockfile(text, 'pnpm-lock.yaml') };
}

function buildPeerLink(
  lockfile: WorkspaceLockfile,
  projects: ShippedImporter[] = [APP, HOST],
  dependencyFilters?: Map<string, { exclude: string[]; include: string[] }>,
) {
  return buildLockfileBom({
    lockfile,
    mainProject: 'app',
    projects,
    includeDevDependencies: false,
    deployed: new Set(['app@1.0.0', '@example/peer-host@2.0.0', '@example/peer-plugin@3.0.0']),
    ...(dependencyFilters ? { dependencyFilters } : {}),
  });
}

describe('buildLockfileBom follows workspace links from registry packages', () => {
  it('reads a snapshot link to a shipped project as an edge to it, from the lockfile folder', () => {
    const { bom } = buildPeerLink(peerLink().lockfile);
    expect(bom.components?.map((c) => c['bom-ref'])).toEqual([
      'pkg:npm/%40example/peer-host@2.0.0',
      'pkg:npm/%40example/peer-plugin@3.0.0',
    ]);
    expect(bom.dependencies).toEqual([
      { ref: 'pkg:npm/%40example/peer-host@2.0.0', dependsOn: [] },
      {
        ref: 'pkg:npm/%40example/peer-plugin@3.0.0',
        dependsOn: ['pkg:npm/%40example/peer-host@2.0.0'],
      },
      {
        ref: 'pkg:npm/app@1.0.0',
        dependsOn: ['pkg:npm/%40example/peer-host@2.0.0', 'pkg:npm/%40example/peer-plugin@3.0.0'],
      },
    ]);
  });

  it('names a snapshot link to a folder that is no workspace project as a local folder', () => {
    expect(() => buildPeerLink(peerLink('link:../../vendor/peer-host').lockfile)).toThrow(
      `"${PLUGIN_PATH}" (dependency "@example/peer-plugin" of importer "../../projects/apps/app") ` +
        `depends on "@example/peer-host" through "link:../../vendor/peer-host", a local folder ` +
        'rather than a registry package or a workspace project',
    );
  });
});

describe("buildLockfileBom applies the scenario's dependenciesToExclude, as rush deploy does", () => {
  it.each([
    ['*', '@example/peer-plugin', true],
    ['@example/*', '@example/peer-plugin', true],
    ['@example/*', 'example-plugin', false],
    ['peer-plugin', '@example/peer-plugin', false],
    ['@example/peer.plugin', '@example/peer-plugin', false],
    ['@example/peer-*-host', '@example/peer--host', true],
  ])('pattern %j %s %j', (pattern, name, expected) => {
    expect(isExcludedByScenario({ exclude: [pattern], include: [] }, name)).toBe(expected);
  });

  it('puts back a name additionalDependenciesToInclude lists, and filters nothing without settings', () => {
    expect(isExcludedByScenario({ exclude: ['*'], include: ['ms'] }, 'ms')).toBe(false);
    expect(isExcludedByScenario(undefined, 'ms')).toBe(false);
  });

  it('follows neither a link nor a registry package the scenario excludes, and lists them', () => {
    const { bom, excludedByScenario } = buildPeerLink(
      peerLink().lockfile,
      [{ ...APP, workspaceDependencies: [] }],
      new Map([['app', { exclude: ['*'], include: [] }]]),
    );
    expect(bom.components).toEqual([]);
    expect(bom.dependencies).toEqual([{ ref: 'pkg:npm/app@1.0.0', dependsOn: [] }]);
    expect(excludedByScenario).toEqual([
      '@example/peer-host (of app)',
      '@example/peer-plugin (of app)',
    ]);
  });

  it('still refuses that link when the scenario does not exclude it', () => {
    expect(() =>
      buildPeerLink(peerLink().lockfile, [{ ...APP, workspaceDependencies: [] }]),
    ).toThrow(
      /importer "\.\.\/\.\.\/projects\/apps\/app" links dependencies "@example\/peer-host" to "\.\.\/\.\.\/projects\/peer-host", which is not a project extractor-metadata\.json lists as shipped/,
    );
  });

  it("applies one project's settings to that project only", () => {
    const { bom, excludedByScenario } = buildPeerLink(
      peerLink().lockfile,
      [APP, HOST],
      new Map([['@example/peer-host', { exclude: ['*'], include: [] }]]),
    );
    expect(excludedByScenario).toEqual([]);
    expect(bom.components?.map((c) => c['bom-ref'])).toContain(
      'pkg:npm/%40example/peer-plugin@3.0.0',
    );
  });
});

describe('buildLockfileBom refuses what it cannot describe, naming the importer and key', () => {
  it('accepts the synthetic baseline', () => {
    expect(buildApp(synthetic({})).bom.components?.map((c) => c['bom-ref'])).toEqual([
      'pkg:npm/dep@1.0.0',
    ]);
  });

  it.each([
    ['patched and unpatched', { dep: '1.0.0', other: 'dep@1.0.0(patch_hash=abc)' }],
    ['under two patches', { dep: '1.0.0(patch_hash=abc)', other: 'dep@1.0.0(patch_hash=def)' }],
  ])('refuses one name@version installed %s', (_case, dependencies) => {
    const snapshots = Object.fromEntries(
      Object.entries(dependencies).map(([alias, reference]) => [
        dependencyPathOf(reference, alias === 'other' ? 'dep' : alias)!,
        {},
      ]),
    );
    const variants = Object.keys(snapshots).toSorted().join(', ');
    expect(() => buildApp(synthetic({ dependencies, snapshots }))).toThrow(
      `pnpm-lock.yaml: "dep@1.0.0" (dependency "dep" of importer "../../projects/app") is ` +
        `installed under more than one patch state (${variants}); sbom-rush describes one ` +
        `name@version as one component`,
    );
  });

  it.each([
    [
      'a missing snapshot',
      { snapshots: {} },
      /has no snapshot "dep@1\.0\.0" for dependency "dep" of importer "\.\.\/\.\.\/projects\/app"/,
    ],
    [
      'a missing packages entry',
      { packages: {} },
      /"dep@1\.0\.0" \(dependency "dep" of importer "\.\.\/\.\.\/projects\/app"\) has no packages entry/,
    ],
    [
      'a git resolution',
      { packages: { 'dep@1.0.0': { resolution: { type: 'git', repo: 'x', commit: 'y' } } } },
      /"dep@1\.0\.0" .* resolves from "git", not a registry/,
    ],
    [
      'a directory resolution',
      { packages: { 'dep@1.0.0': { resolution: { type: 'directory', directory: '../x' } } } },
      /resolves from "directory", not a registry/,
    ],
    [
      'a local tarball',
      {
        packages: {
          'dep@1.0.0': { resolution: { integrity: INTEGRITY, tarball: 'file:dep.tgz' } },
        },
      },
      /resolves to the local tarball "file:dep\.tgz"/,
    ],
    [
      'a missing integrity',
      { packages: { 'dep@1.0.0': { resolution: {} } } },
      /"dep@1\.0\.0" .* records no usable integrity hash/,
    ],
    [
      'a non-semver version',
      { packages: { 'dep@1.0.0': { resolution: { integrity: INTEGRITY }, version: '1.0.0-git' } } },
      /has the non-semver version "1\.0\.0-git"/,
    ],
  ])('refuses %s', (_label, overrides, message) => {
    expect(() => buildApp(synthetic(overrides))).toThrow(message);
  });

  it('names the parent of a missing transitive snapshot', () => {
    const lockfile = synthetic({
      packages: { 'dep@1.0.0': { resolution: { integrity: INTEGRITY } } },
      snapshots: { 'dep@1.0.0': { dependencies: { inner: '2.0.0' } } },
    });
    expect(() => buildApp(lockfile)).toThrow(
      /has no snapshot "inner@2\.0\.0" for dependency "inner" of "dep@1\.0\.0", reached from importer "\.\.\/\.\.\/projects\/app"/,
    );
  });

  it('refuses a snapshot that links a local folder', () => {
    const lockfile = synthetic({
      snapshots: { 'dep@1.0.0': { dependencies: { local: 'link:../x' } } },
    });
    expect(() => buildApp(lockfile)).toThrow(
      /depends on "local" through "link:\.\.\/x", a local folder/,
    );
  });

  it('refuses an importer link to a folder that is not a shipped project', () => {
    const lockfile = synthetic({ dependencies: { other: 'link:../other' } });
    expect(() => buildApp(lockfile)).toThrow(
      /links dependencies "other" to "\.\.\/\.\.\/projects\/other", which is not a project/,
    );
  });

  it('refuses a snapshot link to a workspace project the deployment did not ship', () => {
    const { lockfile } = peerLink(undefined, false);
    expect(() => buildPeerLink(lockfile, [APP])).toThrow(
      `pnpm-lock.yaml: "${PLUGIN_PATH}" (dependency "@example/peer-plugin" of importer ` +
        `"../../projects/apps/app") links "@example/peer-host" to the workspace project ` +
        `"../../projects/peer-host", which is not a project extractor-metadata.json lists as ` +
        'shipped - re-run `rush deploy`',
    );
  });

  it('refuses a shipped project the lockfile has no importer for', () => {
    expect(() =>
      buildLockfileBom({
        lockfile: synthetic({}),
        mainProject: 'app',
        projects: [
          {
            name: 'app',
            version: '1.0.0',
            importerId: '../../projects/elsewhere',
            workspaceDependencies: [],
          },
        ],
        includeDevDependencies: false,
        deployed: new Set(),
      }),
    ).toThrow(
      /has no importer "\.\.\/\.\.\/projects\/elsewhere" for the shipped project app - run `rush install`/,
    );
  });

  it('records a tarball URL the lockfile carries as the distribution reference', () => {
    const lockfile = synthetic({
      packages: {
        'dep@1.0.0': {
          resolution: {
            integrity: INTEGRITY,
            tarball: 'https://registry.example/dep/-/dep-1.0.0.tgz',
          },
        },
      },
    });
    expect(buildApp(lockfile).bom.components?.[0]?.externalReferences).toEqual([
      { type: 'distribution', url: 'https://registry.example/dep/-/dep-1.0.0.tgz' },
    ]);
  });
});

describe('locale-independent ordering', () => {
  it('orders components and dependency refs by code unit, not by the runtime locale', () => {
    // ICU collation puts "_" before "-" and "." in every locale tested
    // (C, en_US, da_DK, cs_CZ); code-unit order puts "-" < "." < "_".
    const names = ['a_b', 'a.b', 'a-b'];
    const lockfile = synthetic({
      dependencies: Object.fromEntries(names.map((name) => [name, '1.0.0'])),
      packages: Object.fromEntries(
        names.map((name) => [`${name}@1.0.0`, { resolution: { integrity: INTEGRITY } }]),
      ),
      snapshots: Object.fromEntries(names.map((name) => [`${name}@1.0.0`, {}])),
    });
    const { bom } = buildApp(lockfile, ['app@1.0.0', ...names.map((n) => `${n}@1.0.0`)]);
    expect((bom.components ?? []).map((c) => c.name)).toEqual(['a-b', 'a.b', 'a_b']);
    expect((bom.dependencies ?? []).map((d) => d.ref)).toEqual([
      'pkg:npm/a-b@1.0.0',
      'pkg:npm/a.b@1.0.0',
      'pkg:npm/a_b@1.0.0',
      'pkg:npm/app@1.0.0',
    ]);
  });
});

const bomWith = (root: string, components: string[]): CdxBom => ({
  bomFormat: 'CycloneDX',
  specVersion: '1.6',
  version: 1,
  metadata: { component: { type: 'library', name: root, version: '1.0.0' } },
  components: components.map((name) => ({ type: 'library', name, version: '1.0.0' })),
});

describe('missingShippedProjects (the acceptance gate)', () => {
  it('passes an SBOM that lists every shipped project', () => {
    expect(
      missingShippedProjects(bomWith('web-app', ['lib-a', 'lib-b']), 'web-app', [
        'web-app',
        'lib-a',
        'lib-b',
      ]),
    ).toEqual([]);
  });

  it('flags omitted workspace projects', () => {
    expect(
      missingShippedProjects(bomWith('web-app', []), 'web-app', ['web-app', 'lib-a', 'lib-b']),
    ).toEqual(['lib-a', 'lib-b']);
  });

  it('flags a root component that is not the deployed project', () => {
    expect(missingShippedProjects(bomWith('rush-common', []), 'web-app', ['web-app'])).toEqual([
      'web-app',
    ]);
  });

  it('matches scoped project names through group + name', () => {
    const bom: CdxBom = {
      ...bomWith('web-app', []),
      metadata: { component: { type: 'library', group: '@example', name: 'web-app' } },
      components: [{ type: 'library', group: '@example', name: 'lib-s' }],
    };
    expect(
      missingShippedProjects(bom, '@example/web-app', ['@example/web-app', '@example/lib-s']),
    ).toEqual([]);
  });
});

describe('dependencyPathsByKey and cursor BFS scaling (SB-1 / SB-2)', () => {
  it('memoizes dependencyPathsByKey per WorkspaceLockfile and groups peer variants in order', () => {
    const lockfile = readLockfile('pnpm-11.11.0');
    const first = dependencyPathsByKey(lockfile);
    const second = dependencyPathsByKey(lockfile);
    expect(second).toBe(first);
    expect(first.get('react@18.3.1')).toEqual(['react@18.3.1']);
  });
});
