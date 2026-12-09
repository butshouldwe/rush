import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type * as Fallow from 'fallow/types';
import { PROJECT_PASS_FILTER_ARGS } from './categories.js';
import { FallowRushError } from './errors.js';
import { fallowBin, fallowVersion } from './fallowBin.js';
import { aggregateFindings, buildRollup, projectPassNeedsRootFiles } from './rollup.js';
import type {
  FallowCombinedOutput,
  FallowDeadCodeOutput,
  FallowEnvelope,
  FallowErrorOutput,
  Rollup,
  RushRepo,
} from './types.js';

/** spawnSync stdout cap. fallow JSON is KBs on small repos, MBs on huge ones;
 * 128 MiB keeps a pathological monorepo from truncating mid-document. */
const MAX_BUFFER = 128 * 1024 * 1024;

export interface ScanOptions {
  changedSince?: string;
  /** Narrow to these Rush package names. */
  projects?: string[];
}

/** Injectable process runner (defaults to {@link runProcess}); unit tests
 * drive the two-pass orchestration without spawning real fallow binaries. */
export type ProcessRunner = (
  bin: string,
  args: string[],
  cwd: string,
) => {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
  /** Set when the child was killed by a signal (status is then null). */
  signal?: NodeJS.Signals | null;
};

function runProcess(bin: string, args: string[], cwd: string): ReturnType<ProcessRunner> {
  const result = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    env: process.env,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
    signal: result.signal,
  };
}

function clip(text: string, max = 400): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

/** fallow's `--format json` failure document, per its output contract. */
function isErrorDocument(
  value: Record<string, unknown>,
): value is Record<string, unknown> & FallowErrorOutput {
  return value.error === true;
}

/**
 * The schema version of each report kind this build reads. `satisfies` ties
 * the numbers to fallow/types, so an engine bump that changes a version fails
 * to compile here, and a report from a different engine fails at run time.
 */
const SCHEMA_VERSIONS = {
  combined: 16 satisfies Fallow.CombinedSchemaVersion,
  'dead-code': 11 satisfies Fallow.CheckSchemaVersion,
} as const;

/**
 * Run fallow and return its JSON document, or throw. A result is accepted
 * only when it is a JSON object, is not fallow's error document, comes with
 * exit code 0 or 1 (fallow's "no findings" and "findings"), and, when
 * `kind` is given, is that kind of report at the schema version this build
 * reads.
 */
