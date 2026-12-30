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
  /** fallow's singular kebab-case rule code (e.g. "unused-export",
   * "unused-dev-dependency"). */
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
 * entry in `findings[]`). The scan fails with
 * FALLOW_RUSH_ACCOUNTING_MISMATCH unless, for every pass,
 * `mapped + unsupported + excluded + inherited === total`, and `total` is
 * fallow's own `total_findings` for that pass.
 */
export interface PassAccounting {
  /** fallow's `total_findings`. */
  total: number;
  /** Turned into findings (including Rush plumbing and unattributed ones). */
  mapped: number;
  /** In a rule this plugin does not map; listed in `monorepo.unsupported`. */
  unsupported: number;
  /** Deliberately not taken from this pass. Root pass: always 0. Project
   * pass: findings outside the project under the root config (another
   * manifest, or only in files the root config does not discover), and
   * reachability/architecture rules, which the root pass owns. */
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
   * it did are counted in `accounting.*.inherited`. Duplication and health are
   * not computed in this mode, and project passes run only where the change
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
    /** Duplication metrics from fallow's duplication.stats (monorepo-wide).
     * Empty in a narrowed run (projectsFilter set) and an introduced-only run
     * (base set), which do not compute duplication. */
    dupes: Record<string, number>;
    /** Numeric health metrics from fallow's health.summary (monorepo-wide;
     * config thresholds and strings dropped). Empty in a narrowed or an
     * introduced-only run, which do not compute health. */
    health: Record<string, number>;
    /** Nonempty Fallow rules this plugin does not yet map into attributed findings. */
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

export type UnusedFileEntry = Slice<Fallow.UnusedFileFindingDetails, 'path', 'introduced'>;
export type UnusedExportEntry = Slice<
  Fallow.UnusedExportFindingDetails,
  'path' | 'export_name',
  'line' | 'introduced'
>;
export type UnusedTypeEntry = Slice<
  Fallow.UnusedTypeFindingDetails,
  'path',
  'export_name' | 'line' | 'introduced'
>;
export type UnusedClassMemberEntry = Slice<
  Fallow.UnusedClassMemberFindingDetails,
  'path' | 'parent_name' | 'member_name',
  'kind' | 'line' | 'col' | 'introduced'
>;
export type UnresolvedImportEntry = Slice<
  Fallow.UnresolvedImportFindingDetails,
  'path' | 'specifier',
  'line' | 'col' | 'specifier_col' | 'introduced'
>;
export type DuplicateExportEntry = Pick<Fallow.DuplicateExportFindingDetails, 'export_name'> & {
  locations: Array<Slice<Fallow.DuplicateLocation, 'path', 'line' | 'col'>>;
  introduced?: boolean | null;
};
/** `path` is the declaring package.json, relative to the analysed root. */
export type UnusedDependencyEntry = Slice<
  Fallow.UnusedDependencyFindingDetails,
  'package_name' | 'path',
  'location' | 'line' | 'introduced'
>;
export type UnusedDevDependencyEntry = Slice<
  Fallow.UnusedDevDependencyFindingDetails,
  'package_name' | 'path',
  'location' | 'line' | 'introduced'
>;
export type UnusedOptionalDependencyEntry = Slice<
  Fallow.UnusedOptionalDependencyFindingDetails,
  'package_name' | 'path',
  'location' | 'line' | 'introduced'
>;
/** No `path`: an unlisted dependency is located by its import sites. */
export type UnlistedDependencyEntry = Pick<
  Fallow.UnlistedDependencyFindingDetails,
  'package_name'
> & {
  imported_from: SiteSlice[];
  introduced?: boolean | null;
};
export type UnlistedBinaryEntry = Pick<Fallow.UnlistedBinaryFindingDetails, 'binary_name'> & {
  used_in: SiteSlice[];
  introduced?: boolean | null;
};
export type DevDependencyInProductionEntry = Slice<
  Fallow.DevDependencyInProductionFindingDetails,
  'package_name' | 'path',
  'line' | 'introduced'
>;
export type CircularDependencyEntry = Slice<
  Fallow.CircularDependencyFindingDetails,
  'files',
  'is_cross_package' | 'introduced'
>;
export type BoundaryViolationEntry = Slice<
  Fallow.BoundaryViolationFindingDetails,
  'from_path' | 'to_path' | 'from_zone' | 'to_zone' | 'import_specifier',
  'line' | 'col' | 'introduced'
>;

export type FallowFindingLocation = Slice<Fallow.FindingLocation, 'path', 'line' | 'col'>;

/** One unified v4 finding row inside `dead_code.findings` or `architecture.findings`. */
export interface FallowCheckFinding {
  rule: string;
  finding_id?: string;
  severity?: Fallow.EffectiveSeverity;
  location?: FallowFindingLocation;
  details: Record<string, unknown>;
  actions?: unknown[];
  attribution?: Record<string, unknown>;
}

/** Unified v4 rule-count summary (`summary.by_rule`). */
export interface FallowRuleSummary {
  total_findings?: number;
  by_rule?: Record<string, number>;
  [key: string]: unknown;
}

/** One skipped analysis record in `combined.skipped` or `audit.skipped`. */
export type FallowSkippedAnalysis = Slice<
  Fallow.SkippedAnalysis,
  'analysis' | 'reason',
  'config_key'
>;

/**
 * The slice of fallow's v4 `dead_code` or `architecture` section the plugin
 * consumes (protocol_version 1, schema_version 1 as of fallow 4.1.0). Every
 * rule in `findings[]` is either mapped into attributed findings or counted
 * under `monorepo.unsupported` (see categories.ts).
 */
export interface FallowCheckSection {
  schema_version?: number;
  total_findings: Fallow.CheckOutput['total_findings'];
  summary?: FallowRuleSummary;
  findings: FallowCheckFinding[];
  workspace_diagnostics?: WorkspaceDiagnosticEntry[];
  [key: string]: unknown;
}

/** Envelope fields every fallow JSON document the plugin reads carries. */
export interface FallowEnvelope {
  kind?: string;
  protocol_version?: number;
  schema_version?: number;
  version?: string;
  /** What fallow did with each request (e.g. `changed-since`). */
  request_outcomes?: Fallow.RequestOutcomes | null;
  /** Notes about the run; `degrades_analysis` marks the ones that say its results are degraded. */
  workspace_diagnostics?: WorkspaceDiagnosticEntry[];
  /** Analyses skipped by CLI flags or config (`dead-code`, `architecture`, `duplication`, `health`). */
  skipped?: FallowSkippedAnalysis[];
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

/** `fallow --report-only --format json` (kind "combined", schema_version 1 as of 4.0.0). */
export interface FallowCombinedOutput extends FallowEnvelope {
  summary?: FallowRuleSummary;
  dead_code?: FallowCheckSection | null;
  architecture?: FallowCheckSection | null;
  /** Renamed from `dupes` in fallow 4.0.0; numbers live in `duplication.stats`
   * (see __fixtures__/fallow-4.1.0-combined.json). */
  duplication?: {
    schema_version?: number;
    near_clone_groups?: unknown[];
    clone_families?: unknown[];
    findings?: unknown[];
    summary?: FallowRuleSummary;
    stats?: Record<string, unknown>;
    [key: string]: unknown;
  } | null;
  /** health.summary mixes numeric metrics, config threshold echoes, `by_rule`,
   * and strings (e.g. coverage_model). */
  health?: {
    schema_version?: number;
    summary?: Record<string, unknown>;
    findings?: unknown[];
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

/** `fallow dead-code --report-only --format json` (kind "dead-code", schema_version 1). */
export type FallowDeadCodeOutput = FallowEnvelope & FallowCheckSection;

/**
 * `fallow audit --report-only --format json` (kind "audit", schema_version 1
 * as of 4.0.0): the slice an introduced-only run reads. Each entry in
 * `dead_code.findings` and `architecture.findings` carries `details.introduced`
 * (true when the base did not report it).
 */
export interface FallowAuditOutput extends FallowEnvelope {
  changed_files_count: Fallow.AuditOutput['changed_files_count'];
  base_ref: Fallow.AuditOutput['base_ref'];
  base_snapshot_skipped?: Fallow.AuditOutput['base_snapshot_skipped'];
  summary: Slice<
    Fallow.AuditSummary,
    'dead_code_findings',
    'dead_code_skipped' | 'total_findings' | 'by_rule'
  >;
  attribution: Slice<
    Fallow.AuditAttribution,
    'gate' | 'dead_code_introduced' | 'dead_code_inherited'
  >;
  /** Absent when `changed_files_count` is 0 or `skipped` names `dead-code`. */
  dead_code?: FallowCheckSection | null;
  /** Absent when `changed_files_count` is 0 or `skipped` names `architecture`. */
  architecture?: FallowCheckSection | null;
}

/** fallow's `--format json` failure document (no `kind`, `error: true`). */
export type FallowErrorOutput = Slice<
  Fallow.ErrorOutput,
  'error' | 'message',
  'exit_code' | 'code' | 'help'
>;
