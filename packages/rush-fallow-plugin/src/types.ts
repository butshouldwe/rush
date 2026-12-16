import type * as Fallow from 'fallow/types';

/** A Rush project as declared in rush.json. */
export interface RushProject {
  packageName: string;
  projectFolder: string;
}

export interface RushRepo {
  /** Absolute path to the folder containing rush.json. */
  rushJsonFolder: string;
  projects: RushProject[];
}

/** One attributed finding in the rollup. */
export interface Finding {
  /** fallow's snake_case category, kebab-cased and singular (e.g.
   * "unused-export", "unused-dev-dependency"). */
  type: string;
  /** Rush package name, "(rush)" for Rush plumbing, or "(repo)" for unattributed paths. */
  project: string;
  path: string;
  detail: string;
  /** Which pass produced it: the monorepo-aware root pass or the per-project dep-hygiene pass. */
  source: 'root-pass' | 'project-pass';
  /** Set when one finding spans several projects (e.g. a cross-package cycle). */
  crossProject?: string[];
}

export interface ProjectRollup {
  project: string;
  projectFolder: string;
  counts: Record<string, number>;
  findings: Finding[];
}

/**
 * How a pass's findings were handled, counted in fallow's own units (one
 * entry in a category array). The scan fails with
 * FALLOW_RUSH_ACCOUNTING_MISMATCH unless, for every pass,
 * `mapped + unsupported + excluded + inherited === total`, and `total` is
 * fallow's own `total_issues` for that pass.
 */
export interface PassAccounting {
  /** fallow's `total_issues`. */
  total: number;
  /** Turned into findings (including Rush plumbing and unattributed ones). */
  mapped: number;
  /** In a category this plugin does not map; listed in `monorepo.unsupported`. */
  unsupported: number;
  /** Deliberately not taken from this pass. Root pass: always 0. Project
   * pass: findings outside the project under the root config (another
   * manifest, or only in files the root config does not discover), and
   * reachability categories, which the root pass owns. */
  excluded: number;
  /** With `--base` only: findings fallow also found at the merge base, so the
   * change did not introduce them. Counted, never reported. Always 0 without
   * `--base`. */
  inherited: number;
}

/** The comparison an introduced-only run (`--base`) made. */
export interface BaseComparison {
  /** The ref given to `--base`, as typed. */
  ref: string;
  /** The commit fallow compared against: `git merge-base <ref> HEAD`. */
  mergeBase: string;
}

/**
 * What an introduced-only run found the change to touch, and where it ran project passes. Fallow
 * reports a project pass's findings only in the files the change touches, so a project whose folder
 * holds none of them has nothing to report and gets no pass.
 */
export interface BaseScope {
  /** How many files differ from the merge base: committed since it, staged, unstaged or untracked. */
  changedFiles: number;
  /** The selected projects whose folder holds a changed file, in rush.json order. Only these had a
   * project pass. */
  projectPasses: string[];
  /** Changed files in no Rush project's folder, Rush-root-relative and sorted (Rush plumbing under
   * `common/` included). The root pass checks them; no project pass does. */
  unclaimedFiles: string[];
}

/** An introduced-only run's comparison, and the project passes it ran. */
export interface BaseRun extends BaseComparison {
  scope: BaseScope;
}

