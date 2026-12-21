import fs from 'node:fs';
import path from 'node:path';
export type {
  ApplyResult,
  EditEffects,
  TargetEffect,
  EditStatus,
  Observation,
} from './authoring.js';
import type { EditPlan } from './edits.js';
export type { EditPlan, EditTarget } from './edits.js';
import type { CandidateRequest } from './candidates.js';
export type { CandidateRequest, CandidatePreview } from './candidates.js';
import {
  decodeClientOptions,
  decodeQuery,
  decodeSelection,
  tryResult,
  type ApplyOptions,
  type Edit,
  type EditRequest,
  type JsonValue,
  type Result,
} from './input.js';
export type { ApplyOptions, Edit, EditRequest, JsonValue, Result };
import { diagnostic, fail } from './json.js';
import { compareOrdinal } from './order.js';
import { loadWorkspace, workspaceCache, type Workspace } from './workspace.js';
import { resolve } from './resolve.js';
import { rushEngine } from './rush-engine.js';
import { builtInDomains, isBuiltInName } from './built-in-domains.js';
import type { PackResult } from './rush-pack.js';
import { domainNamed, registryFile } from './registry.js';
import { liveReads } from './read-context.js';
export type { ObservedInput } from './read-context.js';
import {
  ConfigurationError,
  type Diagnostic,
  type Domain,
  type EvaluatedTarget,
  type Explanation,
  type Query,
  type RushLibModule,
  type ValidationResult,
} from './types.js';
export { ConfigurationError } from './types.js';
export type {
  Diagnostic,
  EvaluatedTarget,
  RushLibModule,
  Query,
  Origin,
  ResolvedConfiguration,
  Explanation,
  ValidationResult,
  ValidationCounts,
  Registry,
  Domain,
  VersionContract,
  PathBase,
  PathRoot,
  PathRule,
  ResolvedPath,
  ValidatorAdmission,
  ValidatorContext,
  ValidatorDiagnostic,
  SemanticValidator,
  ValidatorCheck,
} from './types.js';

export interface Selection {
  /** Permit a selection of no targets, or one in which every document is absent. */
  allowEmpty?: boolean;
  /**
   * Report every absent document of a registered domain as an error, even where its domain
   * permits absence. A project with no rush-project.json stays absent for `rush:rush-project`:
   * Rush treats that file as optional.
   */
  requirePresent?: boolean;
  projects?: readonly string[];
  domains?: readonly string[];
}

/**
 * The repository's physical path, so that one spelling is compared and reported everywhere.
 * Sources, schemas and rig profiles are always reached through `realpath`; a lexical root
 * reached through a symbolic link (macOS `/var` is `/private/var`) would not contain them.
 * A root that does not exist has no physical form and is left as given, so the operation
 * reports the missing repository files rather than failing here.
 */
function physicalRoot(root: string): string {
  try {
    return fs.realpathSync(root);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return root;
    throw error;
  }
}

/** The error `requirePresent` reports for a document its domain would let be absent. */
function absentDocument(workspace: Workspace, project: string, domain: Domain): Diagnostic {
  const folder = workspace.byName.get(project)?.projectFolder ?? '';
  return {
    code: 'DOCUMENT_ABSENT',
    project,
    domain: domain.name,
    file: path.join(workspace.root, folder, domain.projectFile),
    message: `${project} has no ${domain.name} document, and requirePresent is set`,
    nextAction: `Create ${domain.projectFile} in ${folder || 'the project'}, or leave the project out of the selection`,
  };
}

const failing = (items: readonly Diagnostic[]) => items.some((item) => item.severity !== 'warning');

/**
 * Counts the built-in domains' targets like any other. A diagnostic belongs to the target it
 * names: its project, or for a repository-scope domain its file. One that names no target of its
 * domain (the running Rush lacks a loader, or refuses `rush.json`) means the domain could not
 * run, so the domain counts once as failed: the selection asked for it and nothing was checked.
 */
