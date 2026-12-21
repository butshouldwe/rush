import { dependencyPathOf, packageKeyOf, type WorkspaceLockfile } from './lockfile.js';
import { compareOrdinal } from './order.js';
import type { ExtractorMetadata } from './types.js';

/**
 * Why a package sits on one side of the binding gate only.
 *
 * `rush deploy` (rush-lib 5.182.1, `@rushstack/package-extractor` 0.13.20)
 * copies a package's dependencies by reading the package's own package.json:
 * the keys of `dependencies`, `peerDependencies` and `optionalDependencies`
 * (`PackageExtractor.js`, `#collectFoldersAsync`). pnpm installs from the
 * lockfile, which also carries edges that package.json does not declare. So:
 *
 * - **extension edge**: the lockfile gives a package a dependency its
 *   package.json does not declare, as a package extension (Rush's
 *   `globalPackageExtensions`) adds. The deploy never copies that subtree.
 * - **optional peer**: package.json names the dependency only in
 *   `peerDependenciesMeta`. pnpm treats it as an optional peer and links it;
 *   the extractor reads `peerDependencies` keys only, so the deploy lacks it.
 * - **hoist replica**: for each package it copies, the extractor also copies
 *   whatever pnpm hoisted under the same name to `node_modules/.pnpm/node_modules`,
 *   with that copy's dependencies, unless the scenario sets
 *   `omitPnpmWorkaroundLinks` (rush-lib passes `pnpmInstallFolder` only then).
 *   The deploy then holds versions nothing in the lockfile closure uses.
 */
export type UnboundClass = 'extension edge' | 'optional peer' | 'hoist replica';

/** The fields of a deployed package.json that decide a class, its licence and its supplier. */
export interface DeployedManifest {
  license?: unknown;
  author?: unknown;
  repository?: unknown;
  dependencies?: unknown;
  peerDependencies?: unknown;
  optionalDependencies?: unknown;
  peerDependenciesMeta?: unknown;
}

export interface UnboundContext {
  lockfile: WorkspaceLockfile;
  /** The deploy-folder package roots of each deployed `name@version`. */
  rootsByKey: ReadonlyMap<string, readonly string[]>;
  /** extractor-metadata.json `links`, relative to the deploy folder. */
  links: ExtractorMetadata['links'];
  /** The deployed package.json of a deployed `name@version`. */
  manifestOf: (key: string) => DeployedManifest;
  /** The scenario file, as the advice names it. */
  scenarioFile: string;
}

interface LockEdge {
  to: string;
  alias: string;
}

const graphs = new WeakMap<WorkspaceLockfile, Map<string, LockEdge[]>>();

/** Every snapshot edge of the lockfile, by `name@version` (all peer variants). */
function lockfileGraph(lockfile: WorkspaceLockfile): Map<string, LockEdge[]> {
  const cached = graphs.get(lockfile);
  if (cached) return cached;
  const graph = new Map<string, LockEdge[]>();
  for (const [dependencyPath, snapshot] of Object.entries(lockfile.snapshots)) {
    const from = packageKeyOf(dependencyPath);
    const edges = graph.get(from) ?? [];
    for (const section of [snapshot.dependencies, snapshot.optionalDependencies]) {
      for (const [alias, reference] of Object.entries(section ?? {})) {
        const target = dependencyPathOf(reference, alias);
        if (target !== undefined) edges.push({ to: packageKeyOf(target), alias });
      }
    }
    graph.set(from, edges);
  }
  graphs.set(lockfile, graph);
  return graph;
}

const declares = (field: unknown, name: string): boolean =>
  typeof field === 'object' && field !== null && Object.hasOwn(field, name);

/** How a parent's package.json carries a lockfile edge, or 'declared'. */
function edgeClass(
  manifest: DeployedManifest,
  alias: string,
): 'declared' | 'extension edge' | 'optional peer' {
  if (
    declares(manifest.dependencies, alias) ||
    declares(manifest.peerDependencies, alias) ||
    declares(manifest.optionalDependencies, alias)
  )
    return 'declared';
  return declares(manifest.peerDependenciesMeta, alias) ? 'optional peer' : 'extension edge';
}

/** Missing packages that one lockfile edge from a deployed package left out. */
export interface MissingGroup {
  class: 'extension edge' | 'optional peer';
  /** The deployed `name@version` whose lockfile edge the deploy did not follow. */
  parent: string;
  alias: string;
  /** The package that edge reaches. */
  entry: string;
  /** Missing packages with no deployed parent that `entry` reaches, each
   * under the first entry that reaches it, ordinal order. */
  through: string[];
}

export interface MissingExplained {
  groups: MissingGroup[];
  /** Missing packages no class explains, ordinal order. */
  unexplained: string[];
}

/**
 * Explain packages of the lockfile closure that the deploy does not hold.
 * A missing package is an entry when a deployed package (`bound`) depends on
 * it in the lockfile: its class is that edge's, unless the parent declares
 * the dependency, which no class explains. A missing package with no deployed
 * parent takes the class of the first entry that reaches it.
 */
