import path from 'node:path';
import { npmPurl, packageKey, packageNameOf } from './identity.js';
import { splitPackageKey } from './lockfile.js';
import {
  dependencyPathsByKey,
  describeRegistryPackage,
  licensesOf,
  type WorkspaceProjectInfo,
} from './lockfileBom.js';
import { compareOrdinal } from './order.js';
import { supplierOf, withSupplier, type SupplierConfig } from './supplier.js';
import { explainExtra, folderOf, unboundReasons, type UnboundContext } from './unbound.js';
import type { CdxBom, CdxComponent, CdxDependency, ExtractorMetadata } from './types.js';

/** The `sbom-rush:generator` value and manifest `generator` of `rush sbom`. */
export const GENERATOR = 'deploy-lockfile-v9';

/** Marks a component that is outside the lockfile closure, with why it shipped. */
export const DEPLOY_REACH_PROPERTY = 'sbom-rush:deploy-reach';

export type DeployLink = NonNullable<ExtractorMetadata['links']>[number];

export interface AttestInput {
  /** The SBOM of the lockfile closure, from `buildLockfileBom`. */
  closure: CdxBom;
  /** Every shipped project, the main one included, with its folder in the
   * deploy (relative, slash-separated). */
  projects: ReadonlyArray<WorkspaceProjectInfo & { path: string }>;
  /** The deploy's package roots, manifests and links, and the lockfile. */
  deploy: UnboundContext;
  /** True when a link the metadata lists is on disk and resolves to its target. */
  linkOnDisk: (link: DeployLink) => boolean;
  /** The repo's supplier settings, if it has any. */
  suppliers?: SupplierConfig;
}

export interface Attested {
  bom: CdxBom;
  /** What a reader should know about how the deploy and the closure differ. */
  notes: string[];
}

/** pnpm's virtual-store folder of one package: `node_modules/.pnpm/<dir>/node_modules`. */
const STORE_FOLDER = /(?:^|\/)node_modules\/\.pnpm\/[^/]+\/node_modules$/;

/** POSIX-normalized, relative, without a trailing slash. */
const normalized = (value: string): string =>
  path.posix.normalize(value.replaceAll('\\', '/')).replace(/\/+$/, '');

/** The first five entries, then a count of the rest. */
function listFirst(entries: readonly string[], separator = ', '): string {
  return (
    entries.slice(0, 5).join(separator) +
    (entries.length > 5 ? ` and ${entries.length - 5} more` : '')
  );
}

/** Why each deployed package outside the closure shipped, from the deploy's links. */
function reachOf(deploy: UnboundContext, extra: ReadonlySet<string>): Map<string, string> {
  const reach = new Map<string, string>();
  if (extra.size === 0) return reach;
  const explained = explainExtra(deploy, extra);
  for (const keys of explained.replicas.values()) {
    for (const key of keys) reach.set(key, 'hoist-replica');
  }
  for (const { key } of explained.replicaDependencies) reach.set(key, 'hoist-replica-dependency');
  for (const key of explained.unexplained) reach.set(key, 'outside-closure');
  return reach;
}

/**
 * The dependency edges the deploy has on disk, by bom-ref.
 *
 * A link belongs to the package or project whose `node_modules` folder holds
 * it: a link at `.pnpm/<dir>/node_modules/<name>` to the package root in that
 * same folder, a link at `<root>/node_modules/<name>` to that root, and a link
 * at `<project>/node_modules/<name>` to the project. A link's target is a
 * package root or a shipped project's folder, so a registry package that
 * links a workspace project (a peer dependency pnpm resolved to it) has that
 * edge. A package root that is a
 * real folder inside another root's or a project's `node_modules` (a bundled
 * or nested dependency) is an edge from that root or project. Links in pnpm's
 * hidden hoisting folder (`node_modules/.pnpm/node_modules`) and in a
 * workspace's top-level `node_modules` belong to no package, so they give no
 * edge. A listed link that is not on disk gives no edge either.
 */
