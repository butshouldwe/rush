import fs from 'node:fs';
import path from 'node:path';
import type { CdxBom, DeployScenario, ExtractorMetadata, RushRepo } from './types.js';
import { packageManagerRefusal } from './rushRepo.js';
import {
  deploymentSubspace,
  readWorkspaceLockfile,
  rushWorkspaceRoot,
  type WorkspaceLockfile,
} from './lockfile.js';
import {
  buildLockfileBom,
  missingShippedProjects,
  type ShippedImporter,
  type WorkspaceProjectInfo,
} from './lockfileBom.js';
import { attestDeploy, GENERATOR, type DeployLink } from './deployBom.js';
import type { SupplierConfig } from './supplier.js';
import { assertDeployContained } from './scenarios.js';
import { packageKey, packageNameOf, registryVersionOf } from './identity.js';
import { compareOrdinal } from './order.js';
import { optionalPeerClause, unboundReasons, type UnboundContext } from './unbound.js';

export interface GenerateOutcome {
  bom: CdxBom;
  /** The `sbom-rush:generator` value: {@link GENERATOR}. */
  generator: string;
  /** The Rush subspace whose lockfile described the deployment; undefined
   * when the repo has no subspaces. */
  subspace?: string;
  /** Facts worth reporting about an accepted SBOM, such as where the two
   * inventory sources disagreed. Empty when there is nothing to say. */
  notes: string[];
}

/**
 * Read the shipped projects' manifests FROM THE DEPLOY FOLDER (what actually
 * shipped, not what the repo currently says) to learn versions, licences and
 * workspace-internal dependency edges. Edge sources mirror what rush deploy's
 * PackageExtractor actually traverses: dependencies + peerDependencies +
 * optionalDependencies, plus devDependencies when the scenario includes them.
 */
