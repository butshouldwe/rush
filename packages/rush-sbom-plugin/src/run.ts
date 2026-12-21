import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { findRushRepo } from './rushRepo.js';
import { discoverScenarios, readExtractorMetadata, resolveTargetFolder } from './scenarios.js';
import { generateSbom } from './generate.js';
import type { WorkspaceLockfile } from './lockfile.js';
import { stampBom } from './stamp.js';
import { readSupplierConfig } from './supplier.js';
import { validateCycloneDx, ntiaMinimumElements } from './validate.js';
import type { DeployScenario, RushRepo, ScenarioResult } from './types.js';

const require = createRequire(import.meta.url);

// Re-exported so existing importers (index barrel, tests) keep resolving
// `UsageError` from './run.js'; it lives in errors.ts to avoid a run.ts ↔
// scenarios.ts import cycle now that scenarios.ts throws it too.
export { UsageError } from './errors.js';
import { DeployOutputMissingError, UsageError } from './errors.js';
import { guardDefaultOutputDir } from './defaultOutputDir.js';
import { writeManifest } from './manifest.js';

export interface RunOptions {
  /**
   * The folder the command was invoked from. A relative `targetFolder`
   * resolves here, and without `repoRoot` the Rush repository is found by
   * walking up from here.
   */
  cwd: string;
  /**
   * The Rush repository root (the folder that holds rush.json). When given,
   * the repository is read from here instead of being searched for from `cwd`.
   */
  repoRoot?: string;
  scenarios?: string[];
  targetFolder?: string;
  out?: string;
  failOnInvalid?: boolean;
}

export interface RunResult {
  outDir: string;
  gitSha: string;
  results: ScenarioResult[];
  /** 0 ok · 1 generation failure · 3 validation failure with --fail-on-invalid */
  exitCode: 0 | 1 | 3;
}

function gitSha(dir: string): string {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : 'unknown';
}