function runFallowJson(
  exec: ProcessRunner,
  args: string[],
  cwd: string,
  kind: keyof typeof SCHEMA_VERSIONS | undefined,
): Record<string, unknown> {
  // fallow's own bin is a `#!/usr/bin/env node` launcher script (not a native
  // binary — see fallowBin.ts). Shebangs are a POSIX mechanism; spawning the
  // script directly with shell:false fails on Windows. Launching it through
  // this process's own node (process.execPath) works identically on every
  // platform and needs no shell.
  const result = exec(process.execPath, [fallowBin(), ...args, '--format', 'json', '--quiet'], cwd);
  const what = `fallow ${args.join(' ')}`.trim();
  if (result.error) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} could not run in ${cwd}: ${result.error.message}`,
      { cause: result.error },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    parsed = undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} produced no JSON (exit ${String(result.status)}) in ${cwd}: ${clip(result.stderr)}`,
    );
  }
  const document = parsed as Record<string, unknown>;
  if (isErrorDocument(document)) {
    const code = typeof document.code === 'string' ? ` [${document.code}]` : '';
    const help = typeof document.help === 'string' ? ` ${document.help}` : '';
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} failed in ${cwd} (exit ${String(document.exit_code ?? result.status)})${code}: ` +
        `${String(document.message)}${help}`,
    );
  }
  if (result.status !== 0 && result.status !== 1) {
    const how =
      result.status === null
        ? `was killed${result.signal ? ` by ${result.signal}` : ''}`
        : `exited ${result.status}`;
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} ${how} in ${cwd}; only exit codes 0 and 1 carry a result. ${clip(result.stderr)}`,
    );
  }
  if (kind !== undefined && document.kind !== kind) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} returned a ${JSON.stringify(document.kind ?? null)} document in ${cwd}; expected "${kind}"`,
    );
  }
  if (kind !== undefined && document.schema_version !== SCHEMA_VERSIONS[kind]) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `${what} returned a "${kind}" report at schema_version ` +
        `${JSON.stringify(document.schema_version ?? null)} in ${cwd}; this build reads ` +
        `${SCHEMA_VERSIONS[kind]}. Check that the installed fallow matches the version this plugin pins.`,
    );
  }
  return document;
}

/**
 * fallow reports in `request_outcomes` what it did with each request, and
 * keeps going when it cannot apply one: an unknown `--changed-since` ref (or
 * a shallow clone) makes it analyse everything. A report labelled with the
 * ref would then claim a scope it does not have, so refuse it.
 */
function assertRequestsApplied(
  document: FallowEnvelope,
  changedSince: string | undefined,
  where: string,
): void {
  const outcomes = document.request_outcomes ?? {};
  for (const [name, outcome] of Object.entries(outcomes)) {
    if (outcome.status === 'applied') continue;
    const reason = outcome.reason ? ` (${outcome.reason})` : '';
    const says = outcome.message ? ` fallow: ${outcome.message}` : '';
    if (name === 'changed-since') {
      throw new FallowRushError(
        'FALLOW_RUSH_REF_NOT_APPLIED',
        `--changed-since ${JSON.stringify(outcome.requested)} was not applied${reason}, so the ${where} ` +
          'analysed the whole repository, not the files changed since that ref. No report was written. ' +
          `Fetch the ref (a shallow clone needs full history) or drop --changed-since.${says}`,
      );
    }
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the ${where} did not apply the "${name}" request${reason}.${says}`,
    );
  }
  if (changedSince !== undefined && outcomes['changed-since'] === undefined) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      `the ${where} did not report whether --changed-since was applied, so the scope of its result is unknown`,
    );
  }
}

function runRootPass(
  exec: ProcessRunner,
  root: string,
  changedSince: string | undefined,
): FallowCombinedOutput {
  const args = changedSince ? ['--changed-since', changedSince] : [];
  const document = runFallowJson(exec, args, root, 'combined') as FallowCombinedOutput;
  assertRequestsApplied(document, changedSince, 'root pass');
  if (document.check === null || typeof document.check !== 'object') {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      'the root pass returned no dead-code section ("check"), so there is nothing to attribute',
    );
  }
  return document;
}

function runProjectPass(
  exec: ProcessRunner,
  projectDir: string,
  packageName: string,
  changedSince: string | undefined,
): FallowDeadCodeOutput {
  const args = [
    'dead-code',
    ...PROJECT_PASS_FILTER_ARGS,
    ...(changedSince ? ['--changed-since', changedSince] : []),
  ];
  const document = runFallowJson(exec, args, projectDir, 'dead-code') as FallowDeadCodeOutput;
  assertRequestsApplied(document, changedSince, `project pass for "${packageName}"`);
  return document;
}

/** The files the root pass discovers, which honour the root config's
 * ignores (`fallow list --files`; this document has no `kind`). */
function listRootFiles(exec: ProcessRunner, root: string): Set<string> {
  const document = runFallowJson(exec, ['list', '--files'], root, undefined);
  const files = document.files;
  if (!Array.isArray(files) || !files.every((file) => typeof file === 'string')) {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      'fallow list --files returned no "files" array at the repository root',
    );
  }
  return new Set(files.map((file) => file.replaceAll('\\', '/')));
}

function gitSha(exec: ProcessRunner, dir: string): string {
  const result = exec('git', ['rev-parse', 'HEAD'], dir);
  return result.status === 0 ? result.stdout.trim() : 'unknown';
}

/** Cap an enumeration in an error message so 500-project repos stay legible. */
function listSome(names: string[], max = 15): string {
  return names.length <= max
    ? names.join(', ')
    : `${names.slice(0, max).join(', ')}, … (${names.length - max} more)`;
}