export function shippedProjectInfos(
  targetFolder: string,
  meta: ExtractorMetadata,
  includeDevDependencies = false,
): WorkspaceProjectInfo[] {
  const shippedNames = new Set(meta.projects.map((p) => p.projectName));
  return meta.projects.map((project) => {
    const entry = `projects[].path for ${JSON.stringify(project.projectName)}`;
    assertDeployContained(targetFolder, project.path, entry);
    const pkgPath = assertDeployContained(
      targetFolder,
      path.join(project.path, 'package.json'),
      `package.json joined from ${entry}`,
    );
    let pkg: {
      name?: unknown;
      version?: unknown;
      license?: unknown;
      description?: unknown;
      author?: unknown;
      repository?: unknown;
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as typeof pkg;
    } catch (err) {
      throw new Error(
        `cannot read ${pkgPath} from the deploy output (was it excluded by ` +
          `deploy.json's patternsToExclude?): ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (pkg.name !== project.projectName) {
      throw new Error(
        `deployed manifest ${pkgPath} identifies ${JSON.stringify(pkg.name)} instead of ` +
          `${JSON.stringify(project.projectName)} from extractor-metadata.json`,
      );
    }
    if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
      throw new Error(
        `deployed manifest ${pkgPath} for ${project.projectName} has no valid version; ` +
          `the selected deployment cannot be bound to a workspace SBOM`,
      );
    }
    const declared = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...(includeDevDependencies ? Object.keys(pkg.devDependencies ?? {}) : []),
    ];
    return {
      name: project.projectName,
      version: pkg.version,
      workspaceDependencies: [...new Set(declared)].filter((d) => shippedNames.has(d)),
      ...(typeof pkg.license === 'string' && pkg.license.length > 0
        ? { license: pkg.license }
        : {}),
      ...(typeof pkg.description === 'string' && pkg.description.length > 0
        ? { description: pkg.description }
        : {}),
      ...(pkg.author === undefined ? {} : { author: pkg.author }),
      ...(pkg.repository === undefined ? {} : { repository: pkg.repository }),
    };
  });
}

/**
 * Bind each shipped project to its lockfile importer, keyed by its folder
 * relative to the Rush workspace that installed it (`common/temp`, or the
 * subspace's folder under it). The project's manifest in the repo must carry
 * the version the deploy folder shipped: otherwise the deployment predates
 * the workspace the lockfile describes.
 */
function shippedImporters(
  repo: RushRepo,
  projects: WorkspaceProjectInfo[],
  workspace: string,
): ShippedImporter[] {
  const folderByName = new Map(repo.projects.map((p) => [p.packageName, p.projectFolder]));
  return projects.map((project) => {
    const folder = folderByName.get(project.name);
    if (folder === undefined) {
      throw new Error(`the shipped project ${project.name} is not a project in rush.json`);
    }
    const projectFolder = path.resolve(repo.rushJsonFolder, folder);
    const manifest = path.join(projectFolder, 'package.json');
    let repoVersion: unknown;
    try {
      repoVersion = (JSON.parse(fs.readFileSync(manifest, 'utf8')) as { version?: unknown })
        .version;
    } catch (err) {
      throw new Error(
        `cannot read ${manifest}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (repoVersion !== project.version) {
      throw new Error(
        `version skew for workspace project "${project.name}": the deploy folder shipped ` +
          `${project.version} but the workspace declares ${String(repoVersion ?? '<missing version>')} - ` +
          `re-run \`rush deploy\` so the deploy output matches the current workspace.`,
      );
    }
    return {
      ...project,
      importerId: path.relative(workspace, projectFolder).split(path.sep).join('/'),
    };
  });
}

/** POSIX-normalized, relative, without a trailing slash. */
function metadataPath(value: string): string {
  return path.posix.normalize(value.replaceAll('\\', '/')).replace(/\/+$/, '');
}

/**
 * The package root a `package.json` path names, or undefined: a manifest
 * directly inside `node_modules/<name>/` or `node_modules/@<scope>/<name>/`.
 */
function packageRootOf(file: string): string | undefined {
  const segments = metadataPath(file).split('/');
  if (segments.length < 3 || segments.at(-1) !== 'package.json') return undefined;
  const name = segments.at(-2)!;
  const parent = segments.at(-3)!;
  if (name.startsWith('.') || name.startsWith('@')) return undefined;
  const unscoped = parent === 'node_modules';
  const scoped = parent.startsWith('@') && segments.at(-4) === 'node_modules';
  return unscoped || scoped ? segments.slice(0, -1).join('/') : undefined;
}

/** True when `rest` is one or more `node_modules/<name>` or
 * `node_modules/@<scope>/<name>` hops. */
function isNodeModulesChain(rest: readonly string[]): boolean {
  if (rest.length === 0) return false;
  for (let i = 0; i < rest.length;) {
    if (rest[i] !== 'node_modules') return false;
    const hop = rest[i + 1]?.startsWith('@') ? 3 : 2;
    if (i + hop > rest.length) return false;
    i += hop;
  }
  return true;
}

/**
 * Keep the candidate package roots that are installed packages, dropping only
 * manifests that are another package's content.
 *
 * A candidate inside a container (another candidate, or a shipped project's
 * folder) is dropped only when the path from the container to it is not a
 * chain of `node_modules/<name>` hops and does not pass through pnpm's `.pnpm`
 * store. That drops the test-fixture and documentation manifests packages
 * publish (the extractor copies a package folder whole apart from its
 * top-level `node_modules`), and keeps bundled dependencies, a project's own
 * `node_modules`, and everything in the virtual store.
 *
 * The filter errs towards keeping a root. A root kept by mistake makes the
 * SBOM look incomplete and rejects it, which is visible; a root dropped by
 * mistake could let an SBOM that omits a shipped package pass. For the same
 * reason a project at the deploy folder's own root (`.`) is not a container.
 */
export function selectPackageRoots(
  candidates: Iterable<string>,
  projectPaths: Iterable<string>,
): string[] {
  const roots = new Set(candidates);
  const containers = new Set(roots);
  for (const projectPath of projectPaths) {
    const normalized = metadataPath(projectPath);
    if (normalized !== '.' && normalized !== '') containers.add(normalized);
  }
  const isContent = (root: string): boolean => {
    const segments = root.split('/');
    for (let i = segments.length - 1; i > 0; i--) {
      if (!containers.has(segments.slice(0, i).join('/'))) continue;
      const rest = segments.slice(i);
      if (!rest.includes('.pnpm') && !isNodeModulesChain(rest)) return true;
    }
    return false;
  };
  return [...roots].filter((root) => !isContent(root)).toSorted(compareOrdinal);
}

/**
 * Every `package.json` in the deploy folder, relative and slash-separated.
 * Entry types come from the directory listing, which describes each entry
 * itself (lstat semantics), with an explicit lstat when the listing cannot
 * say. Symbolic links are never followed, so a link can neither pull content
 * from outside the deployment into the inventory nor loop the walk.
 */
function deployedManifestFiles(targetFolder: string): string[] {
  const found: string[] = [];
  const pending = [''];
  while (pending.length > 0) {
    const relative = pending.pop()!;
    const absolute = relative === '' ? targetFolder : path.join(targetFolder, relative);
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
      const known = entry.isSymbolicLink() || entry.isDirectory() || entry.isFile();
      const stats = known ? entry : fs.lstatSync(path.join(absolute, entry.name));
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) pending.push(child);
      else if (stats.isFile() && entry.name === 'package.json') found.push(child);
    }
  }
  return found;
}