export interface Rollup {
  generator: string;
  fallowVersion: string;
  generatedAt: string;
  gitSha: string;
  /** The `--changed-since` ref, which fallow applied: a run whose ref fallow
   * did not apply fails (FALLOW_RUSH_REF_NOT_APPLIED) and writes no report. */
  changedSince: string | null;
  /** Set by an introduced-only run (`--base`), else null. Every finding in
   * the rollup is then one that fallow did not find at `mergeBase`; the ones
   * it did are counted in `accounting.*.inherited`. Dupes and health are not
   * computed in this mode, and project passes run only where the change
   * touches a file (`base.scope`). */
  base: BaseRun | null;
  /** Project narrowing in effect (--project), or null for a full-repo run.
   * Consumers must treat a non-null value as a partial view. A narrowed run
   * computes neither duplication nor health. */
  projectsFilter: string[] | null;
  monorepo: {
    /** Distinct problems across attributed findings: a cross-project finding
     * (one cycle) appears in every involved project's rollup but counts once
     * here and in byType. With `base` set, introduced findings only. */
    totalFindings: number;
    byType: Record<string, number>;
    /** Duplication metrics from fallow's dupes.stats (monorepo-wide). Empty in a
     * narrowed run (projectsFilter set) and an introduced-only run (base set),
     * which do not compute duplication. */
    dupes: Record<string, number>;
    /** Numeric health metrics from fallow's health.summary (monorepo-wide;
     * config thresholds and strings dropped). Empty in a narrowed or an
     * introduced-only run, which do not compute health. */
    health: Record<string, number>;
    /** Nonempty Fallow categories this plugin does not yet map into attributed findings. */
    unsupported: Array<{ category: string; count: number }>;
    /** Findings in Rush plumbing (common/*) — reported, never attributed to a project. */
    rushPlumbing: Finding[];
    unattributed: Finding[];
    /** Per-pass accounting; project passes are summed. */
    accounting: { rootPass: PassAccounting; projectPasses: PassAccounting };
    /** fallow's diagnostics that say a pass's results are degraded (`degrades_analysis`),
     * root pass first. Absent when there are none. The root pass's `node-modules-missing` for
     * the Rush root is left out: Rush installs each project's dependencies in that project,
     * never at the root. */
    degraded?: DegradedAnalysis[];
  };
  projects: ProjectRollup[];
}

/** Pick the fields the plugin reads from one of fallow's shipped output types
 * (`fallow/types`, the pinned engine's own contract). `R` are required, `O`
 * optional. A field fallow renames or removes then fails typecheck on the
 * next pin bump instead of reading as `undefined` at run time. */
type Slice<T, R extends keyof T, O extends keyof T = never> = Pick<T, R> & Partial<Pick<T, O>>;

type SiteSlice = Slice<Fallow.ImportSite, 'path', 'line' | 'col'>;

export type UnusedFileEntry = Slice<Fallow.UnusedFileFinding, 'path'>;
export type UnusedExportEntry = Slice<Fallow.UnusedExportFinding, 'path' | 'export_name', 'line'>;
export type UnusedTypeEntry = Slice<Fallow.UnusedTypeFinding, 'path', 'export_name' | 'line'>;
export type UnusedClassMemberEntry = Slice<
  Fallow.UnusedClassMemberFinding,
  'path' | 'parent_name' | 'member_name',
  'kind' | 'line' | 'col'
>;
export type UnresolvedImportEntry = Slice<
  Fallow.UnresolvedImportFinding,
  'path' | 'specifier',
  'line' | 'col' | 'specifier_col'
>;
export type DuplicateExportEntry = Pick<Fallow.DuplicateExportFinding, 'export_name'> & {
  locations: Array<Slice<Fallow.DuplicateLocation, 'path', 'line' | 'col'>>;
};
/** `path` is the declaring package.json, relative to the analysed root. */
export type UnusedDependencyEntry = Slice<
  Fallow.UnusedDependencyFinding,
  'package_name' | 'path',
  'location' | 'line'
>;
export type UnusedDevDependencyEntry = Slice<
  Fallow.UnusedDevDependencyFinding,
  'package_name' | 'path',
  'location' | 'line'
>;
export type UnusedOptionalDependencyEntry = Slice<
  Fallow.UnusedOptionalDependencyFinding,
  'package_name' | 'path',
  'location' | 'line'
>;
/** No `path`: an unlisted dependency is located by its import sites. */
export type UnlistedDependencyEntry = Pick<Fallow.UnlistedDependencyFinding, 'package_name'> & {
  imported_from: SiteSlice[];
};
export type DevDependencyInProductionEntry = Slice<
  Fallow.DevDependencyInProductionFinding,
  'package_name' | 'path',
  'line'
>;
export type CircularDependencyEntry = Slice<
  Fallow.CircularDependencyFinding,
  'files',
  'is_cross_package'
>;
export type BoundaryViolationEntry = Slice<
  Fallow.BoundaryViolationFinding,
  'from_path' | 'to_path' | 'from_zone' | 'to_zone' | 'import_specifier',
  'line' | 'col'
>;

/**
 * The slice of fallow's dead-code section the plugin consumes (check
 * schema_version 13 as of fallow 3.57.0): the `check` member of the combined
 * output, or the whole `fallow dead-code` document. Every other category is
 * still counted (see categories.ts), just not mapped into findings.
 */
