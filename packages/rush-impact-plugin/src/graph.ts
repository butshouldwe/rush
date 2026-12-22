import fs from 'node:fs';
import path from 'node:path';
import { compileGlobs } from './glob.js';
import { parseJsonc } from './jsonc.js';
import { compareOrdinal } from './order.js';
import {
  DEFAULT_ROOT_TRIGGERS,
  ExitCode,
  ImpactPluginError,
  type ClosureMode,
  type DeployScenarioSpec,
  type ImpactFiltersSummary,
  type ImpactReport,
  type ImpactScopeSummary,
  type ImpactedDeployScenario,
  type ImpactedProject,
  type ProjectNodeInput,
  type RigEdge,
  type RushConfigurationInput,
} from './types.js';

/** Normalize a repo-relative path to forward slashes with no leading `./` or trailing `/`. */
export function normalizeRepoPath(raw: string): string {
  let normalized = raw.replaceAll('\\', '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  while (normalized.startsWith('/')) normalized = normalized.slice(1);
  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized === '.' ? '' : normalized;
}

interface TrieNode {
  projectIndex: number;
  readonly children: Map<string, TrieNode>;
}

function createTrieNode(): TrieNode {
  return { projectIndex: -1, children: new Map() };
}

/**
 * Segment-boundary prefix trie over `projectRelativeFolder`.
 *
 * Guarantees longest-prefix attribution when Rush projects are nested
 * (for example `apps/portal` and `apps/portal/packages/widget`) while never
 * confusing `apps/portal` with `apps/portal-admin`. Matching a path walks
 * `/` indices without allocating per-path substrings arrays.
 */
export class ProjectPrefixMatcher {
  private readonly root: TrieNode = createTrieNode();

  constructor(projectRelativeFolders: readonly string[]) {
    for (let index = 0; index < projectRelativeFolders.length; index++) {
      const folder = normalizeRepoPath(projectRelativeFolders[index]!);
      if (folder.length === 0) {
        this.root.projectIndex = index;
        continue;
      }
      let node = this.root;
      let start = 0;
      while (start <= folder.length) {
        const slash = folder.indexOf('/', start);
        const segment = slash === -1 ? folder.slice(start) : folder.slice(start, slash);
        if (segment.length > 0) {
          let next = node.children.get(segment);
          if (!next) {
            next = createTrieNode();
            node.children.set(segment, next);
          }
          node = next;
        }
        if (slash === -1) break;
        start = slash + 1;
      }
      node.projectIndex = index;
    }
  }

  /**
   * Returns the index of the deepest Rush project containing `repoRelativePath`,
   * or `-1` when the path sits outside every project folder.
   */
  match(repoRelativePath: string): number {
    const clean =
      repoRelativePath.includes('\\') || repoRelativePath.startsWith('./')
        ? normalizeRepoPath(repoRelativePath)
        : repoRelativePath;
    let node: TrieNode | undefined = this.root;
    let deepest = node.projectIndex;
    if (clean.length === 0) return deepest;

    let start = 0;
    while (start <= clean.length) {
      const slash = clean.indexOf('/', start);
      const segment = slash === -1 ? clean.slice(start) : clean.slice(start, slash);
      if (segment.length > 0) {
        node = node.children.get(segment);
        if (!node) return deepest;
        if (node.projectIndex >= 0) deepest = node.projectIndex;
      }
      if (slash === -1) break;
      start = slash + 1;
    }
    return deepest;
  }
}

export interface FileSystemReader {
  readTextIfExists(filePath: string): string | undefined;
  listDirIfExists(dirPath: string): readonly string[];
}

export const liveReader: FileSystemReader = {
  readTextIfExists(filePath: string): string | undefined {
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw error;
    }
  },
  listDirIfExists(dirPath: string): readonly string[] {
    try {
      return fs.readdirSync(dirPath);
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') return [];
      throw error;
    }
  },
};

/**
 * Discover rig inheritance edges (`<projectFolder>/config/rig.json`) pointing
 * to workspace rig packages. Even if a consumer omits or decouples the rig in
 * `package.json#devDependencies`, changing the rig marks its consumers impacted.
 */
