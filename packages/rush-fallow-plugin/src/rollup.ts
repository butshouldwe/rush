import path from 'node:path';
import { checkCategories, PROJECT_PASS_CATEGORIES } from './categories.js';
import { DETAIL_TEMPLATES as T, formatDetail } from './detail.js';
import { FallowRushError } from './errors.js';
import { compareOrdinal } from './order.js';
import type {
  BaseRun,
  DegradedAnalysis,
  FallowCheckSection,
  FallowCombinedOutput,
  FallowDeadCodeOutput,
  Finding,
  PassAccounting,
  ProjectRollup,
  Rollup,
  RushProject,
  WorkspaceDiagnosticEntry,
} from './types.js';

export const RUSH_PLUMBING = '(rush)';
export const UNATTRIBUTED = '(repo)';

interface ProjectPathIndex {
  readonly byFolder: ReadonlyMap<string, string>;
  readonly minSegments: number;
  readonly maxSegments: number;
  readonly rootProject?: string;
}

const projectIndexCache = new WeakMap<readonly RushProject[], ProjectPathIndex>();

function normalizeFolder(folder: string): string {
  const posix = normalizePath(folder)
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
  return posix === '.' ? '' : posix;
}

function segmentCount(posix: string): number {
  if (posix === '') return 0;
  let count = 1;
  for (let i = 0; i < posix.length; i++) if (posix.charCodeAt(i) === 47) count += 1;
  return count;
}

function getProjectPathIndex(projects: readonly RushProject[]): ProjectPathIndex {
  const cached = projectIndexCache.get(projects);
  if (cached) return cached;
  // Sort descending by normalized folder length so nested projects resolve to their longest
  // matching prefix first, keeping registration order on exact ties.
  const entries = projects
    .map((project, order) => ({
      packageName: project.packageName,
      folder: normalizeFolder(project.projectFolder),
      order,
    }))
    .toSorted((a, b) => b.folder.length - a.folder.length || a.order - b.order);

  const byFolder = new Map<string, string>();
  let minSegments = Infinity;
  let maxSegments = 0;
  let rootProject: string | undefined;
  for (const entry of entries) {
    if (entry.folder === '') {
      rootProject ??= entry.packageName;
      continue;
    }
    if (!byFolder.has(entry.folder)) {
      byFolder.set(entry.folder, entry.packageName);
      const segs = segmentCount(entry.folder);
      if (segs < minSegments) minSegments = segs;
      if (segs > maxSegments) maxSegments = segs;
    }
  }
  const index: ProjectPathIndex = {
    byFolder,
    minSegments: minSegments === Infinity ? 1 : minSegments,
    maxSegments,
    ...(rootProject !== undefined ? { rootProject } : {}),
  };
  projectIndexCache.set(projects, index);
  return index;
}

function attributeWithIndex(filePath: string, index: ProjectPathIndex): string {
  const normalized = normalizePath(filePath).replace(/^(?:\.\/)+/, '');
  if (normalized === 'common' || normalized.startsWith('common/')) return RUSH_PLUMBING;
  if (normalized === '' || index.byFolder.size === 0) return index.rootProject ?? UNATTRIBUTED;

  const prefixEnds: number[] = [];
  let cursor = 0;
  while (prefixEnds.length < index.maxSegments && cursor <= normalized.length) {
    const slash = normalized.indexOf('/', cursor);
    if (slash === -1) {
      prefixEnds.push(normalized.length);
      break;
    }
    prefixEnds.push(slash);
    cursor = slash + 1;
  }

  for (let segs = prefixEnds.length; segs >= index.minSegments; segs--) {
    const match = index.byFolder.get(normalized.slice(0, prefixEnds[segs - 1]!));
    if (match !== undefined) return match;
  }
  return index.rootProject ?? UNATTRIBUTED;
}

/**
 * Attribute a repo-relative path to a Rush project by longest folder prefix.
 * Anything under common/ is Rush plumbing (generated scripts, autoinstallers,
 * the temp workspace fallow discovers as "rush-common") — reported, never
 * attributed to a project.
 */