export interface DeployedPackageRoots {
  /** Installed package roots, relative to the deploy folder, ordinal order. */
  roots: string[];
  /** Roots found on disk that extractor-metadata.json `files` does not list. */
  diskOnly: string[];
  /** Roots listed in `files` that the walk did not find as real folders. */
  filesOnly: string[];
}

/**
 * The installed package roots in a deploy folder: the union of the roots in
 * extractor-metadata.json `files` (every file the extractor wrote) and the
 * roots found by walking the folder, filtered by {@link selectPackageRoots}.
 * Neither source is trusted alone: a root on disk that `files` omits is still
 * shipped, and a root in `files` that is missing on disk fails when its
 * manifest is read.
 */
export function deployedPackageRoots(
  targetFolder: string,
  meta: ExtractorMetadata,
): DeployedPackageRoots {
  if (!meta.files) {
    throw new Error(
      'extractor-metadata.json has no "files" list, so the deployed packages cannot be ' +
        'identified - re-run `rush deploy` (Rush 5.166.0 and later write the list)',
    );
  }
  const rootsOf = (files: Iterable<string>): Set<string> => {
    const roots = new Set<string>();
    for (const file of files) {
      const root = packageRootOf(file);
      if (root !== undefined) roots.add(root);
    }
    return roots;
  };
  const fromFiles = rootsOf(meta.files);
  const fromDisk = rootsOf(deployedManifestFiles(targetFolder));
  const roots = selectPackageRoots(
    new Set([...fromFiles, ...fromDisk]),
    meta.projects.map((project) => project.path),
  );
  return {
    roots,
    diskOnly: roots.filter((root) => !fromFiles.has(root)),
    filesOnly: roots.filter((root) => !fromDisk.has(root)),
  };
}

/** The first five entries, then a count of the rest. */
function listFirst(entries: readonly string[]): string {
  return (
    entries.slice(0, 5).join(', ') + (entries.length > 5 ? ` and ${entries.length - 5} more` : '')
  );
}

/** The note for when the two root sources disagree, or undefined. */
function rootSourceNote({ diskOnly, filesOnly }: DeployedPackageRoots): string | undefined {
  const clauses = [
    ...(diskOnly.length > 0
      ? [
          `${diskOnly.length} package root(s) on disk are missing from extractor-metadata.json ` +
            `files and were inventoried: ${listFirst(diskOnly)}`,
        ]
      : []),
    ...(filesOnly.length > 0
      ? [
          `${filesOnly.length} package root(s) listed in extractor-metadata.json files are not ` +
            `real folders on disk: ${listFirst(filesOnly)}`,
        ]
      : []),
  ];
  return clauses.length > 0 ? `inventory: ${clauses.join('; ')}` : undefined;
}

/** Notes appended to a failure message, in brackets. */
function bracketed(notes: readonly string[]): string {
  return notes.map((note) => ` [${note}]`).join('');
}

/**
 * Require a root's manifest identity to match where the root sits: the folder
 * names the package (`node_modules/<name>`), and inside pnpm's virtual store
 * (`.pnpm/<dir>/node_modules/<name>`) `<dir>` starts with the encoded
 * `name@version`, followed by the end of the name or a peer suffix. `version`
 * is the registry form ({@link registryVersionOf}); `declared`, the manifest's
 * own text, is what a refusal names.
 */