export function discoverRigEdges(
  projects: readonly ProjectNodeInput[],
  byPackageName: ReadonlyMap<string, number>,
  reader: FileSystemReader = liveReader,
): RigEdge[] {
  const edges: RigEdge[] = [];
  for (const project of projects) {
    const rigFile = path.join(project.projectFolder, 'config', 'rig.json');
    const raw = reader.readTextIfExists(rigFile);
    if (raw === undefined) continue;
    let parsed: unknown;
    try {
      parsed = parseJsonc(raw);
    } catch (error) {
      throw new ImpactPluginError(
        `Invalid JSONC in ${rigFile}: ${error instanceof Error ? error.message : String(error)}`,
        ExitCode.Usage,
      );
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ImpactPluginError(`${rigFile} must hold a JSON object.`, ExitCode.Usage);
    }
    const obj = parsed as Record<string, unknown>;
    const rigPackageName = obj['rigPackageName'];
    if (typeof rigPackageName !== 'string' || rigPackageName.trim().length === 0) {
      throw new ImpactPluginError(
        `${rigFile}: "rigPackageName" must be a non-empty string.`,
        ExitCode.Usage,
      );
    }
    const rigProfile =
      typeof obj['rigProfile'] === 'string' && obj['rigProfile'].length > 0
        ? obj['rigProfile']
        : 'default';
    if (rigPackageName !== project.packageName && byPackageName.has(rigPackageName)) {
      edges.push({
        consumerPackageName: project.packageName,
        rigPackageName,
        rigProfile,
      });
    }
  }
  edges.sort(
    (a, b) =>
      compareOrdinal(a.consumerPackageName, b.consumerPackageName) ||
      compareOrdinal(a.rigPackageName, b.rigPackageName),
  );
  return edges;
}

/** True when `repoRelativePath` is `common/config/rush/deploy.json` or `deploy-*.json`. */
export function isDeployScenarioConfigPath(repoRelativePath: string): boolean {
  const clean = normalizeRepoPath(repoRelativePath);
  if (!clean.startsWith('common/config/rush/')) return false;
  const base = clean.slice('common/config/rush/'.length);
  if (base.includes('/')) return false;
  return base === 'deploy.json' || /^deploy-[a-z0-9-]+\.json$/i.test(base);
}

/**
 * Discover `common/config/rush/deploy.json` ("default") and `deploy-*.json`
 * scenarios, matching `rush-sbom-plugin`'s naming policy (`default--explicit`
 * when both `deploy.json` and `deploy-default.json` exist).
 */
export function discoverDeployScenarios(
  rushJsonFolder: string,
  commonRushConfigFolder?: string,
  reader: FileSystemReader = liveReader,
): DeployScenarioSpec[] {
  const configDir = commonRushConfigFolder ?? path.join(rushJsonFolder, 'common', 'config', 'rush');
  const entries = [...reader.listDirIfExists(configDir)].toSorted(compareOrdinal);
  const hasBareDefault = entries.includes('deploy.json');
  const scenarios: DeployScenarioSpec[] = [];

  for (const entry of entries) {
    let configName: string | undefined;
    if (entry === 'deploy.json') configName = 'default';
    else if (/^deploy-[a-z0-9-]+\.json$/i.test(entry)) {
      configName = entry.slice('deploy-'.length, -'.json'.length);
    }
    if (!configName) continue;

    const fullPath = path.join(configDir, entry);
    const raw = reader.readTextIfExists(fullPath);
    if (raw === undefined) continue;

    let parsed: unknown;
    try {
      parsed = parseJsonc(raw);
    } catch (error) {
      throw new ImpactPluginError(
        `Invalid JSONC in ${fullPath}: ${error instanceof Error ? error.message : String(error)}`,
        ExitCode.Usage,
      );
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ImpactPluginError(`${fullPath} must hold a JSON object.`, ExitCode.Usage);
    }
    const obj = parsed as Record<string, unknown>;
    const rawNames = obj['deploymentProjectNames'];
    if (
      !Array.isArray(rawNames) ||
      rawNames.length === 0 ||
      rawNames.some((item) => typeof item !== 'string' || item.length === 0)
    ) {
      throw new ImpactPluginError(
        `${fullPath}: "deploymentProjectNames" must be a non-empty array of package names.`,
        ExitCode.Usage,
      );
    }
    const deploymentProjectNames = [...new Set(rawNames as string[])].toSorted(compareOrdinal);

    const additional = new Set<string>();
    if (Array.isArray(obj['projectSettings'])) {
      for (const setting of obj['projectSettings']) {
        if (typeof setting !== 'object' || setting === null) continue;
        const inc = (setting as Record<string, unknown>)['additionalDependenciesToInclude'];
        if (Array.isArray(inc)) {
          for (const dep of inc) {
            if (typeof dep === 'string' && dep.length > 0) additional.add(dep);
          }
        }
      }
    }

    const name =
      entry === 'deploy-default.json' && hasBareDefault ? 'default--explicit' : configName;
    const relFromRoot = normalizeRepoPath(path.relative(rushJsonFolder, fullPath));
    scenarios.push({
      name,
      configRelativePath: relFromRoot,
      deploymentProjectNames,
      additionalProjectNames: [...additional].toSorted(compareOrdinal),
    });
  }

  scenarios.sort((a, b) => compareOrdinal(a.name, b.name));
  return scenarios;
}