export function attributePath(filePath: string, projects: readonly RushProject[]): string {
  return attributeWithIndex(filePath, getProjectPathIndex(projects));
}

function kebab(snake: string): string {
  return snake.replaceAll('_', '-');
}

/** Normalize separators once at ingestion so stored paths are always posix. */
function normalizePath(filePath: string): string {
  return filePath.includes('\\') ? filePath.replaceAll('\\', '/') : filePath;
}

/** Check categories `findingsFromCheck` turns into attributed findings.
 * Every other category in {@link checkCategories} is unsupported: counted
 * and listed in `monorepo.unsupported`, never silently dropped. */
export const MAPPED_CHECK_CATEGORIES: ReadonlySet<string> = new Set([
  'unused_files',
  'unused_exports',
  'unused_types',
  'unused_class_members',
  'unresolved_imports',
  'duplicate_exports',
  'unused_dependencies',
  'unused_dev_dependencies',
  'unused_optional_dependencies',
  'unlisted_dependencies',
  'dev_dependencies_in_production',
  'circular_dependencies',
  'boundary_violations',
]);

function entriesOf(check: FallowCheckSection, category: string): unknown[] {
  const entries = check[category];
  return Array.isArray(entries) ? entries : [];
}

/**
 * The accounting invariant: every finding fallow counted in `total_issues` is
 * an entry in one of the categories the pinned engine's registry lists. If
 * not, part of the output is invisible to this plugin, and a report built
 * from the rest would pass a gate it should fail.
 */
function assertAccountable(check: FallowCheckSection, where: string): void {
  const universe = checkCategories();
  const counted = universe.reduce((sum, category) => sum + entriesOf(check, category).length, 0);
  if (counted === check.total_issues) return;
  const known = new Set(universe);
  const strays = Object.entries(check)
    .filter(([key, value]) => Array.isArray(value) && value.length > 0 && !known.has(key))
    .map(([key, value]) => `${key} (${(value as unknown[]).length})`);
  throw new FallowRushError(
    'FALLOW_RUSH_ACCOUNTING_MISMATCH',
    `${where}: fallow counted ${String(check.total_issues)} finding(s), but its categories hold ` +
      `${counted}${strays.length > 0 ? `; other arrays in the output: ${strays.join(', ')}` : ''}. ` +
      'A report built from what is readable would be incomplete, so none was written. ' +
      'Check that the installed fallow matches the version this plugin pins.',
  );
}