function containedProjectDir(repoDir: string, project: RushRepo['projects'][number]): string {
  const realRepo = fs.realpathSync(repoDir);
  const candidate = path.resolve(repoDir, project.projectFolder);
  let realProject: string;
  try {
    realProject = fs.realpathSync(candidate);
  } catch (error) {
    throw new Error(
      `cannot scan Rush project "${project.packageName}": project directory "${candidate}" cannot be resolved: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (realProject !== realRepo && !realProject.startsWith(`${realRepo}${path.sep}`)) {
    throw new Error(
      `cannot scan Rush project "${project.packageName}": project directory "${candidate}" resolves outside ` +
        `the Rush repository to "${realProject}"`,
    );
  }
  return realProject;
}

/**
 * The two-pass scan (verified necessary in the testbed):
 *
 *  Pass 1 — fallow at the repo root: monorepo-aware reachability. This is the
 *  only pass that can correctly judge exports ("is this imported anywhere?")
 *  and cross-package cycles. It always scans the whole repo — `--project`
 *  narrows reporting and the per-project pass, not this cost.
 *
 *  Pass 2 — `fallow dead-code` per project, restricted to package.json
 *  dependency hygiene (unused, unlisted, dev-in-prod), which a root run
 *  without a root package.json (the Rush layout) does not compute. A lone
 *  project cannot see its consumers, so reachability is left to pass 1.
 *  Findings outside the project under the root config are excluded and
 *  counted (see rollup.ts).
 *  (Runs serially; fine below ~50 projects, revisit with a bounded pool for
 *  large repos.)
 *
 *  Every engine response is validated (see runFallowJson), and every pass
 *  must account for fallow's own total (see rollup.ts), so a broken run
 *  fails instead of reporting zero findings.
 */
export function scan(
  repo: RushRepo,
  options: ScanOptions = {},
  exec: ProcessRunner = runProcess,
): Rollup {
  const narrowed = options.projects !== undefined && options.projects.length > 0;
  if (options.projects) {
    for (const name of options.projects) {
      if (!repo.projects.some((p) => p.packageName === name)) {
        throw new Error(
          `--project "${name}" is not a Rush project (known: ${listSome(repo.projects.map((p) => p.packageName))})`,
        );
      }
    }
  }
  const selected = narrowed
    ? repo.projects.filter((p) => options.projects!.includes(p.packageName))
    : repo.projects;

  const rootPass = runRootPass(exec, repo.rushJsonFolder, options.changedSince);

  const projectPasses = new Map<string, FallowDeadCodeOutput>();
  for (const project of selected) {
    const projectDir = containedProjectDir(repo.rushJsonFolder, project);
    projectPasses.set(
      project.packageName,
      runProjectPass(exec, projectDir, project.packageName, options.changedSince),
    );
  }
  // Root-config fidelity needs the root's file set only when some project
  // pass points at a source file; most runs never pay for this listing.
  const rootFiles = [...projectPasses.values()].some(projectPassNeedsRootFiles)
    ? listRootFiles(exec, repo.rushJsonFolder)
    : undefined;

  const rollup = buildRollup({
    fallowVersion: fallowVersion(),
    gitSha: gitSha(exec, repo.rushJsonFolder),
    changedSince: options.changedSince ?? null,
    projectsFilter: narrowed ? [...options.projects!].toSorted() : null,
    projects: repo.projects,
    rootPass,
    projectPasses,
    rootFiles,
  });

  if (narrowed) {
    // Narrowing scopes the project rollups and the aggregate finding counts.
    // Monorepo-wide sections (dupes, health, rushPlumbing, unattributed) are
    // not project-attributed and stay as computed — projectsFilter marks the
    // document as a partial view.
    rollup.projects = rollup.projects.filter((p) => options.projects!.includes(p.project));
    const aggregate = aggregateFindings(rollup.projects.flatMap((p) => p.findings));
    rollup.monorepo.totalFindings = aggregate.totalFindings;
    rollup.monorepo.byType = aggregate.byType;
  }

  return rollup;
}
