import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { npmPurl, packageKey, packageNameOf, splitPackageName } from './identity.js';
import {
  dependencyPathOf,
  packageKeyOf,
  patchHashOf,
  splitPackageKey,
  type LockfileImporter,
  type LockfilePackage,
  type WorkspaceLockfile,
} from './lockfile.js';
import { compareOrdinal } from './order.js';
import { spdxLicenseIds } from './validate.js';
import type { CdxBom, CdxComponent, CdxDependency, DependencyFilter } from './types.js';

/** What the SBOM needs to know about one shipped workspace project, read
 * from its manifest in the deploy folder. */
export interface WorkspaceProjectInfo {
  name: string;
  version: string;
  /** Names of other shipped workspace projects this one depends on. */
  workspaceDependencies: string[];
  license?: string;
  description?: string;
  /** The manifest's `author` and `repository`, as written, for its supplier. */
  author?: unknown;
  repository?: unknown;
}

/** A shipped project and the lockfile importer that describes it. */
export interface ShippedImporter extends WorkspaceProjectInfo {
  /** The importer key, relative to Rush's `common/temp`. */
  importerId: string;
}

export interface LockfileBomInput {
  lockfile: WorkspaceLockfile;
  mainProject: string;
  /** Every shipped project, the main project included. */
  projects: ShippedImporter[];
  includeDevDependencies: boolean;
  /** `name@version` of every package the deploy folder materialized. */
  deployed: ReadonlySet<string>;
  /** The scenario's `projectSettings` dependency filters, by project name. */
  dependencyFilters?: ReadonlyMap<string, DependencyFilter>;
}

export interface LockfileBom {
  bom: CdxBom;
  /** Optional packages in the lockfile closure that the deploy folder does
   * not hold, left out of the SBOM (`name@version`, ordinal order). */
  skippedOptional: string[];
  /** Declared dependencies the scenario's `dependenciesToExclude` keeps rush
   * deploy from following, as `<dependency> (of <project>)`, ordinal order. */
  excludedByScenario: string[];
}

/**
 * True when a project's scenario settings keep `rush deploy` from following
 * its declared dependency `name`: a `dependenciesToExclude` pattern matches it
 * (`*` matches any run of characters, the whole name must match) and
 * `additionalDependenciesToInclude` does not name it again. Rush's extractor
 * applies these filters to a workspace project's own dependencies only.
 */
export function isExcludedByScenario(filter: DependencyFilter | undefined, name: string): boolean {
  if (!filter || filter.include.includes(name)) return false;
  return filter.exclude.some((pattern) => {
    const parts = pattern.split('*').map((part) => part.replaceAll(/[$()*+.?[\\\]^{|}]/g, '\\$&'));
    return new RegExp(`^${parts.join('.*')}$`).test(name);
  });
}

const WORKSPACE_PROPERTY = { name: 'sbom-rush:workspace-project', value: 'true' } as const;
const PATCH_HASH_PROPERTY = 'sbom-rush:pnpm-patch-hash';
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const HASH_ALGORITHMS: Record<string, { alg: string; bytes: number }> = {
  sha1: { alg: 'SHA-1', bytes: 20 },
  sha256: { alg: 'SHA-256', bytes: 32 },
  sha384: { alg: 'SHA-384', bytes: 48 },
  sha512: { alg: 'SHA-512', bytes: 64 },
};

/**
 * CycloneDX hashes from a lockfile `integrity` (Subresource Integrity:
 * whitespace-separated `<algorithm>-<base64>` entries, each optionally
 * followed by `?options`). The digest is written as hex, as pnpm's own
 * serializer does. Returns undefined when no entry is a usable SHA digest.
 */