function assertIdentityMatchesPath(
  root: string,
  name: string,
  version: string,
  declared = version,
): void {
  const segments = root.split('/');
  const nameSegments = name.split('/').length;
  const folder = segments.slice(-(nameSegments + 1));
  if (folder[0] !== 'node_modules' || folder.slice(1).join('/') !== name) {
    throw new Error(
      `deployed package root ${root} declares ${name}@${declared}, which does not match its path`,
    );
  }
  const storeIndex = segments.length - (nameSegments + 3);
  if (storeIndex >= 0 && segments[storeIndex] === '.pnpm') {
    const dir = segments[storeIndex + 1]!;
    const prefix = `${name.replace('/', '+')}@${version}`;
    const next = dir.charAt(prefix.length);
    if (!dir.startsWith(prefix) || !['', '_', '('].includes(next)) {
      throw new Error(
        `deployed package root ${root} declares ${name}@${declared}, which does not match its ` +
          `store folder ${dir}`,
      );
    }
  }
}

interface DeployedInventory {
  /** `name@version` of every shipped project and installed package root. */
  keys: Set<string>;
  /** The installed package roots of each registry `name@version`. */
  rootsByKey: Map<string, string[]>;
}

/**
 * Build the package inventory that the selected deploy output can actually
 * evidence: the shipped workspace projects (already bound to their deployed
 * manifests by {@link shippedProjectInfos}) plus the `name@version` of every
 * installed package root ({@link deployedPackageRoots}). Each root manifest is
 * read through the same lexical and realpath containment as project paths, so
 * a root that resolves outside the deployment fails instead of binding an
 * attestation to it.
 */