/** Flatten fallow's check section into attributed findings. */
export function findingsFromCheck(
  check: FallowCheckSection,
  projects: RushProject[],
  source: Finding['source'],
): Finding[] {
  const findings: Finding[] = [];

  for (const entry of check.unused_files ?? []) {
    const filePath = normalizePath(typeof entry === 'string' ? entry : entry.path);
    findings.push({
      type: 'unused-file',
      project: attributePath(filePath, projects),
      path: filePath,
      detail: formatDetail(T['unused-file'][0], []),
      source,
    });
  }

  for (const entry of check.unused_exports ?? []) {
    findings.push({
      type: 'unused-export',
      project: attributePath(entry.path, projects),
      path: entry.path,
      detail: formatDetail(T['unused-export'][0], [entry.export_name]),
      source,
    });
  }

  for (const entry of check.unused_types ?? []) {
    findings.push({
      type: 'unused-type',
      project: attributePath(entry.path, projects),
      path: entry.path,
      detail: formatDetail(T['unused-type'][0], [entry.export_name ?? '?']),
      source,
    });
  }

  for (const entry of check.unused_class_members ?? []) {
    findings.push({
      type: 'unused-class-member',
      project: attributePath(entry.path, projects),
      path: entry.path,
      detail: formatDetail(T['unused-class-member'][0], [
        `${entry.parent_name}.${entry.member_name}`,
      ]),
      source,
    });
  }

  for (const entry of check.unresolved_imports ?? []) {
    findings.push({
      type: 'unresolved-import',
      project: attributePath(entry.path, projects),
      path: entry.path,
      detail: formatDetail(T['unresolved-import'][0], [entry.specifier]),
      source,
    });
  }

  for (const entry of check.duplicate_exports ?? []) {
    const files = entry.locations.map((location) => normalizePath(location.path));
    const involved = [...new Set(files.map((file) => attributePath(file, projects)))].toSorted(
      compareOrdinal,
    );
    for (const project of involved) {
      findings.push({
        type: 'duplicate-export',
        project,
        path: files.join(' ⇄ '),
        detail: formatDetail(T['duplicate-export'][0], [entry.export_name, files.join(', ')]),
        source,
        crossProject: involved.length > 1 ? involved : undefined,
      });
    }
  }

  const declared = [
    ['unused-dependency', check.unused_dependencies],
    ['unused-dev-dependency', check.unused_dev_dependencies],
    ['unused-optional-dependency', check.unused_optional_dependencies],
  ] as const;
  for (const [type, entries] of declared) {
    for (const entry of entries ?? []) {
      findings.push({
        type,
        project: attributePath(entry.path, projects),
        path: entry.path,
        detail: formatDetail(T[type][0], [entry.package_name]),
        source,
      });
    }
  }

  for (const entry of check.unlisted_dependencies ?? []) {
    // fallow locates an unlisted dependency by where it is imported, not by
    // a manifest: attribute it to its first import site.
    const sites = (entry.imported_from ?? []).map((site) => normalizePath(site.path));
    const first = sites[0] ?? '';
    findings.push({
      type: 'unlisted-dependency',
      project: attributePath(first, projects),
      path: first,
      detail:
        sites.length > 1
          ? formatDetail(T['unlisted-dependency'][1], [entry.package_name, sites.length])
          : formatDetail(T['unlisted-dependency'][0], [entry.package_name]),
      source,
    });
  }

  for (const entry of check.dev_dependencies_in_production ?? []) {
    findings.push({
      type: 'dev-dependency-in-production',
      project: attributePath(entry.path, projects),
      path: entry.path,
      detail: formatDetail(T['dev-dependency-in-production'][0], [entry.package_name]),
      source,
    });
  }

  for (const cycle of check.circular_dependencies ?? []) {
    const files = (cycle.files ?? []).map(normalizePath);
    const involved = [...new Set(files.map((f) => attributePath(f, projects)))].toSorted(
      compareOrdinal,
    );
    for (const project of involved) {
      findings.push({
        type: 'circular-dependency',
        project,
        path: files.join(' ⇄ '),
        detail: formatDetail(T['circular-dependency'][cycle.is_cross_package ? 1 : 0], [
          files.join(' → '),
        ]),
        source,
        crossProject: involved.length > 1 ? involved : undefined,
      });
    }
  }

  for (const entry of check.boundary_violations ?? []) {
    findings.push({
      type: 'boundary-violation',
      project: attributePath(entry.from_path, projects),
      path: entry.from_path,
      detail: formatDetail(T['boundary-violation'][0], [
        entry.from_zone,
        entry.to_zone,
        entry.import_specifier,
        normalizePath(entry.to_path),
      ]),
      source,
    });
  }

  return findings.map((f) => ({ ...f, path: normalizePath(f.path) }));
}

/**
 * Aggregate counts of DISTINCT problems: a cross-project finding (e.g. one
 * cycle) appears in every involved project's rollup but adds one to
 * totalFindings/byType. Identity for the fan-out copies is type+path.
 */
export function aggregateFindings(findings: Finding[]): {
  totalFindings: number;
  byType: Record<string, number>;
} {
  const byType: Record<string, number> = {};
  const seenCrossProject = new Set<string>();
  let totalFindings = 0;
  for (const finding of findings) {
    if (finding.crossProject) {
      const key = `${finding.type}|${finding.path}`;
      if (seenCrossProject.has(key)) continue;
      seenCrossProject.add(key);
    }
    totalFindings += 1;
    byType[finding.type] = (byType[finding.type] ?? 0) + 1;
  }
  return { totalFindings, byType };
}

