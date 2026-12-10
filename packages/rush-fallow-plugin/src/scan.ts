import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type * as Fallow from 'fallow/types';
import { PROJECT_PASS_FILTER_ARGS } from './categories.js';
import { FallowRushError } from './errors.js';
import { fallowBin, fallowVersion } from './fallowBin.js';
import { parseConcurrency, resolveNativeEngine, type NativeEngine } from './engine.js';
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
export interface ProcessResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
  /** Set when the child was killed by a signal (status is then null). */
  signal?: NodeJS.Signals | null;
  /** Set when the runner killed the child at its deadline. */
  timedOutAfterMs?: number;
}

export type ProcessRunner = (bin: string, args: string[], cwd: string) => ProcessResult;

/** The pooled scan's runner: like {@link ProcessRunner}, but asynchronous
 * and bounded by `timeoutMs`, after which the child is killed. */
export type AsyncProcessRunner = (
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
) => Promise<ProcessResult>;

function runProcess(bin: string, args: string[], cwd: string): ProcessResult {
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

/** Keep at most this much of a child's stderr; it only appears in error messages. */
const MAX_STDERR = 1024 * 1024;

/** The default {@link AsyncProcessRunner}: spawn the binary directly, collect
 * stdout up to {@link MAX_BUFFER}, and SIGKILL the child at its deadline. */
export function runProcessAsync(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let overflow = false;
    let timedOut = false;
    let spawnError: Error | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_BUFFER) {
        overflow = true;
        child.kill('SIGKILL');
      } else {
        stdout.push(chunk);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes < MAX_STDERR) stderr.push(chunk);
      stderrBytes += chunk.length;
    });
    child.on('error', (error) => {
      spawnError = error;
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({
        status,
        signal,
        stdout: overflow ? '' : Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        error:
          spawnError ??
          (overflow ? new Error(`its output exceeded ${MAX_BUFFER} bytes`) : undefined),
        ...(timedOut ? { timedOutAfterMs: timeoutMs } : {}),
      });
    });
  });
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

type ReportKind = keyof typeof SCHEMA_VERSIONS;

/** Every fallow run ends with these: one JSON document on stdout, no
 * progress output. */
const JSON_ARGS = ['--format', 'json', '--quiet'];

/** Run fallow through its Node launcher (the serial path), and interpret the
 * result with {@link interpretFallowResult}. */
function runFallowJson(
  exec: ProcessRunner,
  args: string[],
  cwd: string,
  kind: ReportKind | undefined,
): Record<string, unknown> {
  // fallow's own bin is a `#!/usr/bin/env node` launcher script (not a native
  // binary — see fallowBin.ts). Shebangs are a POSIX mechanism; spawning the
  // script directly with shell:false fails on Windows. Launching it through
  // this process's own node (process.execPath) works identically on every
  // platform and needs no shell.
  const result = exec(process.execPath, [fallowBin(), ...args, ...JSON_ARGS], cwd);
  return interpretFallowResult(result, args, cwd, kind);
}

/**
 * Return fallow's JSON document, or throw. A result is accepted only when the
 * run finished in time, printed a JSON object that is not fallow's error
 * document, exited 0 or 1 (fallow's "no findings" and "findings"), and, when
 * `kind` is given, is that kind of report at the schema version this build
 * reads.
 */