function countBuiltIns(result: ValidationResult, pack: PackResult): void {
  const names = (d: Diagnostic, target: EvaluatedTarget) =>
    d.domain === target.domain &&
    ('project' in target ? d.project === target.project : d.file === target.file);
  for (const target of pack.evaluated) {
    result.evaluated.push(target);
    result.counts.selected += 1;
    if (failing(pack.diagnostics.filter((d) => names(d, target)))) result.counts.failed += 1;
    else if (pack.absent.includes(target)) {
      result.absent.push(target);
      result.counts.absent += 1;
    } else result.counts.passed += 1;
  }
  const unrun = new Set(
    pack.diagnostics
      .filter((d) => failing([d]) && !pack.evaluated.some((target) => names(d, target)))
      .map((d) => d.domain),
  );
  result.counts.selected += unrun.size;
  result.counts.failed += unrun.size;
}

export interface ClientOptions {
  /** The Rush repository: the folder that holds `rush.json`. */
  root: string;
  /**
   * The Rush API (`@microsoft/rush-lib` or `@rushstack/rush-sdk`) whose loaders check the
   * built-in `rush:` domains. Without it they do not run. The client never loads a Rush from
   * the repository it reads, because that would run the repository's code.
   */
  rushLib?: RushLibModule;
}

let authoringPromise: Promise<typeof import('./authoring.js')> | undefined;
const loadAuthoring = () => (authoringPromise ??= import('./authoring.js'));
let editsPromise: Promise<typeof import('./edits.js')> | undefined;
const loadEdits = () => (editsPromise ??= import('./edits.js'));
let candidatesPromise: Promise<typeof import('./candidates.js')> | undefined;
const loadCandidates = () => (candidatesPromise ??= import('./candidates.js'));
let rushPackPromise: Promise<typeof import('./rush-pack.js')> | undefined;
const loadRushPack = () => (rushPackPromise ??= import('./rush-pack.js'));

async function unwrap<T>(promise: Promise<Result<T>>): Promise<T> {
  const outcome = await promise;
  if (outcome.ok) return outcome.value;
  throw outcome.error;
}