export interface IndexedProject {
  readonly id: number;
  readonly packageName: string;
  readonly projectRelativeFolder: string;
  readonly projectFolder: string;
  readonly tags: ReadonlySet<string>;
  readonly source: ProjectNodeInput;
}

export interface ImpactGraph {
  readonly rushJsonFolder: string;
  readonly commonRushConfigFolder?: string;
  readonly projects: readonly IndexedProject[];
  readonly byPackageName: ReadonlyMap<string, number>;
  readonly prefixMatcher: ProjectPrefixMatcher;
  /** Integer adjacency list: `dependenciesOf[u]` = direct upstream dependencies (and rigs) of `u`. */
  readonly dependenciesOf: readonly Int32Array[];
  /** Integer adjacency list: `dependentsOf[u]` = direct downstream consumers (and rig consumers) of `u`. */
  readonly dependentsOf: readonly Int32Array[];
  readonly rigEdges: readonly RigEdge[];
}

export function buildImpactGraph(
  rushConfig: RushConfigurationInput,
  reader: FileSystemReader = liveReader,
): ImpactGraph {
  const sortedInputs = [...rushConfig.projects].toSorted((a, b) =>
    compareOrdinal(a.packageName, b.packageName),
  );
  const count = sortedInputs.length;
  const byPackageName = new Map<string, number>();
  const projects: IndexedProject[] = [];
  const folders: string[] = [];

  for (let id = 0; id < count; id++) {
    const input = sortedInputs[id]!;
    const relFolder = normalizeRepoPath(input.projectRelativeFolder);
    byPackageName.set(input.packageName, id);
    folders.push(relFolder);
    projects.push({
      id,
      packageName: input.packageName,
      projectRelativeFolder: relFolder,
      projectFolder: input.projectFolder,
      tags: input.tags instanceof Set ? input.tags : new Set(input.tags ?? []),
      source: input,
    });
  }

  const depSets = Array.from({ length: count }, () => new Set<number>());
  const consumerSets = Array.from({ length: count }, () => new Set<number>());

  for (let id = 0; id < count; id++) {
    const input = sortedInputs[id]!;
    for (const dep of input.dependencyProjects ?? []) {
      const depId = byPackageName.get(dep.packageName);
      if (depId !== undefined && depId !== id) {
        depSets[id]!.add(depId);
        consumerSets[depId]!.add(id);
      }
    }
    for (const consumer of input.consumingProjects ?? []) {
      const consumerId = byPackageName.get(consumer.packageName);
      if (consumerId !== undefined && consumerId !== id) {
        consumerSets[id]!.add(consumerId);
        depSets[consumerId]!.add(id);
      }
    }
  }

  const rigEdges = discoverRigEdges(sortedInputs, byPackageName, reader);
  for (const edge of rigEdges) {
    const consumerId = byPackageName.get(edge.consumerPackageName);
    const rigId = byPackageName.get(edge.rigPackageName);
    if (consumerId !== undefined && rigId !== undefined && consumerId !== rigId) {
      depSets[consumerId]!.add(rigId);
      consumerSets[rigId]!.add(consumerId);
    }
  }

  const dependenciesOf = depSets.map((set) => Int32Array.from([...set].toSorted((a, b) => a - b)));
  const dependentsOf = consumerSets.map((set) =>
    Int32Array.from([...set].toSorted((a, b) => a - b)),
  );

  return {
    rushJsonFolder: rushConfig.rushJsonFolder,
    ...(rushConfig.commonRushConfigFolder === undefined
      ? {}
      : { commonRushConfigFolder: rushConfig.commonRushConfigFolder }),
    projects,
    byPackageName,
    prefixMatcher: new ProjectPrefixMatcher(folders),
    dependenciesOf,
    dependentsOf,
    rigEdges,
  };
}