function interpretFallowResult(
  result: ProcessResult,
  args: string[],
  cwd: string,
  kind: ReportKind | undefined,
): Record<string, unknown> {
  const what = `fallow ${args.join(' ')}`.trim();
  if (result.timedOutAfterMs !== undefined) {
    throw new FallowRushError(
      'FALLOW_RUSH_TIMEOUT',
      `${what} did not finish within ${result.timedOutAfterMs / 1000} s in ${cwd} and was killed. ` +
        'Raise --pass-timeout if this repository needs longer.',
    );
  }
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

function rootPassArgs(changedSince: string | undefined): string[] {
  return changedSince ? ['--changed-since', changedSince] : [];
}

function checkRootPass(
  document: Record<string, unknown>,
  changedSince: string | undefined,
): FallowCombinedOutput {
  const combined = document as FallowCombinedOutput;
  assertRequestsApplied(combined, changedSince, 'root pass');
  if (combined.check === null || typeof combined.check !== 'object') {
    throw new FallowRushError(
      'FALLOW_RUSH_ENGINE_ERROR',
      'the root pass returned no dead-code section ("check"), so there is nothing to attribute',
    );
  }
  return combined;
}

function runRootPass(
  exec: ProcessRunner,
  root: string,
  changedSince: string | undefined,
): FallowCombinedOutput {
  return checkRootPass(
    runFallowJson(exec, rootPassArgs(changedSince), root, 'combined'),
    changedSince,
  );
}

function projectPassArgs(changedSince: string | undefined): string[] {
  return [
    'dead-code',
    ...PROJECT_PASS_FILTER_ARGS,
    ...(changedSince ? ['--changed-since', changedSince] : []),
  ];
}

function checkProjectPass(
  document: Record<string, unknown>,
  changedSince: string | undefined,
  packageName: string,
): FallowDeadCodeOutput {
  const deadCode = document as FallowDeadCodeOutput;
  assertRequestsApplied(deadCode, changedSince, `project pass for "${packageName}"`);
  return deadCode;
}

function runProjectPass(
  exec: ProcessRunner,
  projectDir: string,
  packageName: string,
  changedSince: string | undefined,
): FallowDeadCodeOutput {
  return checkProjectPass(
    runFallowJson(exec, projectPassArgs(changedSince), projectDir, 'dead-code'),
    changedSince,
    packageName,
  );
}

const LIST_FILES_ARGS = ['list', '--files'];

/** The files the root pass discovers, which honour the root config's
 * ignores (`fallow list --files`; this document has no `kind`). */
function listRootFiles(exec: ProcessRunner, root: string): Set<string> {
  return rootFileSet(runFallowJson(exec, LIST_FILES_ARGS, root, undefined));
}

function rootFileSet(document: Record<string, unknown>): Set<string> {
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

/** Validate `--project` names and return the selected projects, in rush.json
 * order. */
function selectProjects(
  repo: RushRepo,
  options: ScanOptions,
): { narrowed: boolean; selected: RushRepo['projects'] } {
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
  return { narrowed, selected };
}

/** Build the rollup from the passes; shared by the serial and pooled scans so
 * they cannot drift apart. */
function finishRollup(
  repo: RushRepo,
  options: ScanOptions,
  narrowed: boolean,
  passes: {
    gitSha: string;
    rootPass: FallowCombinedOutput;
    projectPasses: Map<string, FallowDeadCodeOutput>;
    rootFiles: Set<string> | undefined;
  },
): Rollup {
  const rollup = buildRollup({
    fallowVersion: fallowVersion(),
    gitSha: passes.gitSha,
    changedSince: options.changedSince ?? null,
    projectsFilter: narrowed ? [...options.projects!].toSorted() : null,
    projects: repo.projects,
    rootPass: passes.rootPass,
    projectPasses: passes.projectPasses,
    rootFiles: passes.rootFiles,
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
 *
 *  Every engine response is validated (see interpretFallowResult), and every
 *  pass must account for fallow's own total (see rollup.ts), so a broken run
 *  fails instead of reporting zero findings.
 *
 * This is the serial reference: one pass at a time, each through fallow's
 * Node launcher, with no deadline. The CLI runs {@link scanPooled}, which
 * must produce the same rollup.
 */
export function scan(
  repo: RushRepo,
  options: ScanOptions = {},
  exec: ProcessRunner = runProcess,
): Rollup {
  const { narrowed, selected } = selectProjects(repo, options);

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

  return finishRollup(repo, options, narrowed, {
    gitSha: gitSha(exec, repo.rushJsonFolder),
    rootPass,
    projectPasses,
    rootFiles,
  });
}

/** Default deadline for each fallow run in a pooled scan. */
export const DEFAULT_PASS_TIMEOUT_MS = 600_000;

/** Pooled project passes each get one thread (the pool supplies the
 * parallelism) and no incremental cache, which would otherwise write a
 * `.fallow/` directory into every project and gave no speedup. */
const POOLED_PROJECT_ARGS = ['--threads', '1', '--no-cache'];

export interface PoolOptions {
  /** Project passes run at once. Default: {@link parseConcurrency}'s. */
  concurrency?: number;
  /** Deadline for each fallow run, in milliseconds. */
  passTimeoutMs?: number;
  /** The engine to spawn. Default: {@link resolveNativeEngine}, which verifies
   * fallow's binary once, before any pass runs. */
  engine?: NativeEngine;
  exec?: AsyncProcessRunner;
  /** Runs `git rev-parse HEAD` for the rollup's gitSha. */
  gitExec?: ProcessRunner;
}

/**
 * Run `work` over `items` with at most `concurrency` in flight, and return
 * the results in item order. After a failure no new item starts; once the
 * items in flight settle, the failure of the earliest item is thrown. Items
 * start in order, so that is the failure a serial loop would have hit first.
 */
export async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  const failures: Array<{ index: number; error: unknown }> = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (failures.length === 0 && next < items.length) {
      const index = next++;
      try {
        // eslint-disable-next-line no-await-in-loop -- each worker runs its items one at a time; the pool is the parallelism.
        results[index] = await work(items[index]!);
      } catch (error) {
        failures.push({ index, error });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker),
  );
  if (failures.length > 0) {
    throw failures.reduce((first, failure) => (failure.index < first.index ? failure : first))
      .error;
  }
  return results;
}

/**
 * The scan the CLI runs: the same passes and the same rollup as
 * {@link scan}, with three differences in how fallow is started.
 *
 *  - fallow's native binary is verified once, up front, with fallow's own
 *    verifier, instead of by the Node launcher on every pass.
 *  - Project passes run in a bounded pool, in rush.json order, each with one
 *    thread and no incremental cache. The root pass runs alone first.
 *  - Every run has a deadline; a run past it is killed and the scan fails
 *    with FALLOW_RUSH_TIMEOUT.
 */
export async function scanPooled(
  repo: RushRepo,
  options: ScanOptions = {},
  pool: PoolOptions = {},
): Promise<Rollup> {
  const { narrowed, selected } = selectProjects(repo, options);
  const projectDirs = selected.map((project) => containedProjectDir(repo.rushJsonFolder, project));
  const engine = pool.engine ?? resolveNativeEngine();
  const exec = pool.exec ?? runProcessAsync;
  const timeoutMs = pool.passTimeoutMs ?? DEFAULT_PASS_TIMEOUT_MS;
  const concurrency = pool.concurrency ?? parseConcurrency(undefined);
  const run = async (
    args: string[],
    cwd: string,
    kind: ReportKind | undefined,
  ): Promise<Record<string, unknown>> =>
    interpretFallowResult(
      await exec(engine.command, [...engine.prefixArgs, ...args, ...JSON_ARGS], cwd, timeoutMs),
      args,
      cwd,
      kind,
    );

  const root = repo.rushJsonFolder;
  const changedSince = options.changedSince;
  const rootPass = checkRootPass(
    await run(rootPassArgs(changedSince), root, 'combined'),
    changedSince,
  );

  const outputs = await runPool(selected, concurrency, async (project) => {
    const index = selected.indexOf(project);
    return checkProjectPass(
      await run(
        [...projectPassArgs(changedSince), ...POOLED_PROJECT_ARGS],
        projectDirs[index]!,
        'dead-code',
      ),
      changedSince,
      project.packageName,
    );
  });
  const projectPasses = new Map<string, FallowDeadCodeOutput>();
  for (const [index, project] of selected.entries()) {
    projectPasses.set(project.packageName, outputs[index]!);
  }
  const rootFiles = outputs.some(projectPassNeedsRootFiles)
    ? rootFileSet(await run(LIST_FILES_ARGS, root, undefined))
    : undefined;

  return finishRollup(repo, options, narrowed, {
    gitSha: gitSha(pool.gitExec ?? runProcess, root),
    rootPass,
    projectPasses,
    rootFiles,
  });
}