function toolVersion(): string {
  try {
    return (require('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}

/**
 * Filesystem-safe file base for a scenario/deployment name. Scoped project
 * names (`@scope/app`) flatten to one segment; anything that would escape the
 * output directory is rejected outright.
 */
export function scenarioFileBase(name: string): string {
  const base = name.replaceAll('/', '__').replaceAll('\\', '__');
  if (base.length === 0 || base === '.' || base.includes('..') || path.isAbsolute(base)) {
    throw new Error(`scenario name "${name}" cannot be used as an output file name`);
  }
  // Preserve the historical flattening for already-unambiguous names. A
  // literal "__" is the only input shape that can alias that separator
  // encoding, so suffix just those names with their original-key digest.
  return name.includes('__')
    ? `${base}--${createHash('sha256').update(name).digest('hex').slice(0, 16)}`
    : base;
}

/** One SBOM to generate: a scenario × deployment-project pair. A single-name
 * scenario keeps its own name; multi-name scenarios (Rush's
 * `rush deploy --project <name>` model) get one entry per project. */
interface SbomJob {
  /** Key used for the output filename and manifest entry. */
  key: string;
  scenario: DeployScenario;
  projectName: string;
}

function jobsForScenario(scenario: DeployScenario): SbomJob[] {
  const names = scenario.deploymentProjectNames;
  return names.map((projectName) => ({
    key: names.length === 1 ? scenario.name : `${scenario.name}--${projectName}`,
    scenario,
    projectName,
  }));
}

export function runSbom(options: RunOptions): RunResult {
  // User-relative paths (--target-folder) resolve against the invoked folder;
  // repo-relative ones (--out, the default output) against the Rush root.
  const invokedFolder = options.cwd;
  let repo: RushRepo;
  try {
    repo = findRushRepo(options.repoRoot ?? invokedFolder);
  } catch (err) {
    // Not-in-a-Rush-repo / malformed rush.json is usage/config-shaped (exit
    // 2), not a generation/runtime failure — preserve the original message.
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const suppliers = readSupplierConfig(repo.rushJsonFolder);
  const sha = gitSha(repo.rushJsonFolder);
  const explicitOut = options.out !== undefined;
  const selectedDir = path.join(repo.rushJsonFolder, 'common', 'deploy-sbom');
  const outDir =
    options.out !== undefined
      ? path.resolve(repo.rushJsonFolder, options.out)
      : guardDefaultOutputDir(selectedDir);

  const results: ScenarioResult[] = [];
  const pendingSboms = new Map<ScenarioResult, string>();
  const lockfiles = new Map<string, WorkspaceLockfile>();
  const version = toolVersion();

  const runJob = (
    key: string,
    projectName: string,
    scenario: DeployScenario,
    targetFolder?: string,
  ): void => {
    const result: ScenarioResult = { scenario: key, mainProject: projectName };
    try {
      const outBase = scenarioFileBase(key);
      const resolvedTarget = targetFolder ?? resolveTargetFolder(repo, scenario, projectName);
      const meta = readExtractorMetadata(resolvedTarget);
      result.mainProject = meta.mainProjectName;

      const outcome = generateSbom(repo, scenario, resolvedTarget, meta, {
        ...(suppliers ? { suppliers } : {}),
        lockfiles,
      });
      result.generator = outcome.generator;
      result.notes = outcome.notes;
      const stamped = stampBom(outcome.bom, {
        scenario: key,
        mainProject: meta.mainProjectName,
        gitSha: sha,
        generator: outcome.generator,
        ...(outcome.subspace === undefined ? {} : { subspace: outcome.subspace }),
        toolVersion: version,
      });
      const { valid, errors } = validateCycloneDx(stamped);
      result.valid = valid;
      result.validationErrors = errors;
      result.ntia = ntiaMinimumElements(stamped);
      result.componentCount = stamped.components?.length ?? 0;
      result.bom = stamped;

      const outFile = path.join(outDir, `${outBase}.cdx.json`);
      const serialized = `${JSON.stringify(stamped, null, 2)}\n`;
      result.outFile = outFile;
      pendingSboms.set(result, serialized);
    } catch (err) {
      result.error = err instanceof Error ? err.message : String(err);
      if (err instanceof DeployOutputMissingError) result.deployOutputMissing = true;
    }
    results.push(result);
  };

  if (options.targetFolder) {
    // Escape hatch: scan any folder rush deploy produced. Scenario identity
    // comes from the deploy metadata (or an explicit single --scenario name).
    if ((options.scenarios?.length ?? 0) > 1) {
      throw new UsageError(
        `--target-folder scans exactly one deploy output; pass at most one --scenario name (got: ${options.scenarios!.join(', ')}).`,
      );
    }
    const targetFolder = path.resolve(invokedFolder, options.targetFolder);
    const scenario: DeployScenario = {
      name: options.scenarios?.[0] ?? path.basename(targetFolder),
      configPath: '(bypassed via --target-folder)',
      deploymentProjectNames: ['(from extractor-metadata.json)'],
      includeDevDependencies: false,
      targetFolder,
    };
    let key = scenario.name;
    let projectName = '(unknown)';
    try {
      const meta = readExtractorMetadata(targetFolder);
      projectName = meta.mainProjectName;
      if (!options.scenarios?.[0]) key = meta.mainProjectName;
      scenario.deploymentProjectNames = [meta.mainProjectName];
    } catch (err) {
      results.push({
        scenario: key,
        mainProject: projectName,
        error: err instanceof Error ? err.message : String(err),
      });
      writeManifest(outDir, sha, results, undefined, { explicitOut });
      return { outDir, gitSha: sha, results, exitCode: 1 };
    }
    runJob(key, projectName, scenario, targetFolder);
  } else {
    const scenarios = discoverScenarios(repo, options.scenarios);
    if (scenarios.length === 0) {
      throw new UsageError(
        `No deploy scenarios found in common/config/rush (deploy.json or deploy-*.json). ` +
          `Create one with \`rush init-deploy\`, or pass --target-folder.`,
      );
    }
    for (const scenario of scenarios) {
      for (const job of jobsForScenario(scenario)) {
        runJob(job.key, job.projectName, job.scenario);
      }
    }
  }

  writeManifest(outDir, sha, results, pendingSboms, { explicitOut });

  const generationFailed = results.some((r) => r.error);
  const invalid = results.some((r) => r.valid === false);
  const exitCode: RunResult['exitCode'] = generationFailed
    ? 1
    : invalid && options.failOnInvalid
      ? 3
      : 0;
  return { outDir, gitSha: sha, results, exitCode };
}