function deployedPackageInventory(
  targetFolder: string,
  roots: readonly string[],
  shippedProjects: WorkspaceProjectInfo[],
): DeployedInventory {
  const inventory = new Set(
    shippedProjects.map((project) => packageKey(project.name, project.version)),
  );
  const rootsByKey = new Map<string, string[]>();
  for (const root of roots) {
    const relativeManifest = `${root}/package.json`;
    const manifest = assertDeployContained(
      targetFolder,
      relativeManifest,
      `extractor-metadata.json files entry ${JSON.stringify(relativeManifest)}`,
    );
    let pkg: { name?: unknown; version?: unknown };
    try {
      pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')) as typeof pkg;
    } catch (err) {
      throw new Error(
        `cannot read deployed package manifest ${manifest}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (
      typeof pkg.name !== 'string' ||
      pkg.name === '' ||
      typeof pkg.version !== 'string' ||
      pkg.version === ''
    ) {
      throw new Error(
        `deployed package root ${root} has a manifest without a non-empty string name and version`,
      );
    }
    const version = registryVersionOf(pkg.version);
    assertIdentityMatchesPath(root, pkg.name, version, pkg.version);
    // Two roots may declare the same name@version: pnpm deploys one copy per
    // peer resolution (`name@version_peer...`). Each already matched its path.
    const key = packageKey(pkg.name, version);
    inventory.add(key);
    let list = rootsByKey.get(key);
    if (!list) rootsByKey.set(key, (list = []));
    list.push(root);
  }
  return { keys: inventory, rootsByKey };
}

/** The `name@version` of every component the SBOM attests, the root included. */
function attestedKeys(bom: CdxBom): Set<string> {
  const attested = new Set<string>();
  for (const component of [bom.metadata?.component, ...(bom.components ?? [])]) {
    if (component && typeof component.version === 'string')
      attested.add(packageKey(packageNameOf(component), component.version));
  }
  return attested;
}

/**
 * Whether a link extractor-metadata.json lists is on the deploy folder's disk
 * as listed: a symbolic link (or junction) that resolves to its target.
 */
function linkOnDisk(targetFolder: string): (link: DeployLink) => boolean {
  return (link) => {
    const at = path.join(targetFolder, ...link.linkPath.split(/[\\/]/));
    const to = path.join(targetFolder, ...link.targetPath.split(/[\\/]/));
    try {
      return fs.lstatSync(at).isSymbolicLink() && fs.realpathSync(at) === fs.realpathSync(to);
    } catch {
      return false;
    }
  };
}

/** The deployed package.json of each registry `name@version`, read once. */
function manifestReader(
  targetFolder: string,
  rootsByKey: ReadonlyMap<string, readonly string[]>,
): UnboundContext['manifestOf'] {
  const cache = new Map<string, Record<string, unknown>>();
  return (key) => {
    const root = rootsByKey.get(key)?.[0];
    if (root === undefined) return {};
    let manifest = cache.get(key);
    if (!manifest) {
      const file = assertDeployContained(
        targetFolder,
        `${root}/package.json`,
        `the package root ${JSON.stringify(root)}`,
      );
      manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      cache.set(key, manifest);
    }
    return manifest;
  };
}

/**
 * Require the SBOM's `name@version` set to equal the deployment's, and throw
 * naming both differences (with the notes) when it does not. The SBOM is
 * built from the deployment, so this holds by construction; the check keeps
 * it holding.
 */
function verifyDeployedDependencyInventory(
  bom: CdxBom,
  deployed: ReadonlySet<string>,
  notes: readonly string[],
  explain: (bound: Set<string>, missing: Set<string>, extra: Set<string>) => string[],
): void {
  const attested = new Set<string>();
  const unverifiable = new Set<string>();

  for (const component of [bom.metadata?.component, ...(bom.components ?? [])]) {
    if (!component) continue;
    const name = packageNameOf(component);
    const version = component.version;
    if (typeof version !== 'string') {
      unverifiable.add(`${name}@${version ?? '<missing version>'}`);
      continue;
    }
    const key = packageKey(name, version);
    attested.add(key);
    if (!deployed.has(key)) unverifiable.add(key);
  }

  const unreported = [...deployed].filter((key) => !attested.has(key));
  const problems: string[] = [];
  if (unverifiable.size > 0)
    problems.push(
      `workspace dependency inventory is not bound to the selected deploy output: ` +
        `${[...unverifiable].toSorted(compareOrdinal).join(', ')} not materialized at the ` +
        `attested version in the selected deploy output`,
    );
  if (unreported.length > 0)
    problems.push(
      `selected deploy output contains ${unreported.toSorted(compareOrdinal).join(', ')} ` +
        `that is not reported by the workspace SBOM`,
    );
  if (problems.length === 0) return;
  const bound = new Set([...attested].filter((key) => !unverifiable.has(key)));
  let reasons: string[];
  try {
    reasons = explain(bound, unverifiable, new Set(unreported));
  } catch (err) {
    // The refusal stands either way; an explanation that fails must not hide it.
    reasons = [`(could not classify these: ${err instanceof Error ? err.message : String(err)})`];
  }
  throw new Error(
    problems.join('; ') + bracketed(notes) + reasons.map((line) => `\n    ${line}`).join(''),
  );
}

export interface GenerateSbomOptions {
  suppliers?: SupplierConfig;
  /**
   * Optional per-run cache of parsed workspace lockfiles, keyed by subspace
   * name (`""` when the repository does not use Rush subspaces). Allows
   * multi-scenario `runSbom` invocations to parse and validate each lockfile
   * once and reuse its memoized snapshot graphs across scenarios.
   */
  lockfiles?: Map<string, WorkspaceLockfile>;
}

/**
 * Generate the SBOM of one deployment: what the deploy folder holds,
 * described from the workspace lockfile.
 *
 * The deploy folder supplies the components (its shipped projects and package
 * roots), their licences and the dependency edges it has on disk; the
 * lockfile supplies each package's hashes, distribution and patch pedigree
 * ({@link buildLockfileBom}, {@link attestDeploy}). Notes say how the deploy
 * differs from the lockfile closure. Throws, with the reason, when the deploy
 * holds a package the lockfile cannot describe, or when the SBOM's
 * `name@version` set does not equal the deployment's or omits a shipped
 * project.
 */
export function generateSbom(
  repo: RushRepo,
  scenario: DeployScenario,
  targetFolder: string,
  meta: ExtractorMetadata,
  options: GenerateSbomOptions = {},
): GenerateOutcome {
  const refusal = packageManagerRefusal(repo);
  if (refusal) throw new Error(refusal);

  const mainProject = meta.mainProjectName;
  const mainPath = meta.projects.find((p) => p.projectName === mainProject)?.path;
  if (mainPath === undefined) {
    throw new Error(`extractor-metadata.json lists no path for ${mainProject}`);
  }
  assertDeployContained(
    targetFolder,
    mainPath,
    `main project ${JSON.stringify(mainProject)} projects[].path`,
  );
  const projects = shippedProjectInfos(targetFolder, meta, scenario.includeDevDependencies);

  const packageRoots = deployedPackageRoots(targetFolder, meta);
  const rootNote = rootSourceNote(packageRoots);
  const notes = rootNote ? [rootNote] : [];
  let inventory: DeployedInventory;
  try {
    inventory = deployedPackageInventory(targetFolder, packageRoots.roots, projects);
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}${bracketed(notes)}`, {
      cause: err,
    });
  }

  const subspace = deploymentSubspace(
    repo,
    mainProject,
    projects.map((project) => project.name),
  );
  const deployed = inventory.keys;
  const lockfileKey = subspace ?? '';
  let lockfile = options.lockfiles?.get(lockfileKey);
  if (!lockfile) {
    lockfile = readWorkspaceLockfile(repo, subspace);
    options.lockfiles?.set(lockfileKey, lockfile);
  }
  const {
    bom: closure,
    skippedOptional,
    excludedByScenario,
  } = buildLockfileBom({
    lockfile,
    mainProject,
    projects: shippedImporters(repo, projects, rushWorkspaceRoot(repo, subspace)),
    includeDevDependencies: scenario.includeDevDependencies,
    deployed,
    ...(scenario.dependencyFilters ? { dependencyFilters: scenario.dependencyFilters } : {}),
  });
  const unbound: UnboundContext = {
    lockfile,
    rootsByKey: inventory.rootsByKey,
    links: meta.links,
    manifestOf: manifestReader(targetFolder, inventory.rootsByKey),
    scenarioFile: path.isAbsolute(scenario.configPath)
      ? path.relative(repo.rushJsonFolder, scenario.configPath).split(path.sep).join('/')
      : scenario.configPath,
  };
  if (excludedByScenario.length > 0) {
    notes.push(
      `scenario: ${unbound.scenarioFile} excludes ${excludedByScenario.length} declared ` +
        `dependenc${excludedByScenario.length === 1 ? 'y' : 'ies'} with dependenciesToExclude, so ` +
        `rush deploy did not follow ${excludedByScenario.length === 1 ? 'it' : 'them'} and the ` +
        `SBOM leaves ${excludedByScenario.length === 1 ? 'it' : 'them'} out: ` +
        listFirst(excludedByScenario),
    );
  }
  if (skippedOptional.length > 0) {
    const bound = new Set([...attestedKeys(closure)].filter((key) => deployed.has(key)));
    const peers = optionalPeerClause(unbound, bound, new Set(skippedOptional));
    notes.push(
      `optional: ${skippedOptional.length} optional package(s) in the lockfile closure are not ` +
        `in the deploy output and were left out: ${listFirst(skippedOptional)}` +
        (peers ? `; ${peers}` : ''),
    );
  }

  const pathOf = new Map(meta.projects.map((project) => [project.projectName, project.path]));
  const shipped: Array<WorkspaceProjectInfo & { path: string }> = [];
  for (const project of projects) shipped.push({ ...project, path: pathOf.get(project.name)! });
  let attested: ReturnType<typeof attestDeploy>;
  try {
    attested = attestDeploy({
      closure,
      projects: shipped,
      deploy: unbound,
      linkOnDisk: linkOnDisk(targetFolder),
      ...(options.suppliers ? { suppliers: options.suppliers } : {}),
    });
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}${bracketed(notes)}`, {
      cause: err,
    });
  }
  notes.push(...attested.notes);
  const { bom } = attested;
  verifyDeployedDependencyInventory(bom, deployed, notes, (bound, missing, extra) =>
    unboundReasons(unbound, bound, missing, extra),
  );
  const missing = missingShippedProjects(
    bom,
    mainProject,
    meta.projects.map((p) => p.projectName),
  );
  if (missing.length > 0) {
    throw new Error(
      `SBOM omits shipped workspace projects: ${missing.join(', ')}${bracketed(notes)}`,
    );
  }
  return { bom, generator: GENERATOR, notes, ...(subspace === undefined ? {} : { subspace }) };
}