export interface BuildRollupInput {
  fallowVersion: string;
  gitSha: string;
  changedSince: string | null;
  /** Project narrowing in effect (--project), or null for a full-repo run. */
  projectsFilter: string[] | null;
  projects: RushProject[];
  /** Combined output of the monorepo-aware root pass. */
  rootPass: FallowCombinedOutput;
  /** Per-project `fallow dead-code` outputs, keyed by Rush package name. Only
   * the dependency categories are taken from them. */
  projectPasses: ReadonlyMap<string, FallowDeadCodeOutput>;
  /** Repo-relative paths of the files the root pass discovers (`fallow list
   * --files` at the root), which honour the root config's ignores. When
   * given, a project-pass use site outside this set is out of scope. Needed
   * only when {@link projectPassNeedsRootFiles} is true for some pass;
   * without it every use site is kept. */
  rootFiles?: ReadonlySet<string>;
  /** Set for an introduced-only run: every pass is a `fallow audit` against
   * `mergeBase`, each entry carries `introduced`, and only introduced entries
   * become findings. The others are counted as inherited. */
  base?: BaseRun | null;
  /** Rush package names whose package.json declares no dependency of any kind. pnpm creates no
   * node_modules for such a project, so fallow's `node-modules-missing` there is expected. */
  projectsWithoutDependencies?: ReadonlySet<string>;
}

/**
 * Count an audit pass's entries the change introduced and the ones the base
 * already had, over every registry category. An entry without a boolean
 * `introduced` cannot be told apart from an inherited one, so the pass
 * fails instead of guessing. fallow omits the flag when it compares nothing
 * against a base, for example under `audit.gate: "all"`.
 */
export function introducedCounts(
  check: FallowCheckSection,
  where: string,
): { introduced: number; inherited: number } {
  let introduced = 0;
  let inherited = 0;
  for (const category of checkCategories()) {
    for (const entry of entriesOf(check, category)) {
      const flag = (entry as { introduced?: unknown } | null)?.introduced;
      if (typeof flag !== 'boolean') {
        throw new FallowRushError(
          'FALLOW_RUSH_ENGINE_ERROR',
          `${where}: a "${category}" entry has no "introduced" flag, so it cannot be told apart ` +
            'from a finding the base already had. No report was written.',
        );
      }
      if (flag) introduced += 1;
      else inherited += 1;
    }
  }
  return { introduced, inherited };
}

function isIntroduced(entry: unknown): boolean {
  return (entry as { introduced?: unknown } | null)?.introduced === true;
}

/** A project pass's own manifest, relative to the project folder. */
const OWN_MANIFEST = 'package.json';

/** Project-pass categories located by use sites (the member holding them)
 * rather than by the declaring manifest in `path`. */
const SITE_LOCATED: Readonly<Record<string, string>> = {
  unlisted_dependencies: 'imported_from',
  unlisted_binaries: 'used_in',
};

function sitePath(site: unknown): string | undefined {
  const value = (site as { path?: unknown } | null)?.path;
  return typeof value === 'string' ? normalizePath(value) : undefined;
}

/** Whether a project pass has a use site outside its own manifest, so
 * {@link buildRollup} needs `rootFiles` to decide whether it is in scope. */
export function projectPassNeedsRootFiles(output: FallowDeadCodeOutput): boolean {
  return Object.entries(SITE_LOCATED).some(([category, member]) =>
    entriesOf(output, category).some((entry) => {
      const sites = (entry as Record<string, unknown>)[member];
      return Array.isArray(sites) && sites.some((site) => sitePath(site) !== OWN_MANIFEST);
    }),
  );
}

/**
 * Root-config fidelity for one project-pass entry. fallow, run from a project
 * folder, reads the root config but matches its root-relative path globs
 * against project-relative paths, so `ignorePatterns` stop matching. An entry
 * is kept only where the root pass would see it: declared in the project's
 * own package.json (not a nested one), or used in a file the root pass
 * discovers. Returns the entry (with out-of-scope sites removed), or
 * undefined when nothing of it is in scope. Malformed entries are kept.
 */
