export interface Diagnostic {
  kind?: 'execution' | 'validation';
  code: string;
  severity?: 'error' | 'warning' | 'skipped';
  validator?: string;
  contractVersion?: string;
  nextAction?: string;
  message: string;
  file?: string;
  pointer?: string;
  offset?: number;
  relatedOffset?: number;
  project?: string;
  domain?: string;
}

export class ConfigurationError extends Error {
  readonly _tag = 'ConfigurationError';
  constructor(
    readonly diagnostics: readonly Diagnostic[],
    readonly checks: readonly ValidatorCheck[] = [],
  ) {
    super(diagnostics.map((d) => `${d.code}: ${d.message}`).join('\n'));
    this.name = 'ConfigurationError';
  }
}

export interface Query {
  project: string;
  domain: string;
  optional?: boolean;
}
export interface Origin {
  authoredLocally: boolean;
  source: string;
  contractVersion: string;
}
export interface ResolvedConfiguration {
  project: string;
  domain: string;
  contractVersion: string;
  absent: boolean;
  values: Record<string, unknown> | null;
  sources: string[];
  provenance: Record<string, Origin>;
  suppressed: Record<string, Origin>;
  paths?: Record<string, ResolvedPath>;
  checks?: readonly ValidatorCheck[];
  diagnostics?: readonly Diagnostic[];
}
export interface ValidatorCheck {
  validator: string;
  project: string;
  domain: string;
  status: 'passed' | 'failed' | 'skipped';
  reason?: string;
}
export interface Explanation {
  evaluated: { project: string; domain: string }[];
  project: string;
  domain: string;
  valid: boolean;
  result: ResolvedConfiguration | null;
  checks?: readonly ValidatorCheck[];
  sources: string[];
  diagnostics: readonly Diagnostic[];
}
/**
 * The part of a Rush API module (`@microsoft/rush-lib` or `@rushstack/rush-sdk`) that
 * `createClient` checks before it uses one. Typed this narrowly so that the package's public
 * types do not depend on `@rushstack/rush-sdk`.
 */
export interface RushLibModule {
  readonly Rush: { readonly version: string };
}
/**
 * What a validation evaluated: one project's document for a domain, or, for a repository-scope
 * built-in domain, one repository file.
 */
export type EvaluatedTarget =
  | { project: string; domain: string }
  | { domain: string; file: string };
/**
 * How many selected targets reached each outcome. A target is a project/domain pair, or, for a
 * repository-scope built-in domain, one repository file. Every target has exactly one outcome, so
 * `selected` is `passed + failed + absent`: a run that checked nothing shows as `absent ===
 * selected`, never as a pass with nothing behind it.
 */
export interface ValidationCounts {
  /**
   * Targets the selection named, plus one for each built-in domain that could not run at all
   * (the running Rush lacks its loader, or refuses `rush.json`): nothing it covers was checked.
   */
  selected: number;
  /** Present documents that resolved with no error and no skipped check. */
  passed: number;
  /**
   * Targets with an error or a skipped check, including a required document that is absent, and
   * built-in domains that could not run.
   */
  failed: number;
  /** Documents that do not exist where the domain permits that; nothing in them was checked. */
  absent: number;
}
export interface ValidationResult {
  valid: boolean;
  checks?: readonly ValidatorCheck[];
  evaluated: EvaluatedTarget[];
  /** The targets counted in `counts.absent`. */
  absent: EvaluatedTarget[];
  counts: ValidationCounts;
  diagnostics: readonly Diagnostic[];
}
export type PathBase = 'project' | 'repository' | 'source';
export interface PathRoot {
  base: PathBase;
  path: string;
}
export interface PathRule {
  base: PathBase;
  allowedRoots: PathRoot[];
  mustExist: boolean;
  symlinks: 'reject' | 'within-roots';
}
export interface ResolvedPath {
  authored: string;
  resolved: string;
  base: PathBase;
  source: string;
  exists: boolean;
  kind: 'file' | 'directory' | 'other' | 'missing';
}
export interface VersionContract {
  schema: string;
  fragmentSchema?: string;
  resources?: string[];
  paths?: Record<string, PathRule>;
  projectOwned?: string[];
  validators?: string[];
  merge?: Record<string, 'replace' | 'merge' | 'append'>;
}
export interface Domain {
  name: string;
  projectFile: string;
  required?: boolean;
  /**
   * `envelope` (the default): config-rush's own document, with a contract version, values and
   * inheritance. `json` or `jsonc`: a tool's own file, read as the tool reads it, whose values are
   * the whole file. A native domain registers exactly one version and has no inheritance.
   */
  format?: 'envelope' | 'json' | 'jsonc';
  /** Native domains only: whether a project with no file reads its rig profile's copy. */
  resolution?: 'none' | 'rig';
  versions: Record<string, VersionContract>;
}
export interface ValidatorAdmission {
  module: string;
  export: string;
  scope: 'project';
  inputs: Record<string, PathRule & { path: string }>;
}
export interface ValidatorContext {
  readonly values: Readonly<Record<string, unknown>>;
  readonly project: Readonly<{ name: string; folder: string }>;
  readonly repository: string;
  readonly domain: string;
  readonly contractVersion: string;
  readonly paths: Readonly<Record<string, ResolvedPath>>;
  inspect(name: string): Readonly<ResolvedPath>;
}
export interface ValidatorDiagnostic {
  code: string;
  message: string;
  pointer?: string;
  severity?: 'warning' | 'error';
  nextAction?: string;
}
export type SemanticValidator = (
  context: ValidatorContext,
) => readonly ValidatorDiagnostic[] | Promise<readonly ValidatorDiagnostic[]>;
export interface Registry {
  formatVersion: 1;
  packages?: Record<string, string>;
  validators?: Record<string, ValidatorAdmission>;
  domains: Domain[];
}
export interface Project {
  packageName: string;
  projectFolder: string;
}
export interface Envelope {
  formatVersion: 1;
  domain: string;
  contractVersion: string;
  extends?: string;
  suppress?: string[];
  values?: Record<string, unknown>;
}