export function integrityHashes(
  integrity: string,
): Array<{ alg: string; content: string }> | undefined {
  const hashes: Array<{ alg: string; content: string }> = [];
  for (const entry of integrity.trim().split(/\s+/)) {
    const dash = entry.indexOf('-');
    if (dash <= 0) continue;
    const algorithm = HASH_ALGORITHMS[entry.slice(0, dash)];
    const base64 = entry.slice(dash + 1).split('?')[0]!;
    if (!algorithm || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) continue;
    const digest = Buffer.from(base64, 'base64');
    if (digest.length !== algorithm.bytes) continue;
    hashes.push({ alg: algorithm.alg, content: digest.toString('hex') });
  }
  return hashes.length > 0 ? hashes : undefined;
}

/**
 * A manifest `license` as CycloneDX: an SPDX id, an SPDX expression, or a
 * name. Same three-way rule as pnpm's serializer. The value is what the
 * package's author wrote in package.json, so it is acknowledged as
 * `declared`; nobody here concluded it. Anything but a non-empty string
 * (the legacy `{ type, url }` object, say) gives no licence.
 */
export function licensesOf(license: unknown): Array<Record<string, unknown>> | undefined {
  if (typeof license !== 'string' || license === '') return undefined;
  const acknowledgement = 'declared';
  const id = spdxLicenseIds().get(license.toLowerCase());
  if (id) return [{ license: { id, acknowledgement } }];
  if (/\b(?:AND|OR|WITH)\b/.test(license)) return [{ expression: license, acknowledgement }];
  return [{ license: { name: license, acknowledgement } }];
}

function workspaceComponent(project: WorkspaceProjectInfo, isMain: boolean): CdxComponent {
  const { group, name } = splitPackageName(project.name);
  const ref = npmPurl(project.name, project.version);
  const licenses = licensesOf(project.license);
  return {
    type: 'library',
    name,
    version: project.version,
    purl: ref,
    'bom-ref': ref,
    ...(group ? { group } : {}),
    ...(licenses ? { licenses } : {}),
    ...(project.description ? { description: project.description } : {}),
    ...(isMain ? {} : { properties: [WORKSPACE_PROPERTY] }),
  };
}

interface Edge {
  /** Dependency path, as `snapshots` keys it. */
  target: string;
  alias: string;
  optional: boolean;
}

/** How the walk first reached a dependency path, for messages. */
interface Reach {
  importer: string;
  parent: string;
  alias: string;
}

/** A registry package: every dependency path that resolves to one `name@version`. */
interface PackageNode {
  name: string;
  version: string;
  key: string;
  ref: string;
  dependencyPaths: Set<string>;
  firstReach: Reach;
  required: boolean;
}

const IMPORTER_SECTIONS = ['dependencies', 'optionalDependencies', 'devDependencies'] as const;

/** One registry `name@version` and the dependency paths it was installed under. */
export interface RegistryPackage {
  name: string;
  version: string;
  /** The package's purl, which is also its bom-ref. */
  ref: string;
  dependencyPaths: Iterable<string>;
}

/**
 * Describe a registry package from its lockfile `packages` entry: the
 * integrity as hashes, the tarball as the distribution, and a pnpm patch as
 * pedigree. `context` says where the package came from, for messages.
 *
 * A package pnpm installed with a patch (`patch_hash` in its dependency path)
 * is not the registry tarball, so the tarball's hashes and URL move to
 * `pedigree.ancestors`, and `pedigree.patches` records the patch; the
 * component keeps its purl. One `name@version` installed both patched and
 * unpatched, or under two patches, is refused, as are a missing `packages`
 * entry, a git, directory or local-tarball resolution, a missing integrity
 * and a non-semver version.
 */
