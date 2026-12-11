import fs from 'node:fs';
import path from 'node:path';
import { applyEditsEffect as managedApplyEdits, editStatus } from './authoring.js';
export type {
  ApplyResult,
  EditEffects,
  TargetEffect,
  EditStatus,
  Observation,
} from './authoring.js';
import { previewEdits, type EditRequest, type EditPlan } from './edits.js';
export type { EditRequest, EditPlan, EditTarget } from './edits.js';
import { previewCandidates } from './candidates.js';
import { Effect, Schema } from 'effect';
import { diagnostic, fail } from './json.js';
import { compareOrdinal } from './order.js';
import { loadWorkspace } from './workspace.js';
import { resolve } from './resolve.js';
import { rushEngine } from './rush-engine.js';
import { builtInDomains, isBuiltInName, runRushPack } from './rush-pack.js';
import { registryFile } from './registry.js';
import {
  ConfigurationError,
  type Diagnostic,
  type Explanation,
  type Query,
  type RushLibModule,
  type ValidationResult,
} from './types.js';
export type { CandidateRequest, CandidatePreview } from './candidates.js';
export type { ObservedInput } from './read-context.js';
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

const querySchema = Schema.Struct({
  project: Schema.NonEmptyString,
  domain: Schema.NonEmptyString,
  optional: Schema.optional(Schema.Boolean),
});
const selectionSchema = Schema.Struct({
  allowEmpty: Schema.optional(Schema.Boolean),
  projects: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  domains: Schema.optional(Schema.Array(Schema.NonEmptyString)),
});
const optionsSchema = Schema.Struct({
  root: Schema.NonEmptyString,
  rushLib: Schema.optional(Schema.Unknown),
});
const decodeQuery = Schema.decodeUnknownSync(querySchema);

export interface Selection {
  allowEmpty?: boolean;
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

/** A client is bound to one explicit repository; it does not change cwd or initialize Rush. */
export function createClient(options: ClientOptions) {
  const { root: suppliedRoot } = Schema.decodeUnknownSync(optionsSchema)(options, {
    onExcessProperty: 'error',
  });
  const lexicalRoot = path.resolve(suppliedRoot);
  // Resolved per operation, like every other input: retargeting a symbolic link between a
  // preview and its apply changes the plan's root, which apply reports as stale.
  const repository = () => physicalRoot(lexicalRoot);
  // Only the caller's Rush: one loaded from the repository would run the repository's code.
  const engine = rushEngine(options.rushLib);
  const getEffect = (query: Query) =>
    Effect.tryPromise({
      try: () =>
        resolve(loadWorkspace(repository()), decodeQuery(query, { onExcessProperty: 'error' })),
      catch: diagnostic,
    });
  const explainEffect = (query: Query) =>
    Effect.tryPromise({
      try: async (): Promise<Explanation> => {
        const decoded = decodeQuery(query, { onExcessProperty: 'error' });
        const sources: string[] = [];
        const evaluated: Explanation['evaluated'] = [];
        try {
          const resolved = await resolve(loadWorkspace(repository()), decoded, sources, evaluated);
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
          return {
            project: decoded.project,
            domain: decoded.domain,
            valid: false,
            result: null,
            sources,
            evaluated,
            diagnostics: diagnostic(error).diagnostics,
            ...(diagnostic(error).checks.length ? { checks: diagnostic(error).checks } : {}),
          };
        }
      },
      catch: diagnostic,
    });
  const discoverEffect = () =>
    Effect.try({
      try: () => {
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
      },
      catch: diagnostic,
    });
  const validateEffect = (selection: Selection = {}) =>
    Effect.tryPromise({
      try: async (): Promise<ValidationResult> => {
        const selected = Schema.decodeUnknownSync(selectionSchema)(selection, {
          onExcessProperty: 'error',
        });
        // One workspace for the whole selection: every pair shares its metadata and validators.
        const workspace = loadWorkspace(repository());
        const projects = workspace.projects.map((p) => p.packageName).toSorted();
        const domains = workspace.registry.domains.map((d) => d.name).toSorted();
        for (const p of selected.projects ?? [])
          if (!projects.includes(p)) fail('UNKNOWN_PROJECT', `Unknown exact project ${p}`);
        for (const d of selected.domains ?? [])
          if (!domains.includes(d) && !isBuiltInName(d))
            fail('UNKNOWN_DOMAIN', `Unknown domain ${d}; use discover to list exact names`);
        const wantedProjects = [...new Set(selected.projects ?? projects)].toSorted();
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
        const result: ValidationResult = { valid: true, evaluated: [], diagnostics: [] };
        const errors: Diagnostic[] = [];
        const checks = [];
        for (const project of wantedProjects)
          for (const domain of wantedDomains) {
            result.evaluated.push({ project, domain });
            try {
              // eslint-disable-next-line no-await-in-loop -- Bound workspace IO; keep target evaluation serial and ordered.
              const value = await resolve(workspace, { project, domain, optional: true });
              errors.push(...(value.diagnostics ?? []));
              checks.push(...(value.checks ?? []));
            } catch (error) {
              for (const d of diagnostic(error).diagnostics) errors.push({ ...d, project, domain });
              checks.push(...diagnostic(error).checks);
            }
          }
        if (builtIn.length && found?.available) {
          const pack = await runRushPack(workspace.root, found, {
            projects: wantedProjects,
            domains: builtIn.map((d) => d.name),
          });
          result.evaluated.push(...pack.evaluated);
          errors.push(...pack.diagnostics);
        }
        return {
          ...result,
          valid: !errors.some((item) => item.severity !== 'warning'),
          diagnostics: errors,
          ...(checks.length ? { checks } : {}),
        };
      },
      catch: diagnostic,
    });
  const previewCandidatesEffect = (request: import('./candidates.js').CandidateRequest) =>
    Effect.tryPromise({
      try: () => previewCandidates(repository(), request),
      catch: diagnostic,
    });
  const previewEditsEffect = (request: EditRequest) =>
    Effect.tryPromise({ try: () => previewEdits(repository(), request), catch: diagnostic });
  const applyEditsEffect = (plan: EditPlan) =>
    Effect.try({ try: repository, catch: diagnostic }).pipe(
      Effect.flatMap((root) => managedApplyEdits(root, plan)),
    );
  const editStatusEffect = (operationId: string) =>
    Effect.tryPromise({ try: () => editStatus(repository(), operationId), catch: diagnostic });
  return {
    applyEditsEffect,
    applyEdits: (plan: EditPlan) => Effect.runPromise(applyEditsEffect(plan)),
    editStatusEffect,
    editStatus: (operationId: string) => Effect.runPromise(editStatusEffect(operationId)),
    previewEditsEffect,
    previewEdits: (request: EditRequest) => Effect.runPromise(previewEditsEffect(request)),
    previewCandidatesEffect,
    previewCandidates: (request: import('./candidates.js').CandidateRequest) =>
      Effect.runPromise(previewCandidatesEffect(request)),
    getEffect,
    explainEffect,
    discoverEffect,
    validateEffect,
    get: (query: Query) => Effect.runPromise(getEffect(query)),
    explain: (query: Query) => Effect.runPromise(explainEffect(query)),
    discover: () => Effect.runPromise(discoverEffect()),
    validate: (selection: Selection = {}) => Effect.runPromise(validateEffect(selection)),
  };
}
export type ConfigurationClient = ReturnType<typeof createClient>;