export interface FallowCheckSection {
  total_issues: Fallow.CheckOutput['total_issues'];
  summary?: Record<string, number>;
  unused_files?: Array<UnusedFileEntry | string>;
  unused_exports?: UnusedExportEntry[];
  unused_types?: UnusedTypeEntry[];
  unused_class_members?: UnusedClassMemberEntry[];
  unresolved_imports?: UnresolvedImportEntry[];
  duplicate_exports?: DuplicateExportEntry[];
  unused_dependencies?: UnusedDependencyEntry[];
  unused_dev_dependencies?: UnusedDevDependencyEntry[];
  unused_optional_dependencies?: UnusedOptionalDependencyEntry[];
  unlisted_dependencies?: UnlistedDependencyEntry[];
  dev_dependencies_in_production?: DevDependencyInProductionEntry[];
  circular_dependencies?: CircularDependencyEntry[];
  boundary_violations?: BoundaryViolationEntry[];
  /** In a `fallow audit` dead-code section, the section's own diagnostics. */
  workspace_diagnostics?: WorkspaceDiagnosticEntry[];
  [key: string]: unknown;
}

/** Envelope fields every fallow JSON document the plugin reads carries. */
export interface FallowEnvelope {
  kind?: string;
  schema_version?: number;
  version?: string;
  /** What fallow did with each request (e.g. `changed-since`). */
  request_outcomes?: Fallow.RequestOutcomes | null;
  /** Notes about the run; `degrades_analysis` marks the ones that say its results are degraded. */
  workspace_diagnostics?: WorkspaceDiagnosticEntry[];
}

export type WorkspaceDiagnosticEntry = Slice<
  Fallow.WorkspaceDiagnostic,
  'path' | 'kind' | 'message',
  'degrades_analysis'
>;

/** A fallow diagnostic that says a pass's results are degraded: incomplete, or open to misreporting. */
export interface DegradedAnalysis {
  /** The Rush package whose project pass reported it, or null for the root pass. */
  project: string | null;
  /** fallow's diagnostic kind, e.g. `node-modules-missing`. */
  kind: string;
  /** Repo-relative path the diagnostic is about. */
  path: string;
  /** fallow's own message, which ends with the next step. */
  message: string;
}

/** `fallow --format json` (kind "combined", schema_version 16 as of 3.57.0). */
export interface FallowCombinedOutput extends FallowEnvelope {
  check?: FallowCheckSection | null;
  /** Real shape through fallow 3.58.0: no `summary`; numbers live in `stats`
   * (see __fixtures__/fallow-3.58.0-combined.json). */
  dupes?: {
    clone_groups?: unknown[];
    clone_families?: unknown[];
    stats?: Record<string, unknown>;
    [key: string]: unknown;
  } | null;
  /** health.summary mixes numeric metrics, config threshold echoes, and
   * strings (e.g. coverage_model). */
  health?: { summary?: Record<string, unknown>; [key: string]: unknown } | null;
  [key: string]: unknown;
}

/** `fallow dead-code --format json` (kind "dead-code"): the check section's
 * fields at the top level. */
export type FallowDeadCodeOutput = FallowEnvelope & FallowCheckSection;

/**
 * `fallow audit --format json` (kind "audit", schema_version 15 as of
 * 3.57.0): the slice an introduced-only run reads. Each entry in `dead_code`
 * carries `introduced` (true when the base did not report it).
 */
export interface FallowAuditOutput extends FallowEnvelope {
  changed_files_count: Fallow.AuditOutput['changed_files_count'];
  base_ref: Fallow.AuditOutput['base_ref'];
  base_snapshot_skipped?: Fallow.AuditOutput['base_snapshot_skipped'];
  summary: Slice<Fallow.AuditSummary, 'dead_code_issues', 'dead_code_skipped'>;
  attribution: Slice<
    Fallow.AuditAttribution,
    'gate' | 'dead_code_introduced' | 'dead_code_inherited'
  >;
  /** Absent when no file changed. */
  dead_code?: (FallowCheckSection & { schema_version?: number }) | null;
}

/** fallow's `--format json` failure document (no `kind`, `error: true`). */
export type FallowErrorOutput = Slice<
  Fallow.ErrorOutput,
  'error' | 'message',
  'exit_code' | 'code' | 'help'
>;