export function explainMissing(
  context: UnboundContext,
  bound: ReadonlySet<string>,
  missing: ReadonlySet<string>,
): MissingExplained {
  const graph = lockfileGraph(context.lockfile);
  const sorted = [...missing].toSorted(compareOrdinal);
  const parents = new Map<string, Array<{ from: string; alias: string }>>();
  for (const from of [...bound].toSorted(compareOrdinal)) {
    for (const edge of graph.get(from) ?? []) {
      if (!missing.has(edge.to)) continue;
      const list = parents.get(edge.to) ?? [];
      list.push({ from, alias: edge.alias });
      parents.set(edge.to, list);
    }
  }

  // An entry with no group is one whose parent declares it.
  const groupOf = new Map<string, MissingGroup | undefined>();
  const entries: string[] = [];
  for (const key of sorted) {
    const edges = parents.get(key);
    if (!edges) continue;
    entries.push(key);
    const classes = edges.map((edge) => edgeClass(context.manifestOf(edge.from), edge.alias));
    // A parent that declares the dependency should have had it copied.
    if (classes.includes('declared')) {
      groupOf.set(key, undefined);
      continue;
    }
    const index = Math.max(classes.indexOf('extension edge'), 0);
    const kind = classes[index] === 'optional peer' ? 'optional peer' : 'extension edge';
    groupOf.set(key, {
      class: kind,
      parent: edges[index]!.from,
      alias: edges[index]!.alias,
      entry: key,
      through: [],
    });
  }

  const reached = new Set(entries);
  const unexplained = new Set<string>();
  for (const entry of entries) {
    const group = groupOf.get(entry);
    if (!group) unexplained.add(entry);
    const queue = [entry];
    for (let cursor = 0; cursor < queue.length; cursor++) {
      for (const edge of graph.get(queue[cursor]!) ?? []) {
        if (!missing.has(edge.to) || reached.has(edge.to)) continue;
        reached.add(edge.to);
        queue.push(edge.to);
        if (group) group.through.push(edge.to);
        else unexplained.add(edge.to);
      }
    }
  }
  for (const key of sorted) if (!reached.has(key)) unexplained.add(key);

  const groups = [...groupOf.values()].filter((group) => group !== undefined);
  for (const group of groups) group.through.sort(compareOrdinal);
  return { groups, unexplained: [...unexplained].toSorted(compareOrdinal) };
}

/** The folder a package or link sits in: drop `name` or `@scope/name`. */
export function folderOf(entry: string): string {
  const segments = entry.split('/');
  return segments.slice(0, segments.at(-2)?.startsWith('@') ? -2 : -1).join('/');
}

const HOIST_FOLDER = /^(?:(.*)\/)?node_modules\/\.pnpm\/node_modules$/;

export interface ExtraExplained {
  /** Hoist replicas, by the hidden hoisting folder they were copied from. */
  replicas: Map<string, string[]>;
  /** Packages copied as dependencies of a replica, with the replica. */
  replicaDependencies: Array<{ key: string; of: string }>;
  /** Deployed packages no class explains, ordinal order. */
  unexplained: string[];
}

/**
 * Explain deployed packages that the lockfile closure does not reach. The
 * deploy's own links say where each came from: a link in pnpm's hidden
 * hoisting folder (`node_modules/.pnpm/node_modules/<name>`) to the package's
 * root makes it a hoist replica, and a link beside a replica's root in the
 * virtual store (`.pnpm/<dir>/node_modules/<name>`) makes its target a
 * dependency the extractor copied with that replica.
 */
export function explainExtra(context: UnboundContext, extra: ReadonlySet<string>): ExtraExplained {
  const keyByRoot = new Map<string, string>();
  const ownersByFolder = new Map<string, string[]>();
  const own = (folder: string, key: string): void => {
    const owners = ownersByFolder.get(folder) ?? [];
    owners.push(key);
    ownersByFolder.set(folder, owners);
  };
  for (const [key, roots] of context.rootsByKey) {
    for (const root of roots) {
      keyByRoot.set(root, key);
      own(folderOf(root), key);
      own(`${root}/node_modules`, key);
    }
  }

  const replicaFolder = new Map<string, string>();
  const dependenciesOf = new Map<string, string[]>();
  const links = [...(context.links ?? [])].toSorted((a, b) =>
    compareOrdinal(a.linkPath, b.linkPath),
  );
  for (const link of links) {
    const target = keyByRoot.get(link.targetPath);
    if (target === undefined) continue;
    const folder = folderOf(link.linkPath);
    if (HOIST_FOLDER.test(folder)) {
      if (extra.has(target) && !replicaFolder.has(target)) replicaFolder.set(target, folder);
      continue;
    }
    for (const owner of ownersByFolder.get(folder) ?? []) {
      const targets = dependenciesOf.get(owner) ?? [];
      targets.push(target);
      dependenciesOf.set(owner, targets);
    }
  }

  const replicas = new Map<string, string[]>();
  for (const [key, folder] of [...replicaFolder].toSorted(([a], [b]) => compareOrdinal(a, b))) {
    let keys = replicas.get(folder);
    if (!keys) replicas.set(folder, (keys = []));
    keys.push(key);
  }
  const reached = new Set(replicaFolder.keys());
  const replicaDependencies: Array<{ key: string; of: string }> = [];
  const queue = [...reached].toSorted(compareOrdinal);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const from = queue[cursor]!;
    for (const to of dependenciesOf.get(from) ?? []) {
      if (!extra.has(to) || reached.has(to)) continue;
      reached.add(to);
      queue.push(to);
      replicaDependencies.push({ key: to, of: from });
    }
  }
  replicaDependencies.sort((a, b) => compareOrdinal(a.key, b.key));
  const unexplained = [...extra].filter((key) => !reached.has(key)).toSorted(compareOrdinal);
  return { replicas, replicaDependencies, unexplained };
}