export function describeRegistryPackage(
  lockfile: WorkspaceLockfile,
  pkg: RegistryPackage,
  context: string,
): CdxComponent {
  const dependencyPaths = [...pkg.dependencyPaths];
  const lockKey = packageKeyOf(dependencyPaths[0]!);
  const entry: LockfilePackage | undefined = Object.hasOwn(lockfile.packages, lockKey)
    ? lockfile.packages[lockKey]
    : undefined;
  const refuse = (problem: string): never => {
    throw new Error(`${lockfile.file}: "${lockKey}" (${context}) ${problem}`);
  };
  if (!entry) return refuse('has no packages entry');
  const { resolution } = entry;
  if (resolution.type !== undefined) {
    return refuse(
      `resolves from ${JSON.stringify(resolution.type)}, not a registry; sbom-rush reads ` +
        `registry packages only`,
    );
  }
  if (entry.version !== undefined || !SEMVER.test(pkg.version)) {
    return refuse(`has the non-semver version ${JSON.stringify(entry.version ?? pkg.version)}`);
  }
  if (resolution.tarball !== undefined && !/^https?:\/\//.test(resolution.tarball)) {
    return refuse(`resolves to the local tarball ${JSON.stringify(resolution.tarball)}`);
  }
  const hashes =
    resolution.integrity === undefined ? undefined : integrityHashes(resolution.integrity);
  if (!hashes) return refuse('records no usable integrity hash');

  const patchHashes = new Set(dependencyPaths.map((dependencyPath) => patchHashOf(dependencyPath)));
  if (patchHashes.size > 1) {
    const variants = dependencyPaths.toSorted(compareOrdinal).join(', ');
    return refuse(
      `is installed under more than one patch state (${variants}); sbom-rush describes ` +
        `one name@version as one component`,
    );
  }
  const patchHash = [...patchHashes][0];

  const { group, name } = splitPackageName(pkg.name);
  const identity = { type: 'library', name, version: pkg.version, purl: pkg.ref };
  const published = {
    ...(group ? { group } : {}),
    hashes,
    ...(resolution.tarball
      ? { externalReferences: [{ type: 'distribution', url: resolution.tarball }] }
      : {}),
  };
  if (patchHash === undefined) return { ...identity, 'bom-ref': pkg.ref, ...published };
  // The deployed copy is the registry tarball with a patch applied: the
  // tarball is its ancestor, and its hashes describe the tarball only.
  return {
    ...identity,
    'bom-ref': pkg.ref,
    ...(group ? { group } : {}),
    pedigree: { ancestors: [{ ...identity, ...published }], patches: [{ type: 'unofficial' }] },
    properties: [{ name: PATCH_HASH_PROPERTY, value: patchHash }],
  };
}

const dependencyPathsCache = new WeakMap<WorkspaceLockfile, Map<string, string[]>>();

/** Every dependency path `snapshots` keys, by the `name@version` it installs. */
export function dependencyPathsByKey(lockfile: WorkspaceLockfile): Map<string, string[]> {
  const cached = dependencyPathsCache.get(lockfile);
  if (cached) return cached;
  const byKey = new Map<string, string[]>();
  for (const dependencyPath of Object.keys(lockfile.snapshots)) {
    const parts = splitPackageKey(packageKeyOf(dependencyPath));
    if (!parts) continue;
    const key = packageKey(parts.name, parts.version);
    let list = byKey.get(key);
    if (!list) byKey.set(key, (list = []));
    list.push(dependencyPath);
  }
  dependencyPathsCache.set(lockfile, byKey);
  return byKey;
}

/** Where the walk reached a dependency, for messages. */
const where = (reach: Reach): string =>
  reach.parent === reach.importer
    ? `dependency "${reach.alias}" of importer "${reach.importer}"`
    : `dependency "${reach.alias}" of "${reach.parent}", reached from importer "${reach.importer}"`;