function diskEdges(
  input: AttestInput,
  refOfKey: ReadonlyMap<string, string>,
): { edges: Map<string, Set<string>>; absent: string[] } {
  const { deploy, projects } = input;
  const refByRoot = new Map<string, string>();
  const ownersByFolder = new Map<string, Set<string>>();
  const own = (folder: string, ref: string): void => {
    const owners = ownersByFolder.get(folder) ?? new Set<string>();
    owners.add(ref);
    ownersByFolder.set(folder, owners);
  };
  for (const [key, roots] of deploy.rootsByKey) {
    const ref = refOfKey.get(key);
    if (ref === undefined) continue;
    for (const root of roots) {
      refByRoot.set(root, ref);
      own(`${root}/node_modules`, ref);
      const folder = folderOf(root);
      if (STORE_FOLDER.test(folder)) own(folder, ref);
    }
  }
  const refByTarget = new Map(refByRoot);
  for (const project of projects) {
    const folder = normalized(project.path);
    const ref = npmPurl(project.name, project.version);
    own(folder === '.' || folder === '' ? 'node_modules' : `${folder}/node_modules`, ref);
    refByTarget.set(folder === '' ? '.' : folder, ref);
  }

  const edges = new Map<string, Set<string>>();
  const add = (owners: ReadonlySet<string> | undefined, target: string): void => {
    for (const owner of owners ?? []) {
      if (owner === target) continue;
      const targets = edges.get(owner) ?? new Set<string>();
      targets.add(target);
      edges.set(owner, targets);
    }
  };
  for (const [root, ref] of refByRoot) {
    const folder = folderOf(root);
    if (!STORE_FOLDER.test(folder)) add(ownersByFolder.get(folder), ref);
  }
  const absent: string[] = [];
  const links = [...(deploy.links ?? [])].toSorted((a, b) =>
    compareOrdinal(a.linkPath, b.linkPath),
  );
  for (const link of links) {
    const target = refByTarget.get(normalized(link.targetPath));
    const owners = ownersByFolder.get(folderOf(normalized(link.linkPath)));
    if (target === undefined || owners === undefined) continue;
    if (!input.linkOnDisk(link)) {
      absent.push(link.linkPath);
      continue;
    }
    add(owners, target);
  }
  return { edges, absent };
}

/**
 * Describe what the deploy holds, from the lockfile closure's SBOM.
 *
 * The components are the shipped projects and every package root the deploy
 * holds, one per `name@version`. A package in the closure keeps the closure's
 * description (hashes, distribution, patch pedigree); a package outside it is
 * described from its own lockfile entry, and refused when the lockfile has
 * none, since it cannot have come from this install. Licences come from each
 * package's deployed package.json, acknowledged as declared. A package
 * outside the closure carries {@link DEPLOY_REACH_PROPERTY}: `hoist-replica`
 * or `hoist-replica-dependency` when the deploy's links show rush deploy
 * copied it from pnpm's hidden hoisting folder, `outside-closure` otherwise.
 *
 * Edges are the links the deploy has on disk ({@link diskEdges}), plus the
 * closure's edges between shipped projects. Closure packages the deploy does
 * not hold are left out, and a note names each under its class.
 *
 * Every component, the root included, gets its supplier ({@link supplierOf}):
 * a package's from the repo's settings or its deployed package.json, a
 * project's from the settings or its own manifest. The root's supplier is
 * also `metadata.supplier`, the supplier of what the SBOM describes.
 */