function inProjectScope(
  category: string,
  entry: unknown,
  fileInScope: (projectRelative: string) => boolean,
): unknown {
  const member = SITE_LOCATED[category];
  if (member === undefined) {
    const manifest = sitePath(entry);
    return manifest === undefined || manifest === OWN_MANIFEST ? entry : undefined;
  }
  const sites = (entry as Record<string, unknown>)[member];
  if (!Array.isArray(sites)) return entry;
  const kept = sites.filter((site) => {
    const where = sitePath(site);
    return where === undefined || where === OWN_MANIFEST || fileInScope(where);
  });
  return kept.length > 0 ? { ...(entry as object), [member]: kept } : undefined;
}

function emptyAccounting(total = 0): PassAccounting {
  return { total, mapped: 0, unsupported: 0, excluded: 0, inherited: 0 };
}

function addAccounting(into: PassAccounting, pass: PassAccounting): void {
  into.total += pass.total;
  into.mapped += pass.mapped;
  into.unsupported += pass.unsupported;
  into.excluded += pass.excluded;
  into.inherited += pass.inherited;
}

function addCount(counts: Map<string, number>, category: string, count: number): void {
  if (count > 0) counts.set(category, (counts.get(category) ?? 0) + count);
}

/**
 * Sort `entries` into what the pass reports: all of them, or for an
 * introduced-only run the introduced ones, with the rest counted as
 * inherited. The entries have been checked by {@link introducedCounts}.
 */
function takeEntries(
  entries: unknown[],
  introducedOnly: boolean,
  accounting: PassAccounting,
): unknown[] {
  if (!introducedOnly) return entries;
  const taken = entries.filter(isIntroduced);
  accounting.inherited += entries.length - taken.length;
  return taken;
}

/** Root pass: every category is mapped or unsupported (or, introduced-only,
 * inherited). Returns the check section to map. */
function accountRootPass(
  rootCheck: FallowCheckSection,
  unsupported: Map<string, number>,
  introducedOnly: boolean,
): { check: FallowCheckSection; accounting: PassAccounting } {
  assertAccountable(rootCheck, 'root pass');
  if (introducedOnly) introducedCounts(rootCheck, 'root pass');
  const accounting = emptyAccounting(rootCheck.total_issues);
  const check: FallowCheckSection = { total_issues: rootCheck.total_issues };
  for (const category of checkCategories()) {
    const taken = takeEntries(entriesOf(rootCheck, category), introducedOnly, accounting);
    if (MAPPED_CHECK_CATEGORIES.has(category)) {
      accounting.mapped += taken.length;
      check[category] = taken;
    } else {
      accounting.unsupported += taken.length;
      addCount(unsupported, category, taken.length);
    }
  }
  return { check, accounting };
}

/** Project pass: keep the in-scope dependency entries; everything else is
 * excluded (and counted), and introduced-only, an in-scope entry the base
 * already had is inherited. Returns the check section to map. */
function accountProjectPass(
  output: FallowDeadCodeOutput,
  project: RushProject,
  rootFiles: ReadonlySet<string> | undefined,
  unsupported: Map<string, number>,
  introducedOnly: boolean,
): { check: FallowCheckSection; accounting: PassAccounting } {
  const where = `project pass for "${project.packageName}"`;
  assertAccountable(output, where);
  if (introducedOnly) introducedCounts(output, where);
  const folder = normalizePath(project.projectFolder);
  const fileInScope = (file: string): boolean =>
    rootFiles === undefined || rootFiles.has(path.posix.join(folder, file));
  const accounting = emptyAccounting(output.total_issues);
  const check: FallowCheckSection = { total_issues: output.total_issues };
  for (const category of checkCategories()) {
    const entries = entriesOf(output, category);
    if (entries.length === 0) continue;
    if (!PROJECT_PASS_CATEGORIES.has(category)) {
      // Reachability: the root pass reports it with the monorepo view.
      accounting.excluded += entries.length;
      continue;
    }
    const inScope = entries
      .map((entry) => inProjectScope(category, entry, fileInScope))
      .filter((entry) => entry !== undefined);
    accounting.excluded += entries.length - inScope.length;
    const taken = takeEntries(inScope, introducedOnly, accounting);
    if (MAPPED_CHECK_CATEGORIES.has(category)) {
      accounting.mapped += taken.length;
      check[category] = taken;
    } else {
      accounting.unsupported += taken.length;
      addCount(unsupported, category, taken.length);
    }
  }
  return { check, accounting };
}