/** Cursor-based BFS over integer adjacency lists with zero array shifts. */
function bfsReach(count: number, seeds: Uint8Array, adjacency: readonly Int32Array[]): Uint8Array {
  const visited = new Uint8Array(seeds);
  const queue = new Int32Array(count);
  let tail = 0;
  for (let id = 0; id < count; id++) {
    if (visited[id]) queue[tail++] = id;
  }
  for (let head = 0; head < tail; head++) {
    const current = queue[head]!;
    const neighbors = adjacency[current]!;
    for (let i = 0; i < neighbors.length; i++) {
      const next = neighbors[i]!;
      if (!visited[next]) {
        visited[next] = 1;
        queue[tail++] = next;
      }
    }
  }
  return visited;
}

export interface ComputeImpactInput {
  readonly scope: ImpactScopeSummary;
  readonly changedFiles: readonly string[];
  readonly closure: ClosureMode;
  readonly rootTriggers?: readonly string[];
  readonly ignoreGlobs?: readonly string[];
  readonly filterScripts?: readonly string[];
  readonly filterTags?: readonly string[];
  readonly filterCategories?: readonly string[];
  readonly includeDeployScenarios?: boolean;
  readonly deployScenarios?: readonly DeployScenarioSpec[];
  readonly reader?: FileSystemReader;
}

function projectHasAnyScript(project: IndexedProject, scripts: readonly string[]): boolean {
  const manifestScripts = project.source.packageJson?.scripts;
  if (!manifestScripts) return false;
  for (const name of scripts) {
    const body = manifestScripts[name];
    if (typeof body === 'string' && body.trim().length > 0) return true;
  }
  return false;
}

function projectHasAnyTag(project: IndexedProject, tags: readonly string[]): boolean {
  for (const tag of tags) {
    if (project.tags.has(tag)) return true;
  }
  return false;
}