export function attestDeploy(input: AttestInput): Attested {
  const { closure, deploy, projects } = input;
  const root = closure.metadata?.component;
  if (!root) throw new Error('the lockfile SBOM has no root component');
  for (const [index, link] of (deploy.links ?? []).entries()) {
    if (typeof link?.linkPath !== 'string' || typeof link.targetPath !== 'string') {
      throw new Error(
        `extractor-metadata.json links[${index}] has no string linkPath and targetPath, so ` +
          `the deploy's dependency edges cannot be read - run \`rush deploy\` again`,
      );
    }
  }
  const projectKeys = new Set(projects.map((project) => packageKey(project.name, project.version)));
  const projectRefs = new Set(projects.map((project) => npmPurl(project.name, project.version)));

  const fromClosure = new Map<string, CdxComponent>();
  const closureKeys = new Set<string>();
  for (const component of closure.components ?? []) {
    const key = packageKey(packageNameOf(component), component.version ?? '');
    fromClosure.set(key, component);
    if (!projectKeys.has(key)) closureKeys.add(key);
  }
  const deployedKeys = [...deploy.rootsByKey.keys()]
    .filter((key) => !projectKeys.has(key))
    .toSorted(compareOrdinal);
  const deployedSet = new Set(deployedKeys);
  const missing = new Set([...closureKeys].filter((key) => !deployedSet.has(key)));
  const extra = new Set(deployedKeys.filter((key) => !closureKeys.has(key)));
  const reach = reachOf(deploy, extra);
  const pathsByKey = extra.size > 0 ? dependencyPathsByKey(deploy.lockfile) : new Map();

  const projectByRef = new Map(
    projects.map((project) => [npmPurl(project.name, project.version), project]),
  );
  const projectSupplier = (component: CdxComponent): CdxComponent => {
    const project = projectByRef.get(component['bom-ref']!);
    return withSupplier(
      component,
      supplierOf(
        {
          name: packageNameOf(component),
          manifest: project ?? {},
          workspaceProject: true,
        },
        input.suppliers,
      ),
    );
  };
  const components = new Map<string, CdxComponent>();
  for (const component of closure.components ?? []) {
    if (projectRefs.has(component['bom-ref']!))
      components.set(component['bom-ref']!, projectSupplier(component));
  }
  const refOfKey = new Map<string, string>();
  const unlisted: string[] = [];
  for (const key of deployedKeys) {
    const { name, version } = splitPackageKey(key)!;
    const ref = npmPurl(name, version);
    refOfKey.set(key, ref);
    let component = fromClosure.get(key);
    if (!component) {
      const at = deploy.rootsByKey.get(key)![0]!;
      const dependencyPaths: string[] | undefined = pathsByKey.get(key);
      if (!dependencyPaths) {
        unlisted.push(`${key} at ${at}`);
        continue;
      }
      component = describeRegistryPackage(
        deploy.lockfile,
        { name, version, ref, dependencyPaths },
        `deployed at ${at}`,
      );
    }
    const manifest = deploy.manifestOf(key);
    const licenses = licensesOf(manifest.license);
    const reached = reach.get(key);
    const described: CdxComponent = {
      ...component,
      ...(licenses ? { licenses } : {}),
      ...(reached
        ? {
            properties: [
              ...(component.properties ?? []),
              { name: DEPLOY_REACH_PROPERTY, value: reached },
            ],
          }
        : {}),
    };
    components.set(
      ref,
      withSupplier(
        described,
        supplierOf({ name, manifest, workspaceProject: false }, input.suppliers),
      ),
    );
  }
  if (unlisted.length > 0) {
    throw new Error(
      `the deploy output holds ${listFirst(unlisted, '; ')}, which ` +
        `${deploy.lockfile.file} does not list, so ${unlisted.length === 1 ? 'it' : 'they'} ` +
        `did not come from this install - run \`rush install\` and \`rush deploy\` again`,
    );
  }
  for (const project of projects)
    refOfKey.set(packageKey(project.name, project.version), npmPurl(project.name, project.version));

  const { edges, absent } = diskEdges(input, refOfKey);
  const rootRef = root['bom-ref']!;
  const dependsOn = new Map<string, Set<string>>();
  for (const ref of [rootRef, ...components.keys()]) dependsOn.set(ref, new Set(edges.get(ref)));
  for (const { ref, dependsOn: targets } of closure.dependencies ?? []) {
    if (!projectRefs.has(ref)) continue;
    for (const target of targets ?? [])
      if (projectRefs.has(target)) dependsOn.get(ref)?.add(target);
  }
  const dependencies: CdxDependency[] = [...dependsOn.entries()]
    .toSorted(([a], [b]) => compareOrdinal(a, b))
    .map(([ref, targets]) => ({ ref, dependsOn: [...targets].toSorted(compareOrdinal) }));

  const notes: string[] = [];
  if (missing.size > 0 || extra.size > 0) {
    const bound = new Set(
      [packageKey(packageNameOf(root), root.version ?? ''), ...projectKeys, ...closureKeys].filter(
        (key) => !missing.has(key),
      ),
    );
    const reasons = unboundReasons(deploy, bound, missing, extra);
    notes.push(
      `deploy: the SBOM lists what the deploy output holds, which differs from the lockfile ` +
        `closure: ${missing.size} closure package(s) are not deployed and were left out, and ` +
        `${extra.size} deployed package(s) are outside the closure` +
        reasons.map((line) => `\n      ${line}`).join(''),
    );
  }
  if (absent.length > 0) {
    notes.push(
      `links: ${absent.length} link(s) extractor-metadata.json lists are not on disk as listed, ` +
        `so they give no dependency edge: ${listFirst(absent)}`,
    );
  }

  const rootComponent = projectSupplier(root);
  return {
    bom: {
      ...closure,
      metadata: {
        ...closure.metadata,
        lifecycles: [{ phase: 'post-build' }],
        component: rootComponent,
        ...(rootComponent.supplier ? { supplier: rootComponent.supplier } : {}),
      },
      components: [...components.values()].toSorted((a, b) =>
        compareOrdinal(a['bom-ref']!, b['bom-ref']!),
      ),
      dependencies,
    },
    notes,
  };
}