/**
 * Build the SBOM of one deployment from the workspace lockfile.
 *
 * The walk starts at the importer of every shipped project and follows
 * `dependencies` and `optionalDependencies` (plus `devDependencies` when the
 * scenario ships them) through `snapshots`, and every reached snapshot's own
 * dependencies. Each `name@version` is one component, its hashes taken from
 * the `packages` entry's integrity; the dependency graph lists every edge a
 * snapshot records. `link:` references connect shipped workspace projects,
 * from an importer or from a registry package (a peer dependency pnpm
 * resolved to a workspace project, say). A dependency the scenario's
 * `dependenciesToExclude` names is not followed from its project, as rush
 * deploy does not follow it. {@link describeRegistryPackage} describes each
 * registry package, patches included.
 *
 * This is the closure the lockfile describes, before anything is built:
 * lifecycle `pre-build`. `rush sbom` describes the deploy instead
 * (`attestDeploy` in deployBom.ts), using this closure for the hashes and to
 * say how the deploy differs from it.
 *
 * A package reached only through optional edges is left out when the deploy
 * folder does not hold it, since pnpm skips optional packages that do not
 * install on the platform. Everything else the lockfile reaches is kept, so a
 * package that should have shipped and did not fails the inventory check.
 *
 * Anything this reader cannot describe as a registry package fails, naming
 * the importer and the lockfile key: a missing snapshot or `packages` entry,
 * a git, directory or local-tarball resolution, a missing integrity, a
 * non-semver version, a `link:` to a project that did not ship, or a `link:`
 * to a folder that is not a workspace project.
 */