/** fallow's diagnostics in one pass's document, wherever that document kind carries them: at
 * the top of a combined or dead-code document, in an audit's dead-code section. */
function diagnosticsOf(document: {
  workspace_diagnostics?: WorkspaceDiagnosticEntry[];
  check?: { workspace_diagnostics?: WorkspaceDiagnosticEntry[] } | null;
}): WorkspaceDiagnosticEntry[] {
  return [
    ...(document.workspace_diagnostics ?? []),
    ...(document.check?.workspace_diagnostics ?? []),
  ];
}

/**
 * Degrading kinds that touch nothing the rollup reports. A shallow clone leaves churn and hotspots
 * incomplete; the rollup has neither, and on one commit a full and a shallow clone give the same
 * findings, duplication and health summary. A kind fallow adds later is kept.
 */
const NOT_IN_ROLLUP: ReadonlySet<string> = new Set(['shallow-clone']);

/** fallow's diagnostic for a pass run where no node_modules was installed. */
function nodeModulesMissing(diagnostic: WorkspaceDiagnosticEntry): boolean {
  return diagnostic.kind === 'node-modules-missing' && diagnostic.path === 'node_modules';
}

/**
 * The diagnostics that say a pass's results are degraded, deduplicated and in order: the root
 * pass first, then each project pass. fallow marks them with `degrades_analysis` and asks
 * consumers to read that flag rather than list kinds, so a degrading kind added later is kept.
 */
export function degradedAnalyses(
  rootPass: FallowCombinedOutput,
  projectPasses: ReadonlyMap<string, FallowDeadCodeOutput>,
  projects: readonly RushProject[],
  projectsWithoutDependencies: ReadonlySet<string> = new Set(),
): DegradedAnalysis[] {
  const seen = new Set<string>();
  const out: DegradedAnalysis[] = [];
  const add = (entry: DegradedAnalysis): void => {
    const key = JSON.stringify([entry.project, entry.kind, entry.path]);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  };
  for (const diagnostic of diagnosticsOf(rootPass)) {
    // The Rush layout installs nothing at the root, so the root pass always reports this.
    if (diagnostic.degrades_analysis !== true || NOT_IN_ROLLUP.has(diagnostic.kind)) continue;
    if (nodeModulesMissing(diagnostic)) continue;
    add({
      project: null,
      kind: diagnostic.kind,
      path: diagnostic.path,
      message: diagnostic.message,
    });
  }
  const folderByProject = new Map(projects.map((p) => [p.packageName, p.projectFolder]));
  for (const [projectName, output] of projectPasses) {
    const folder = folderByProject.get(projectName) ?? '.';
    for (const diagnostic of diagnosticsOf(output)) {
      if (diagnostic.degrades_analysis !== true || NOT_IN_ROLLUP.has(diagnostic.kind)) continue;
      if (projectsWithoutDependencies.has(projectName) && nodeModulesMissing(diagnostic)) continue;
      // Paths from a per-project run are relative to the project folder.
      add({
        project: projectName,
        kind: diagnostic.kind,
        path: path.posix.join(folder, diagnostic.path),
        message: diagnostic.message,
      });
    }
  }
  return out.toSorted(
    (a, b) =>
      compareOrdinal(a.project ?? '', b.project ?? '') ||
      compareOrdinal(a.kind, b.kind) ||
      compareOrdinal(a.path, b.path),
  );
}

