import path from 'node:path';
import { checkCategories, PROJECT_PASS_CATEGORIES } from './categories.js';
import { DETAIL_TEMPLATES as T, formatDetail } from './detail.js';
import { FallowRushError } from './errors.js';
import { compareOrdinal } from './order.js';
import type {
  BaseRun,
  DegradedAnalysis,
  FallowCheckFinding,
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

/** Rules `findingsFromCheck` turns into attributed findings. Every other rule
 * in {@link checkCategories} is unsupported: counted and listed in
 * `monorepo.unsupported`, never silently dropped. */
export const MAPPED_CHECK_CATEGORIES: ReadonlySet<string> = new Set([
  'unused-file',
  'unused-export',
  'unused-type',
  'unused-class-member',
  'unresolved-import',
  'duplicate-export',
  'unused-dependency',
  'unused-dev-dependency',
  'unused-optional-dependency',
  'unlisted-dependency',
  'dev-dependency-in-production',
  'circular-dependency',
  'boundary-violation',
]);

let cachedKnownRules: ReadonlySet<string> | undefined;
function knownRuleSet(): ReadonlySet<string> {
  cachedKnownRules ??= new Set(checkCategories());
  return cachedKnownRules;
}

function findingsOfSection(check: FallowCheckSection): FallowCheckFinding[] {
  return Array.isArray(check.findings) ? check.findings : [];
}

/**
 * The accounting invariant: every finding fallow counted in `total_findings`
 * appears in `findings[]` under a rule the pinned engine's `rule-registry.json`
 * lists (and `summary.total_findings`, when present, agrees). If not, part of
 * the output is invisible to this plugin, and a report built from the rest
 * would pass a gate it should fail.
 */
function assertAccountable(check: FallowCheckSection, where: string): void {
  const known = knownRuleSet();
  const rows = findingsOfSection(check);
  let knownCount = 0;
  const unknownRules = new Map<string, number>();
  for (const row of rows) {
    const rule = typeof row?.rule === 'string' ? row.rule : '<missing-rule>';
    if (known.has(rule)) {
      knownCount += 1;
    } else {
      unknownRules.set(rule, (unknownRules.get(rule) ?? 0) + 1);
    }
  }
  const summaryTotal = check.summary?.total_findings;
  const summaryMismatch = typeof summaryTotal === 'number' && summaryTotal !== check.total_findings;
  if (
    knownCount === check.total_findings &&
    rows.length === check.total_findings &&
    unknownRules.size === 0 &&
    !summaryMismatch
  ) {
    return;
  }
  const strays = [...unknownRules.entries()].map(([rule, count]) => `${rule} (${count})`);
  const summaryNote = summaryMismatch
    ? `; summary.total_findings says ${String(summaryTotal)}`
    : '';
  throw new FallowRushError(
    'FALLOW_RUSH_ACCOUNTING_MISMATCH',
    `${where}: fallow counted ${String(check.total_findings)} finding(s), but its known rules hold ` +
      `${knownCount}${strays.length > 0 ? `; unknown rules in findings: ${strays.join(', ')}` : ''}${summaryNote}. ` +
      'A report built from what is readable would be incomplete, so none was written. ' +
      'Check that the installed fallow matches the version this plugin pins.',
  );
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function findingPath(finding: FallowCheckFinding): string {
  const details = finding.details ?? {};
  return normalizePath(stringField(details, 'path') ?? finding.location?.path ?? '');
}

/** Flatten fallow's v4 `findings[]` section into attributed findings. */
export function findingsFromCheck(
  check: FallowCheckSection,
  projects: RushProject[],
  source: Finding['source'],
): Finding[] {
  const index = getProjectPathIndex(projects);
  const findings: Finding[] = [];

  for (const entry of findingsOfSection(check)) {
    const details = entry.details ?? {};
    switch (entry.rule) {
      case 'unused-file': {
        const filePath = findingPath(entry);
        findings.push({
          type: 'unused-file',
          project: attributeWithIndex(filePath, index),
          path: filePath,
          detail: formatDetail(T['unused-file'][0], []),
          source,
        });
        break;
      }

      case 'unused-export': {
        const filePath = findingPath(entry);
        findings.push({
          type: 'unused-export',
          project: attributeWithIndex(filePath, index),
          path: filePath,
          detail: formatDetail(T['unused-export'][0], [stringField(details, 'export_name') ?? '']),
          source,
        });
        break;
      }

      case 'unused-type': {
        const filePath = findingPath(entry);
        findings.push({
          type: 'unused-type',
          project: attributeWithIndex(filePath, index),
          path: filePath,
          detail: formatDetail(T['unused-type'][0], [stringField(details, 'export_name') ?? '?']),
          source,
        });
        break;
      }

      case 'unused-class-member': {
        const filePath = findingPath(entry);
        const parentName = stringField(details, 'parent_name') ?? '';
        const memberName = stringField(details, 'member_name') ?? '';
        findings.push({
          type: 'unused-class-member',
          project: attributeWithIndex(filePath, index),
          path: filePath,
          detail: formatDetail(T['unused-class-member'][0], [`${parentName}.${memberName}`]),
          source,
        });
        break;
      }

      case 'unresolved-import': {
        const filePath = findingPath(entry);
        findings.push({
          type: 'unresolved-import',
          project: attributeWithIndex(filePath, index),
          path: filePath,
          detail: formatDetail(T['unresolved-import'][0], [
            stringField(details, 'specifier') ?? '',
          ]),
          source,
        });
        break;
      }

      case 'duplicate-export': {
        const rawLocations = Array.isArray(details.locations) ? details.locations : [];
        const files = rawLocations
          .map((loc) =>
            typeof loc === 'object' &&
            loc !== null &&
            typeof (loc as { path?: unknown }).path === 'string'
              ? normalizePath((loc as { path: string }).path)
              : undefined,
          )
          .filter((file): file is string => file !== undefined);
        if (files.length === 0) break;
        const involved = [
          ...new Set(files.map((file) => attributeWithIndex(file, index))),
        ].toSorted(compareOrdinal);
        const joinedPath = files.join(' ⇄ ');
        const detail = formatDetail(T['duplicate-export'][0], [
          stringField(details, 'export_name') ?? '',
          files.join(', '),
        ]);
        const crossProject = involved.length > 1 ? involved : undefined;
        for (const project of involved) {
          findings.push({
            type: 'duplicate-export',
            project,
            path: joinedPath,
            detail,
            source,
            ...(crossProject ? { crossProject } : {}),
          });
        }
        break;
      }

      case 'unused-dependency':
      case 'unused-dev-dependency':
      case 'unused-optional-dependency':
      case 'dev-dependency-in-production': {
        const filePath = findingPath(entry);
        findings.push({
          type: entry.rule,
          project: attributeWithIndex(filePath, index),
          path: filePath,
          detail: formatDetail(T[entry.rule][0], [stringField(details, 'package_name') ?? '']),
          source,
        });
        break;
      }

      case 'unlisted-dependency': {
        // fallow locates an unlisted dependency by where it is imported, not by
        // a manifest: attribute it to its first import site.
        const rawSites = Array.isArray(details.imported_from) ? details.imported_from : [];
        const sites = rawSites
          .map((site) =>
            typeof site === 'object' &&
            site !== null &&
            typeof (site as { path?: unknown }).path === 'string'
              ? normalizePath((site as { path: string }).path)
              : undefined,
          )
          .filter((file): file is string => file !== undefined);
        const first = sites[0] ?? '';
        const pkgName = stringField(details, 'package_name') ?? '';
        findings.push({
          type: 'unlisted-dependency',
          project: attributeWithIndex(first, index),
          path: first,
          detail:
            sites.length > 1
              ? formatDetail(T['unlisted-dependency'][1], [pkgName, sites.length])
              : formatDetail(T['unlisted-dependency'][0], [pkgName]),
          source,
        });
        break;
      }

      case 'circular-dependency': {
        const rawFiles = Array.isArray(details.files) ? details.files : [];
        const files = rawFiles.filter((f): f is string => typeof f === 'string').map(normalizePath);
        if (files.length === 0) break;
        const involved = [...new Set(files.map((f) => attributeWithIndex(f, index)))].toSorted(
          compareOrdinal,
        );
        const joinedPath = files.join(' ⇄ ');
        const detail = formatDetail(
          T['circular-dependency'][details.is_cross_package === true ? 1 : 0],
          [files.join(' → ')],
        );
        const crossProject = involved.length > 1 ? involved : undefined;
        for (const project of involved) {
          findings.push({
            type: 'circular-dependency',
            project,
            path: joinedPath,
            detail,
            source,
            ...(crossProject ? { crossProject } : {}),
          });
        }
        break;
      }

      case 'boundary-violation': {
        const fromPath = normalizePath(
          stringField(details, 'from_path') ?? entry.location?.path ?? '',
        );
        const toPath = normalizePath(stringField(details, 'to_path') ?? '');
        findings.push({
          type: 'boundary-violation',
          project: attributeWithIndex(fromPath, index),
          path: fromPath,
          detail: formatDetail(T['boundary-violation'][0], [
            stringField(details, 'from_zone') ?? '',
            stringField(details, 'to_zone') ?? '',
            stringField(details, 'import_specifier') ?? '',
            toPath,
          ]),
          source,
        });
        break;
      }

      default:
        break;
    }
  }

  return findings;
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
  /** Combined output of the monorepo-aware root pass (or a standalone check section). */
  rootPass: FallowCombinedOutput;
  /** Per-project `fallow dead-code` outputs, keyed by Rush package name. Only
   * the dependency rules are taken from them. */
  projectPasses: ReadonlyMap<string, FallowDeadCodeOutput>;
  /** Repo-relative paths of the files the root pass discovers (`fallow project
   * info --files` at the root), which honour the root config's ignores. When
   * given, a project-pass use site outside this set is out of scope. Needed
   * only when {@link projectPassNeedsRootFiles} is true for some pass;
   * without it every use site is kept. */
  rootFiles?: ReadonlySet<string>;
  /** Set for an introduced-only run: every pass is a `fallow audit` against
   * `mergeBase`, each finding carries `details.introduced`, and only introduced
   * findings become rollup findings. The others are counted as inherited. */
  base?: BaseRun | null;
  /** Rush package names whose package.json declares no dependency of any kind. pnpm creates no
   * node_modules for such a project, so fallow's `node-modules-missing` there is expected. */
  projectsWithoutDependencies?: ReadonlySet<string>;
}

/**
 * Count an audit pass's findings the change introduced and the ones the base
 * already had. A finding without a boolean `details.introduced` cannot be told
 * apart from an inherited one, so the pass fails instead of guessing. fallow
 * omits the flag when it compares nothing against a base, for example under
 * `audit.gate: "all"`.
 */
export function introducedCounts(
  check: FallowCheckSection,
  where: string,
): { introduced: number; inherited: number } {
  let introduced = 0;
  let inherited = 0;
  for (const entry of findingsOfSection(check)) {
    const flag = (entry.details as { introduced?: unknown } | undefined)?.introduced;
    if (typeof flag !== 'boolean') {
      throw new FallowRushError(
        'FALLOW_RUSH_ENGINE_ERROR',
        `${where}: a "${entry.rule}" entry has no "introduced" flag, so it cannot be told apart ` +
          'from a finding the base already had. No report was written.',
      );
    }
    if (flag) introduced += 1;
    else inherited += 1;
  }
  return { introduced, inherited };
}

function isIntroduced(entry: FallowCheckFinding): boolean {
  return (entry.details as { introduced?: unknown } | undefined)?.introduced === true;
}

/** A project pass's own manifest, relative to the project folder. */
const OWN_MANIFEST = 'package.json';

/** Project-pass rules located by use sites (the details member holding them)
 * rather than by the declaring manifest in `details.path`. */
const SITE_LOCATED: Readonly<Record<string, string>> = {
  'unlisted-dependency': 'imported_from',
  'unlisted-binary': 'used_in',
};

function sitePath(site: unknown): string | undefined {
  const value = (site as { path?: unknown } | null)?.path;
  return typeof value === 'string' ? normalizePath(value) : undefined;
}

/** Whether a project pass has a use site outside its own manifest, so
 * {@link buildRollup} needs `rootFiles` to decide whether it is in scope. */
export function projectPassNeedsRootFiles(output: FallowDeadCodeOutput): boolean {
  return findingsOfSection(output).some((entry) => {
    const member = SITE_LOCATED[entry.rule];
    if (member === undefined) return false;
    const sites = (entry.details ?? {})[member];
    return Array.isArray(sites) && sites.some((site) => sitePath(site) !== OWN_MANIFEST);
  });
}

/**
 * Root-config fidelity for one project-pass finding. fallow, run from a
 * project folder, reads the root config but matches its root-relative path
 * globs against project-relative paths, so `ignorePatterns` stop matching. A
 * finding is kept only where the root pass would see it: declared in the
 * project's own package.json (not a nested one), or used in a file the root
 * pass discovers. Returns the finding (with out-of-scope sites removed), or
 * undefined when nothing of it is in scope. Malformed entries are kept.
 */
function inProjectScope(
  entry: FallowCheckFinding,
  fileInScope: (projectRelative: string) => boolean,
): FallowCheckFinding | undefined {
  const details = entry.details ?? {};
  const member = SITE_LOCATED[entry.rule];
  if (member === undefined) {
    const manifest = sitePath(details) ?? sitePath(entry.location);
    return manifest === undefined || manifest === OWN_MANIFEST ? entry : undefined;
  }
  const sites = details[member];
  if (!Array.isArray(sites)) return entry;
  const kept = sites.filter((site) => {
    const where = sitePath(site);
    return where === undefined || where === OWN_MANIFEST || fileInScope(where);
  });
  return kept.length > 0 ? { ...entry, details: { ...details, [member]: kept } } : undefined;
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

/** Merge root `dead_code` and `architecture` sections after checking each present section's accounting. */
function rootCheckOf(rootPass: FallowCombinedOutput): FallowCheckSection {
  const deadCode = rootPass.dead_code ?? undefined;
  const architecture = rootPass.architecture ?? undefined;
  if (deadCode === undefined && architecture === undefined) {
    return rootPass as unknown as FallowCheckSection;
  }
  if (deadCode !== undefined) assertAccountable(deadCode, 'root pass');
  if (architecture !== undefined) assertAccountable(architecture, 'root pass (architecture)');
  if (architecture === undefined || architecture.findings.length === 0) {
    const total = (deadCode?.total_findings ?? 0) + (architecture?.total_findings ?? 0);
    return deadCode !== undefined && total === deadCode.total_findings
      ? deadCode
      : { total_findings: total, findings: deadCode?.findings ?? [] };
  }
  if (deadCode === undefined || deadCode.findings.length === 0) {
    const total = (deadCode?.total_findings ?? 0) + architecture.total_findings;
    return total === architecture.total_findings
      ? architecture
      : { total_findings: total, findings: architecture.findings };
  }
  return {
    total_findings: deadCode.total_findings + architecture.total_findings,
    findings: [...deadCode.findings, ...architecture.findings],
  };
}

/** Root pass: every rule is mapped or unsupported (or, introduced-only,
 * inherited). Returns the check section to map. */
function accountRootPass(
  rootCheck: FallowCheckSection,
  unsupported: Map<string, number>,
  introducedOnly: boolean,
): { check: FallowCheckSection; accounting: PassAccounting } {
  assertAccountable(rootCheck, 'root pass');
  if (introducedOnly) introducedCounts(rootCheck, 'root pass');
  const accounting = emptyAccounting(rootCheck.total_findings);
  const kept: FallowCheckFinding[] = [];
  for (const entry of findingsOfSection(rootCheck)) {
    if (introducedOnly && !isIntroduced(entry)) {
      accounting.inherited += 1;
      continue;
    }
    if (MAPPED_CHECK_CATEGORIES.has(entry.rule)) {
      accounting.mapped += 1;
      kept.push(entry);
    } else {
      accounting.unsupported += 1;
      addCount(unsupported, entry.rule, 1);
    }
  }
  return {
    check: { total_findings: kept.length, findings: kept },
    accounting,
  };
}

/** Project pass: keep the in-scope dependency findings; everything else is
 * excluded (and counted), and introduced-only, an in-scope finding the base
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
  const accounting = emptyAccounting(output.total_findings);
  const kept: FallowCheckFinding[] = [];
  for (const entry of findingsOfSection(output)) {
    if (!PROJECT_PASS_CATEGORIES.has(entry.rule)) {
      // Reachability or architecture: the root pass reports it with the monorepo view.
      accounting.excluded += 1;
      continue;
    }
    const scoped = inProjectScope(entry, fileInScope);
    if (scoped === undefined) {
      accounting.excluded += 1;
      continue;
    }
    if (introducedOnly && !isIntroduced(scoped)) {
      accounting.inherited += 1;
      continue;
    }
    if (MAPPED_CHECK_CATEGORIES.has(scoped.rule)) {
      accounting.mapped += 1;
      kept.push(scoped);
    } else {
      accounting.unsupported += 1;
      addCount(unsupported, scoped.rule, 1);
    }
  }
  return {
    check: { total_findings: kept.length, findings: kept },
    accounting,
  };
}

/** fallow's diagnostics in one pass's document, wherever that document kind carries them: at
 * the top of a combined, dead-code, or audit document, or inside its `dead_code` / `architecture` sections. */
function diagnosticsOf(document: {
  workspace_diagnostics?: WorkspaceDiagnosticEntry[];
  dead_code?: { workspace_diagnostics?: WorkspaceDiagnosticEntry[] } | null;
  architecture?: { workspace_diagnostics?: WorkspaceDiagnosticEntry[] } | null;
}): WorkspaceDiagnosticEntry[] {
  return [
    ...(document.workspace_diagnostics ?? []),
    ...(document.dead_code?.workspace_diagnostics ?? []),
    ...(document.architecture?.workspace_diagnostics ?? []),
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
    rootCheckOf(input.rootPass),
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

  // fallow 4.0+ renamed `dupes` to `duplication`; aggregate corpus clone counts
  // live in `duplication.stats`. Whitelist the metrics that describe found
  // duplication (total_files/total_lines etc. are corpus size, not findings).
  const DUPE_METRICS = [
    'clone_groups',
    'clone_instances',
    'duplicated_lines',
    'duplicated_tokens',
    'duplication_percentage',
  ];
  const dupes: Record<string, number> = {};
  const stats = input.rootPass.duplication?.stats ?? {};
  for (const key of DUPE_METRICS) {
    const value = stats[key];
    if (typeof value === 'number' && value > 0) dupes[kebab(key)] = value;
  }

  // health.summary mixes finding metrics with config echoes (max_*_threshold),
  // by_rule maps, and strings (coverage_model) — keep only numeric metrics.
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