const NO_SETTING = 'No deploy scenario setting changes this.';
const NO_SETTING_CLAUSE = 'no deploy scenario setting changes this';

/** How many missing packages the groups hold, entries included. */
const count = (groups: MissingGroup[]): number =>
  groups.reduce((total, group) => total + 1 + group.through.length, 0);

function missingLine(group: MissingGroup): string {
  const through =
    group.through.length > 0
      ? `, and ${group.through.length} reached through it: ${group.through.join(', ')}`
      : '';
  return `${group.parent} -> "${group.alias}": ${group.entry}${through}`;
}

/**
 * The lines that explain a refused binding: each unbound package under its
 * class, with what changes it. Indented to sit under the scenario's failure.
 */
export function unboundReasons(
  context: UnboundContext,
  bound: ReadonlySet<string>,
  missing: ReadonlySet<string>,
  extra: ReadonlySet<string>,
): string[] {
  const notDeployed = explainMissing(context, bound, missing);
  const outside = explainExtra(context, extra);
  const lines: string[] = [];

  for (const kind of ['extension edge', 'optional peer'] as const) {
    const groups = notDeployed.groups.filter((group) => group.class === kind);
    if (groups.length === 0) continue;
    lines.push(
      kind === 'extension edge'
        ? `extension edge, ${count(groups)} not deployed: the lockfile gives a deployed package a ` +
            `dependency its package.json does not declare, as a package extension adds (Rush's ` +
            `globalPackageExtensions). rush deploy copies only what a package.json declares. ` +
            NO_SETTING
        : `optional peer, ${count(groups)} not deployed: a deployed package names the dependency ` +
            `only in peerDependenciesMeta, which rush deploy does not read. ${NO_SETTING}`,
      ...groups.map((group) => `  ${missingLine(group)}`),
    );
  }

  const replicaCount =
    [...outside.replicas.values()].reduce((total, keys) => total + keys.length, 0) +
    outside.replicaDependencies.length;
  if (replicaCount > 0) {
    lines.push(
      `hoist replica, ${replicaCount} deployed outside the lockfile closure: for each package it ` +
        `copies, rush deploy also copies the version pnpm hoisted under that name, and its ` +
        `dependencies. Setting "omitPnpmWorkaroundLinks": true in ${context.scenarioFile} stops ` +
        `these copies, and also changes what ships: the deploy loses the links that let a ` +
        `package load a dependency it does not declare.`,
      ...[...outside.replicas].map(([folder, keys]) => `  from ${folder}: ${keys.join(', ')}`),
      ...(outside.replicaDependencies.length > 0
        ? [
            `  as their dependencies: ${outside.replicaDependencies
              .map(({ key, of }) => `${key} (of ${of})`)
              .join(', ')}`,
          ]
        : []),
    );
  }

  const unexplained = [...notDeployed.unexplained, ...outside.unexplained];
  if (unexplained.length > 0) {
    lines.push(
      `no known class, ${unexplained.length}: ${unexplained.join(', ')}. The deploy output may ` +
        `predate the install: run \`rush install\` and \`rush deploy\` again.`,
    );
  }
  return lines;
}

/**
 * The clause that names the optional peers among the optional packages left
 * out, or undefined when there are none. Other optional packages are left out
 * because pnpm did not install them, which needs no explanation.
 */
export function optionalPeerClause(
  context: UnboundContext,
  bound: ReadonlySet<string>,
  skipped: ReadonlySet<string>,
): string | undefined {
  const { groups } = explainMissing(context, bound, skipped);
  const peers = groups.filter((group) => group.class === 'optional peer');
  if (peers.length === 0) return undefined;
  return (
    `optional peer (named only in peerDependenciesMeta, which rush deploy does not read; ` +
    `${NO_SETTING_CLAUSE}): ${peers.map(missingLine).join('; ')}`
  );
}