export function buildRollup(input: BuildRollupInput): Rollup {
  const base = input.base ?? null;
  const introducedOnly = base !== null;
  const unsupportedCounts = new Map<string, number>();
  const { check: rootCheck, accounting: rootAccounting } = accountRootPass(
    input.rootPass.check ?? (input.rootPass as unknown as FallowCheckSection),
    unsupportedCounts,
    introducedOnly,
  );
  const rootFindings = findingsFromCheck(rootCheck, input.projects, 'root-pass');

  const projectByName = new Map(input.projects.map((p) => [p.packageName, p]));
  const projectAccounting = emptyAccounting();
  const projectFindings: Finding[] = [];
  for (const [projectName, output] of input.projectPasses) {
    const project = projectByName.get(projectName);
    if (!project) {
      throw new Error(
        `project pass for "${projectName}", which is not a Rush project in this rollup`,
      );
    }
    const { check, accounting } = accountProjectPass(
      output,
      project,
      input.rootFiles,
      unsupportedCounts,
      introducedOnly,
    );
    addAccounting(projectAccounting, accounting);
    for (const finding of findingsFromCheck(check, [project], 'project-pass')) {
      // Paths from a per-project run are relative to the project folder.
      projectFindings.push({
        ...finding,
        project: projectName,
        path: finding.path
          ? path.posix.join(project.projectFolder, finding.path)
          : project.projectFolder,
      });
    }
  }

  const all = [...rootFindings, ...projectFindings].toSorted(
    (a, b) =>
      compareOrdinal(a.project, b.project) ||
      compareOrdinal(a.type, b.type) ||
      compareOrdinal(a.path, b.path),
  );

  const rushPlumbing: Finding[] = [];
  const unattributed: Finding[] = [];
  const attributed: Finding[] = [];
  const findingsByProject = new Map<string, Finding[]>();
  for (const finding of all) {
    if (finding.project === RUSH_PLUMBING) rushPlumbing.push(finding);
    else if (finding.project === UNATTRIBUTED) unattributed.push(finding);
    else {
      attributed.push(finding);
      const bucket = findingsByProject.get(finding.project);
      if (bucket) bucket.push(finding);
      else findingsByProject.set(finding.project, [finding]);
    }
  }

  const { totalFindings, byType } = aggregateFindings(attributed);
  const unsupported = [...unsupportedCounts]
    .map(([category, count]) => ({ category, count }))
    .toSorted((a, b) => compareOrdinal(a.category, b.category));

  const projectRollups: ProjectRollup[] = input.projects
    .map((project) => {
      const findings = findingsByProject.get(project.packageName) ?? [];
      const counts: Record<string, number> = {};
      for (const finding of findings) counts[finding.type] = (counts[finding.type] ?? 0) + 1;
      return {
        project: project.packageName,
        projectFolder: project.projectFolder,
        counts,
        findings,
      };
    })
    .toSorted((a, b) => compareOrdinal(a.project, b.project));

  // fallow's dupes section has no `summary` (confirmed unchanged through
  // 3.58.0); the numbers live in dupes.stats. Whitelist the metrics that
  // describe found duplication
  // (total_files/total_lines etc. are corpus size, not findings).
  const DUPE_METRICS = [
    'clone_groups',
    'clone_instances',
    'duplicated_lines',
    'duplicated_tokens',
    'duplication_percentage',
  ];
  const dupes: Record<string, number> = {};
  const stats = input.rootPass.dupes?.stats ?? {};
  for (const key of DUPE_METRICS) {
    const value = stats[key];
    if (typeof value === 'number' && value > 0) dupes[kebab(key)] = value;
  }

  // health.summary mixes finding metrics with config echoes (max_*_threshold)
  // and strings (coverage_model) — keep only the numeric metrics.
  const health: Record<string, number> = {};
  for (const [key, value] of Object.entries(input.rootPass.health?.summary ?? {})) {
    if (typeof value !== 'number' || value <= 0 || key.includes('threshold')) continue;
    health[kebab(key)] = value;
  }

  const degraded = degradedAnalyses(
    input.rootPass,
    input.projectPasses,
    input.projects,
    input.projectsWithoutDependencies,
  );

  return {
    generator: '@butshouldwe/rush-fallow-plugin',
    fallowVersion: input.fallowVersion,
    generatedAt: new Date().toISOString(),
    gitSha: input.gitSha,
    changedSince: input.changedSince,
    base,
    projectsFilter: input.projectsFilter,
    monorepo: {
      totalFindings,
      byType,
      dupes,
      health,
      unsupported,
      rushPlumbing,
      unattributed,
      accounting: { rootPass: rootAccounting, projectPasses: projectAccounting },
      ...(degraded.length > 0 ? { degraded } : {}),
    },
    projects: projectRollups,
  };
}