function projectInAnyCategory(project: IndexedProject, prefixes: readonly string[]): boolean {
  const folder = project.projectRelativeFolder;
  for (const prefix of prefixes) {
    if (prefix.length === 0 || folder === prefix || folder.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export function computeImpact(graph: ImpactGraph, input: ComputeImpactInput): ImpactReport {
  const count = graph.projects.length;
  const usingCustomRootTriggers = input.rootTriggers !== undefined;
  const rootTriggerGlobs = input.rootTriggers ?? DEFAULT_ROOT_TRIGGERS;
  const isIgnored = compileGlobs(input.ignoreGlobs ?? []);
  const isRootTrigger = compileGlobs(rootTriggerGlobs);

  const directMask = new Uint8Array(count);
  const changedCounts = new Int32Array(count);
  const rootTriggerFiles: string[] = [];
  const unattributedFiles: string[] = [];
  const changedDeployConfigs = new Set<string>();
  let ignoredFileCount = 0;
  let effectiveChangedCount = 0;

  for (const rawFile of input.changedFiles) {
    const file = normalizeRepoPath(rawFile);
    if (file.length === 0) continue;
    if (isIgnored(file)) {
      ignoredFileCount++;
      continue;
    }
    effectiveChangedCount++;

    const deployConfig = isDeployScenarioConfigPath(file);
    if (deployConfig) changedDeployConfigs.add(file);

    // Default `common/config/rush/**` triggers repo-wide impact for lockfile/Rush settings,
    // while `deploy-*.json` edits stay scoped to their own deploy scenario unless the user
    // explicitly configured custom `rootTriggers` matching them.
    const triggersRoot = isRootTrigger(file) && (usingCustomRootTriggers || !deployConfig);
    if (triggersRoot) rootTriggerFiles.push(file);

    const projectId = graph.prefixMatcher.match(file);
    if (projectId >= 0) {
      directMask[projectId] = 1;
      changedCounts[projectId] = (changedCounts[projectId] ?? 0) + 1;
    } else if (!triggersRoot && !deployConfig) {
      unattributedFiles.push(file);
    }
  }

  rootTriggerFiles.sort(compareOrdinal);
  unattributedFiles.sort(compareOrdinal);

  const rootTriggered = rootTriggerFiles.length > 0;
  const directProjects: string[] = [];
  for (let id = 0; id < count; id++) {
    if (directMask[id]) directProjects.push(graph.projects[id]!.packageName);
  }

  let selectedMask: Uint8Array;
  let dependentsMask: Uint8Array | undefined;
  if (rootTriggered) {
    selectedMask = new Uint8Array(count).fill(1);
    dependentsMask = selectedMask;
  } else if (input.closure === 'direct') {
    selectedMask = directMask;
  } else if (input.closure === 'dependents') {
    dependentsMask = bfsReach(count, directMask, graph.dependentsOf);
    selectedMask = dependentsMask;
  } else if (input.closure === 'dependencies') {
    selectedMask = bfsReach(count, directMask, graph.dependenciesOf);
  } else {
    dependentsMask = bfsReach(count, directMask, graph.dependentsOf);
    const dependenciesMask = bfsReach(count, directMask, graph.dependenciesOf);
    selectedMask = new Uint8Array(count);
    for (let id = 0; id < count; id++) {
      if (dependentsMask[id] || dependenciesMask[id]) selectedMask[id] = 1;
    }
  }

  const filterScripts = [...new Set(input.filterScripts ?? [])].toSorted(compareOrdinal);
  const filterTags = [...new Set(input.filterTags ?? [])].toSorted(compareOrdinal);
  const filterCategories = [
    ...new Set((input.filterCategories ?? []).map(normalizeRepoPath).filter((p) => p.length > 0)),
  ].toSorted(compareOrdinal);
  const hasFilters =
    filterScripts.length > 0 || filterTags.length > 0 || filterCategories.length > 0;

  const passesFilters = (project: IndexedProject): boolean => {
    if (filterCategories.length > 0 && !projectInAnyCategory(project, filterCategories)) {
      return false;
    }
    if (filterTags.length > 0 && !projectHasAnyTag(project, filterTags)) {
      return false;
    }
    if (filterScripts.length > 0 && !projectHasAnyScript(project, filterScripts)) {
      return false;
    }
    return true;
  };

  const impactedProjects: ImpactedProject[] = [];
  const packageNames: string[] = [];
  const projectFolders: string[] = [];

  for (let id = 0; id < count; id++) {
    if (!selectedMask[id]) continue;
    const project = graph.projects[id]!;
    if (hasFilters && !passesFilters(project)) continue;
    impactedProjects.push({
      packageName: project.packageName,
      projectFolder: project.projectRelativeFolder,
      direct: directMask[id] === 1,
      changedFileCount: changedCounts[id] ?? 0,
    });
    packageNames.push(project.packageName);
    projectFolders.push(project.projectRelativeFolder);
  }

  let deployScenarios: ImpactedDeployScenario[] | undefined;
  if (input.includeDeployScenarios) {
    const specs =
      input.deployScenarios ??
      discoverDeployScenarios(graph.rushJsonFolder, graph.commonRushConfigFolder, input.reader);
    const fullDependents = dependentsMask ?? bfsReach(count, directMask, graph.dependentsOf);
    deployScenarios = [];

    for (const spec of specs) {
      const configChanged = changedDeployConfigs.has(spec.configRelativePath);
      const matchedProjectNames: string[] = [];
      const candidateNames = [
        ...new Set([...spec.deploymentProjectNames, ...spec.additionalProjectNames]),
      ].toSorted(compareOrdinal);

      for (const pkgName of candidateNames) {
        const id = graph.byPackageName.get(pkgName);
        if (id === undefined) continue;
        const project = graph.projects[id]!;
        if (hasFilters && !passesFilters(project)) continue;
        if (rootTriggered || configChanged || fullDependents[id]) {
          matchedProjectNames.push(pkgName);
        }
      }

      if (matchedProjectNames.length > 0 || (configChanged && !hasFilters)) {
        deployScenarios.push({
          name: spec.name,
          configRelativePath: spec.configRelativePath,
          deploymentProjectNames: spec.deploymentProjectNames,
          matchedProjectNames,
          configChanged,
        });
      }
    }
  }

  const filters: ImpactFiltersSummary = {
    scripts: filterScripts,
    tags: filterTags,
    categories: filterCategories,
  };

  return {
    scope: input.scope,
    closure: input.closure,
    filters,
    changedFileCount: effectiveChangedCount,
    ignoredFileCount,
    unattributedFiles,
    rootTriggered,
    rootTriggerFiles,
    rigEdges: graph.rigEdges,
    directProjects,
    impactedProjects,
    packageNames,
    projectFolders,
    ...(deployScenarios === undefined ? {} : { deployScenarios }),
  };
}