/** A client is bound to one explicit repository; it does not change cwd or initialize Rush. */
export function createClient(options: ClientOptions) {
  const { root: suppliedRoot } = decodeClientOptions(options);
  const lexicalRoot = path.resolve(suppliedRoot);
  // Resolved per operation, like every other input: retargeting a symbolic link between a
  // preview and its apply changes the plan's root, which apply reports as stale.
  const repository = () => physicalRoot(lexicalRoot);
  // Only the caller's Rush: one loaded from the repository would run the repository's code.
  const engine = rushEngine(options.rushLib);
  // get and explain resolve one project each; workspaceCache reads rush.json and the registry
  // once and lazily verifies only the queried project's package.json.
  const workspaces = workspaceCache();

  const get = async (query: Query) => {
    try {
      const decoded = decodeQuery(query);
      return await resolve(workspaces(repository(), decoded.project), decoded);
    } catch (error) {
      throw diagnostic(error);
    }
  };

  const explain = async (query: Query): Promise<Explanation> => {
    try {
      const decoded = decodeQuery(query);
      const sources: string[] = [];
      const evaluated: Explanation['evaluated'] = [];
      try {
        const resolved = await resolve(
          workspaces(repository(), decoded.project),
          decoded,
          sources,
          evaluated,
        );
        return {
          project: decoded.project,
          domain: decoded.domain,
          valid: true,
          result: resolved,
          sources,
          evaluated,
          diagnostics: resolved.diagnostics ?? [],
          ...(resolved.checks ? { checks: resolved.checks } : {}),
        };
      } catch (error) {
        const mapped = diagnostic(error);
        return {
          project: decoded.project,
          domain: decoded.domain,
          valid: false,
          result: null,
          sources,
          evaluated,
          diagnostics: mapped.diagnostics,
          ...(mapped.checks.length ? { checks: mapped.checks } : {}),
        };
      }
    } catch (error) {
      throw diagnostic(error);
    }
  };

  const discover = async () => {
    try {
      const { projects, registry } = loadWorkspace(repository());
      return {
        projects: projects
          .map((p) => ({ name: p.packageName, folder: p.projectFolder }))
          .toSorted((a, b) => compareOrdinal(a.name, b.name)),
        domains: registry.domains
          .map((d) => ({
            name: d.name,
            projectFile: d.projectFile,
            format: d.format ?? 'envelope',
            ...(d.resolution ? { resolution: d.resolution } : {}),
            required: d.required ?? false,
            versions: Object.keys(d.versions).toSorted(),
          }))
          .toSorted((a, b) => compareOrdinal(a.name, b.name)),
        builtIn: builtInDomains.map((d) => {
          const found = engine;
          return {
            name: d.name,
            scope: d.scope,
            file: d.file,
            description: d.description,
            ...(found.available
              ? { available: true, rushVersion: found.version }
              : { available: false, reason: found.reason, nextAction: found.nextAction }),
          };
        }),
      };
    } catch (error) {
      throw diagnostic(error);
    }
  };

  const validate = async (selection: Selection = {}): Promise<ValidationResult> => {
    try {
      const selected = decodeSelection(selection);
      // When project filters are supplied, verify only the selected projects' package.json files
      // instead of reading every workspace manifest upfront. Unfiltered runs verify all projects.
      const scopedProjects = selected.projects ? new Set(selected.projects) : undefined;
      const workspace = loadWorkspace(repository(), liveReads, scopedProjects);
      const domains = workspace.registry.domains.map((d) => d.name).toSorted();
      for (const p of selected.projects ?? [])
        if (!workspace.byName.has(p)) fail('UNKNOWN_PROJECT', `Unknown exact project ${p}`);
      for (const d of selected.domains ?? [])
        if (!domains.includes(d) && !isBuiltInName(d))
          fail('UNKNOWN_DOMAIN', `Unknown domain ${d}; use discover to list exact names`);
      const wantedProjects = selected.projects
        ? [...new Set(selected.projects)].toSorted()
        : workspace.projects.map((p) => p.packageName).toSorted();
      const wantedDomains = [
        ...new Set((selected.domains ?? domains).filter((d) => !isBuiltInName(d))),
      ].toSorted();
      // The built-in domains run whenever a Rush engine is available, unless a domain filter
      // leaves them out. A built-in named explicitly must run: without an engine, that fails.
      // A repository-scope one checks repository files, so a project filter alone skips it.
      const named = (selected.domains ?? []).filter(isBuiltInName);
      const found = named.length || !selected.domains ? engine : undefined;
      if (named.length && found && !found.available)
        throw new ConfigurationError([
          {
            code: 'RUSH_ENGINE_UNAVAILABLE',
            message: `${named.join(', ')} cannot run: ${found.reason}`,
            nextAction: found.nextAction,
          },
        ]);
      const builtIn = builtInDomains.filter((d) =>
        !found?.available
          ? false
          : selected.domains
            ? named.includes(d.name)
            : d.scope === 'project' || !selected.projects,
      );
      const selectsSomething =
        (wantedProjects.length > 0 &&
          (wantedDomains.length > 0 || builtIn.some((d) => d.scope === 'project'))) ||
        builtIn.some((d) => d.scope === 'repository');
      if (!selectsSomething && !selected.allowEmpty)
        throw new ConfigurationError([
          {
            code: 'EMPTY_SELECTION',
            message:
              'Validation selected no project/domain pairs; set allowEmpty explicitly only when intended',
            nextAction: workspace.registry.domains.length
              ? 'Select a registered project and domain (discover lists them)'
              : `Register a domain in ${registryFile}, or run through Rush (rush config-validate) so that the built-in rush: domains run`,
          },
        ]);
      const result: ValidationResult = {
        valid: true,
        evaluated: [],
        absent: [],
        counts: { selected: 0, passed: 0, failed: 0, absent: 0 },
        diagnostics: [],
      };
      const errors: Diagnostic[] = [];
      const checks = [];
      for (const project of wantedProjects)
        for (const domain of wantedDomains) {
          result.evaluated.push({ project, domain });
          result.counts.selected += 1;
          let reported: readonly Diagnostic[];
          try {
            // eslint-disable-next-line no-await-in-loop -- Bound workspace IO; keep target evaluation serial and ordered.
            const value = await resolve(workspace, { project, domain, optional: true });
            reported = value.diagnostics ?? [];
            checks.push(...(value.checks ?? []));
            if (value.absent && !selected.requirePresent) {
              result.absent.push({ project, domain });
              result.counts.absent += 1;
              continue;
            }
            if (value.absent)
              reported = [
                absentDocument(workspace, project, domainNamed(workspace.registry, domain)),
              ];
          } catch (error) {
            const mapped = diagnostic(error);
            reported = mapped.diagnostics.map((d) => ({ ...d, project, domain }));
            checks.push(...mapped.checks);
          }
          errors.push(...reported);
          if (failing(reported)) result.counts.failed += 1;
          else result.counts.passed += 1;
        }
      if (builtIn.length && found?.available) {
        const { runRushPack } = await loadRushPack();
        const pack = await runRushPack(workspace.root, found, {
          projects: wantedProjects,
          domains: builtIn.map((d) => d.name),
        });
        countBuiltIns(result, pack);
        errors.push(...pack.diagnostics);
      }
      // A run that read no document proves nothing: a projectFile typo in the registry, or a
      // selection of projects that do not use the domain, would otherwise pass.
      if (
        result.counts.selected &&
        !result.counts.passed &&
        !result.counts.failed &&
        !selected.allowEmpty
      )
        errors.push({
          code: 'NOTHING_VALIDATED',
          message: `Every selected document is absent (${result.counts.absent} of ${result.counts.selected}), so nothing was checked`,
          nextAction:
            "Check each domain's projectFile in the registry and the selected projects; pass allowEmpty / --allow-empty only when a run with nothing to check is intended",
        });
      return {
        ...result,
        valid: !failing(errors),
        diagnostics: errors,
        ...(checks.length ? { checks } : {}),
      };
    } catch (error) {
      throw diagnostic(error);
    }
  };

  const previewCandidatesResult = (request: CandidateRequest) =>
    tryResult(async () => {
      const { previewCandidates } = await loadCandidates();
      return previewCandidates(repository(), request);
    }, diagnostic);

  const previewEditsResult = (request: EditRequest) =>
    tryResult(async () => {
      const { previewEdits } = await loadEdits();
      return previewEdits(repository(), request);
    }, diagnostic);

  const applyEditsResult = (plan: EditPlan, applyOptions?: ApplyOptions) =>
    tryResult(async () => {
      const root = repository();
      const { managedApplyEdits } = await loadAuthoring();
      return managedApplyEdits(root, plan, applyOptions);
    }, diagnostic);

  const editStatusResult = (operationId: string) =>
    tryResult(async () => {
      const { editStatus } = await loadAuthoring();
      return editStatus(repository(), operationId);
    }, diagnostic);

  const getResult = (query: Query) => tryResult(() => get(query), diagnostic);
  const explainResult = (query: Query) => tryResult(() => explain(query), diagnostic);
  const discoverResult = () => tryResult(() => discover(), diagnostic);
  const validateResult = (selection: Selection = {}) =>
    tryResult(() => validate(selection), diagnostic);

  return {
    applyEditsResult,
    applyEdits: (plan: EditPlan, applyOptions?: ApplyOptions) =>
      unwrap(applyEditsResult(plan, applyOptions)),
    editStatusResult,
    editStatus: (operationId: string) => unwrap(editStatusResult(operationId)),
    previewEditsResult,
    previewEdits: (request: EditRequest) => unwrap(previewEditsResult(request)),
    previewCandidatesResult,
    previewCandidates: (request: CandidateRequest) => unwrap(previewCandidatesResult(request)),
    getResult,
    explainResult,
    discoverResult,
    validateResult,
    get,
    explain,
    discover,
    validate,
  };
}
export type ConfigurationClient = ReturnType<typeof createClient>;