export function buildLockfileBom(input: LockfileBomInput): LockfileBom {
  const { lockfile, projects } = input;
  const file = lockfile.file;
  const projectByImporter = new Map(projects.map((project) => [project.importerId, project]));
  const projectByName = new Map(projects.map((project) => [project.name, project]));
  const main = projectByName.get(input.mainProject);
  if (!main) throw new Error(`the main project ${input.mainProject} is not a shipped project`);

  // Importer edges: registry dependency paths, and links to shipped projects.
  // A dependency the scenario excludes is not followed, as rush deploy does not.
  const importerEdges = new Map<string, Edge[]>();
  const workspaceEdges = new Map<string, Set<string>>();
  const excluded: string[] = [];
  for (const project of projects) {
    const filter = input.dependencyFilters?.get(project.name);
    const importer: LockfileImporter | undefined = Object.hasOwn(
      lockfile.importers,
      project.importerId,
    )
      ? lockfile.importers[project.importerId]
      : undefined;
    if (!importer) {
      throw new Error(
        `${file} has no importer "${project.importerId}" for the shipped project ` +
          `${project.name} - run \`rush install\` (or \`rush update\`) and \`rush deploy\` again`,
      );
    }
    const edges: Edge[] = [];
    const links = new Set(
      project.workspaceDependencies.filter(
        (name) => projectByName.has(name) && !isExcludedByScenario(filter, name),
      ),
    );
    for (const section of IMPORTER_SECTIONS) {
      if (section === 'devDependencies' && !input.includeDevDependencies) continue;
      for (const [alias, { version }] of Object.entries(importer[section] ?? {})) {
        if (isExcludedByScenario(filter, alias)) {
          excluded.push(`${alias} (of ${project.name})`);
          continue;
        }
        if (version.startsWith('link:')) {
          const target = path.posix.normalize(
            path.posix.join(project.importerId, version.slice('link:'.length)),
          );
          const linked = projectByImporter.get(target);
          if (!linked) {
            throw new Error(
              `${file}: importer "${project.importerId}" links ${section} "${alias}" to ` +
                `"${target}", which is not a project extractor-metadata.json lists as shipped - ` +
                `re-run \`rush deploy\``,
            );
          }
          links.add(linked.name);
          continue;
        }
        const target = dependencyPathOf(version, alias)!;
        edges.push({ target, alias, optional: section === 'optionalDependencies' });
      }
    }
    importerEdges.set(project.importerId, edges);
    workspaceEdges.set(project.name, links);
  }

  // A snapshot's `link:` reference: the shipped project it names. pnpm writes
  // it relative to the lockfile's folder, the base of the importer ids too
  // (createNodeIdForLinkedLocalPkg in pnpm's dependency resolver).
  const linkedFromSnapshot = (
    dependencyPath: string,
    from: Reach,
    alias: string,
    reference: string,
  ): ShippedImporter => {
    const target = path.posix.normalize(reference.slice('link:'.length));
    const linked = projectByImporter.get(target);
    if (linked) return linked;
    throw new Error(
      Object.hasOwn(lockfile.importers, target)
        ? `${file}: "${dependencyPath}" (${where(from)}) links "${alias}" to the workspace ` +
            `project "${target}", which is not a project extractor-metadata.json lists as ` +
            `shipped - re-run \`rush deploy\``
        : `${file}: "${dependencyPath}" (${where(from)}) depends on "${alias}" through ` +
            `"${reference}", a local folder rather than a registry package or a workspace project`,
    );
  };

  // Walk every reachable dependency path once, recording how it was reached.
  const reached = new Map<string, Reach>();
  const snapshotEdges = new Map<string, Edge[]>();
  const snapshotLinks = new Map<string, Set<ShippedImporter>>();
  const queue: string[] = [];
  const reach = (edge: Edge, from: Reach): void => {
    if (reached.has(edge.target)) return;
    reached.set(edge.target, from);
    queue.push(edge.target);
  };
  for (const project of projects) {
    for (const edge of importerEdges.get(project.importerId)!) {
      reach(edge, { importer: project.importerId, parent: project.importerId, alias: edge.alias });
    }
  }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const dependencyPath = queue[cursor]!;
    const from = reached.get(dependencyPath)!;
    const snapshot = Object.hasOwn(lockfile.snapshots, dependencyPath)
      ? lockfile.snapshots[dependencyPath]
      : undefined;
    if (!snapshot) {
      throw new Error(`${file} has no snapshot "${dependencyPath}" for ${where(from)}`);
    }
    const edges: Edge[] = [];
    const links = new Set<ShippedImporter>();
    for (const [section, optional] of [
      ['dependencies', false],
      ['optionalDependencies', true],
    ] as const) {
      for (const [alias, reference] of Object.entries(snapshot[section] ?? {})) {
        const target = dependencyPathOf(reference, alias);
        if (target === undefined) {
          links.add(linkedFromSnapshot(dependencyPath, from, alias, reference));
          continue;
        }
        edges.push({ target, alias, optional });
      }
    }
    snapshotEdges.set(dependencyPath, edges);
    snapshotLinks.set(dependencyPath, links);
    for (const edge of edges) {
      reach(edge, { importer: from.importer, parent: dependencyPath, alias: edge.alias });
    }
  }

  // Dependency paths reachable without crossing an optional edge.
  const required = new Set<string>();
  const requiredQueue: string[] = [];
  const markRequired = (edge: Edge): void => {
    if (edge.optional || required.has(edge.target)) return;
    required.add(edge.target);
    requiredQueue.push(edge.target);
  };
  for (const edges of importerEdges.values()) edges.forEach(markRequired);
  for (let cursor = 0; cursor < requiredQueue.length; cursor++) {
    snapshotEdges.get(requiredQueue[cursor]!)!.forEach(markRequired);
  }

  // One node per name@version.
  const nodeByPath = new Map<string, PackageNode>();
  const nodes = new Map<string, PackageNode>();
  for (const [dependencyPath, from] of reached) {
    const lockKey = packageKeyOf(dependencyPath);
    const parts = splitPackageKey(lockKey);
    if (!parts) {
      throw new Error(`${file}: "${dependencyPath}" (${where(from)}) is not a name@version key`);
    }
    const key = packageKey(parts.name, parts.version);
    let node = nodes.get(key);
    if (!node) {
      node = {
        ...parts,
        key,
        ref: npmPurl(parts.name, parts.version),
        dependencyPaths: new Set(),
        firstReach: from,
        required: false,
      };
      nodes.set(key, node);
    }
    node.dependencyPaths.add(dependencyPath);
    if (required.has(dependencyPath)) node.required = true;
    nodeByPath.set(dependencyPath, node);
  }

  const skipped = new Set(
    [...nodes.values()]
      .filter((node) => !node.required && !input.deployed.has(node.key))
      .map((node) => node.key),
  );
  const included = [...nodes.values()].filter((node) => !skipped.has(node.key));

  const components = new Map<string, CdxComponent>();
  for (const node of included) {
    components.set(node.ref, describeRegistryPackage(lockfile, node, where(node.firstReach)));
  }
  for (const project of projects) {
    if (project.name === main.name) continue;
    const component = workspaceComponent(project, false);
    const existing = components.get(component['bom-ref']!);
    if (existing && !existing.properties?.some((p) => p.name === WORKSPACE_PROPERTY.name)) {
      // A registry package with the same name@version: keep its hashes, mark it.
      components.set(component['bom-ref']!, {
        ...existing,
        properties: [...(existing.properties ?? []), WORKSPACE_PROPERTY],
      });
    } else {
      components.set(component['bom-ref']!, component);
    }
  }

  const dependsOn = new Map<string, Set<string>>();
  const edgesOf = (ref: string): Set<string> => {
    let set = dependsOn.get(ref);
    if (!set) dependsOn.set(ref, (set = new Set()));
    return set;
  };
  const addEdge = (from: string, edge: Edge): void => {
    const target = nodeByPath.get(edge.target)!;
    if (!skipped.has(target.key)) edgesOf(from).add(target.ref);
  };
  for (const project of projects) {
    const ref = npmPurl(project.name, project.version);
    edgesOf(ref);
    for (const edge of importerEdges.get(project.importerId)!) addEdge(ref, edge);
    for (const name of workspaceEdges.get(project.name)!) {
      const linked = projectByName.get(name)!;
      edgesOf(ref).add(npmPurl(linked.name, linked.version));
    }
  }
  for (const node of included) {
    edgesOf(node.ref);
    for (const dependencyPath of node.dependencyPaths) {
      for (const edge of snapshotEdges.get(dependencyPath)!) addEdge(node.ref, edge);
      for (const linked of snapshotLinks.get(dependencyPath)!) {
        edgesOf(node.ref).add(npmPurl(linked.name, linked.version));
      }
    }
  }

  const root = workspaceComponent(main, true);
  const dependencies: CdxDependency[] = [...dependsOn.entries()]
    .toSorted(([a], [b]) => compareOrdinal(a, b))
    .map(([ref, targets]) => ({ ref, dependsOn: [...targets].toSorted(compareOrdinal) }));

  return {
    bom: {
      $schema: 'http://cyclonedx.org/schema/bom-1.6.schema.json',
      bomFormat: 'CycloneDX',
      specVersion: '1.6',
      serialNumber: `urn:uuid:${randomUUID()}`,
      version: 1,
      metadata: {
        timestamp: new Date().toISOString(),
        lifecycles: [{ phase: 'pre-build' }],
        tools: { components: [] },
        component: root,
      },
      components: [...components.values()].toSorted((a, b) =>
        compareOrdinal(a['bom-ref']!, b['bom-ref']!),
      ),
      dependencies,
    },
    skippedOptional: [...skipped].toSorted(compareOrdinal),
    excludedByScenario: [...new Set(excluded)].toSorted(compareOrdinal),
  };
}

/**
 * The acceptance gate: every project rush actually shipped (per
 * extractor-metadata.json) must appear in the SBOM, the main project as the
 * root component and every other one as a component. Returns the missing
 * project names (empty = pass).
 */
export function missingShippedProjects(
  bom: CdxBom,
  mainProjectName: string,
  shippedProjectNames: string[],
): string[] {
  const root = bom.metadata?.component;
  const rootName = root ? packageNameOf(root) : undefined;
  const componentNames = new Set((bom.components ?? []).map((c) => packageNameOf(c)));
  return shippedProjectNames.filter((name) =>
    name === mainProjectName ? rootName !== name : !componentNames.has(name),
  );
}
