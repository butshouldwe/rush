import path from 'node:path';
import { defaultExec, Git } from './git.js';
import {
  buildImpactGraph,
  computeImpact,
  type FileSystemReader,
  type ImpactGraph,
} from './graph.js';
import {
  appendGithubOutput,
  githubOutputRefusal,
  jsonFileRefusal,
  writeResultFile,
} from './jsonFile.js';
import { PLUGIN_NAME } from './options.js';
import {
  CLOSURE_MODES,
  ExitCode,
  ImpactPluginError,
  type ClosureMode,
  type ImpactReport,
  type ImpactScopeSummary,
  type Io,
  type PluginOptions,
  type ProcessRunner,
  type RushConfigurationInput,
} from './types.js';

export interface RunImpactInput {
  readonly rushConfiguration: RushConfigurationInput;
  readonly options?: PluginOptions;
  readonly staged?: boolean;
  readonly base?: string;
  readonly fetch?: boolean;
  readonly committedOnly?: boolean;
  readonly closure?: string;
  readonly filterScripts?: readonly string[];
  readonly filterTags?: readonly string[];
  readonly filterCategories?: readonly string[];
  readonly deployScenarios?: boolean;
  readonly githubOutput?: string;
  readonly json?: boolean;
  readonly jsonFile?: string;
  readonly invokedFolder?: string;
  readonly io: Io;
  readonly exec?: ProcessRunner;
  readonly reader?: FileSystemReader;
  /** Prebuilt graph when callers invoke `runImpact` repeatedly in memory. */
  readonly graph?: ImpactGraph;
}

export interface RunImpactOutcome {
  readonly exitCode: ExitCode;
  readonly report: ImpactReport | null;
}

function formatHumanSummary(report: ImpactReport): string[] {
  const lines: string[] = [];
  const scopeLabel =
    report.scope.kind === 'staged'
      ? 'staged index'
      : `${report.scope.kind} since ${report.scope.base ?? 'base'} (${report.scope.mergeBase?.slice(0, 12) ?? ''})`;
  lines.push(
    `${PLUGIN_NAME}: ${report.packageNames.length} impacted project(s) ` +
      `[closure=${report.closure}, ${scopeLabel}, ${report.changedFileCount} changed file(s)` +
      `${report.rootTriggered ? ', root trigger matched' : ''}]`,
  );
  for (const project of report.impactedProjects) {
    const tag = project.direct ? `direct (${project.changedFileCount} file(s))` : 'transitive';
    lines.push(`  ${project.packageName} (${project.projectFolder}) — ${tag}`);
  }
  if (report.deployScenarios !== undefined) {
    lines.push(`${PLUGIN_NAME}: ${report.deployScenarios.length} impacted deploy scenario(s)`);
    for (const scenario of report.deployScenarios) {
      const why = scenario.configChanged
        ? 'config changed'
        : `via ${scenario.matchedProjectNames.join(', ')}`;
      lines.push(`  ${scenario.name} (${scenario.configRelativePath}) — ${why}`);
    }
  }
  return lines;
}

export function runImpact(input: RunImpactInput): RunImpactOutcome {
  const { rushConfiguration, io } = input;
  const options = input.options ?? {};
  const invokedFolder = input.invokedFolder ?? rushConfiguration.rushJsonFolder;
  const staged = input.staged === true;
  const fetch = input.fetch === true;
  const committedOnly = input.committedOnly === true;
  const json = input.json === true;

  const resolvedJsonFile =
    input.jsonFile === undefined ? undefined : path.resolve(invokedFolder, input.jsonFile);
  if (resolvedJsonFile !== undefined) {
    const refusal = jsonFileRefusal(resolvedJsonFile);
    if (refusal !== undefined) {
      io.err(`${PLUGIN_NAME}: ${refusal}`);
      return { exitCode: ExitCode.Usage, report: null };
    }
  }

  const resolvedGithubOutput =
    input.githubOutput === undefined ? undefined : path.resolve(invokedFolder, input.githubOutput);
  if (resolvedGithubOutput !== undefined) {
    const refusal = githubOutputRefusal(resolvedGithubOutput);
    if (refusal !== undefined) {
      io.err(`${PLUGIN_NAME}: ${refusal}`);
      const code =
        resolvedJsonFile === undefined
          ? ExitCode.Usage
          : (writeResultFile(
              resolvedJsonFile,
              ExitCode.Usage,
              null,
              refusal,
              !json,
              io,
            ) as ExitCode);
      return { exitCode: code, report: null };
    }
  }

  let report: ImpactReport | null = null;
  let exitCode: ExitCode = ExitCode.Ok;
  let failure: string | undefined;

  try {
    if (staged && (input.base !== undefined || fetch || committedOnly)) {
      throw new ImpactPluginError(
        '--staged cannot be combined with --base, --fetch, or --committed-only.',
        ExitCode.Usage,
      );
    }

    const rawClosure = input.closure ?? options.defaultClosure ?? 'dependents';
    if (!CLOSURE_MODES.includes(rawClosure as ClosureMode)) {
      const allowed = CLOSURE_MODES.map((mode) => `"${mode}"`).join(', ');
      throw new ImpactPluginError(
        `--closure must be one of ${allowed}; got "${rawClosure}".`,
        ExitCode.Usage,
      );
    }
    const closure = rawClosure as ClosureMode;

    const git = new Git(input.exec ?? defaultExec, rushConfiguration.rushJsonFolder);
    git.assertWorkTree();

    let scope: ImpactScopeSummary;
    let changedFiles: string[];
    if (staged) {
      scope = { kind: 'staged' };
      changedFiles = git.stagedFiles();
    } else {
      const resolved = git.mergeBase(
        input.base ?? options.baseRef,
        rushConfiguration.repositoryDefaultFullyQualifiedRemoteBranch,
        fetch,
      );
      if (resolved.fetched?.error !== undefined) {
        io.err(
          `${PLUGIN_NAME}: warning: could not fetch ${resolved.fetched.remote}/${resolved.fetched.branch} ` +
            `(${resolved.fetched.error}); using local ${resolved.base}.`,
        );
      }
      scope = {
        kind: committedOnly ? 'committed' : 'working-tree',
        base: resolved.base,
        mergeBase: resolved.mergeBase,
        ...(resolved.fetched === undefined ? {} : { fetched: resolved.fetched }),
      };
      changedFiles = committedOnly
        ? git.committedFiles(resolved.mergeBase)
        : git.workingTreeFiles(resolved.mergeBase);
    }

    const graph = input.graph ?? buildImpactGraph(rushConfiguration, input.reader);
    report = computeImpact(graph, {
      scope,
      changedFiles,
      closure,
      ...(options.rootTriggers === undefined ? {} : { rootTriggers: options.rootTriggers }),
      ...(options.ignoreGlobs === undefined ? {} : { ignoreGlobs: options.ignoreGlobs }),
      ...(input.filterScripts === undefined ? {} : { filterScripts: input.filterScripts }),
      ...(input.filterTags === undefined ? {} : { filterTags: input.filterTags }),
      ...(input.filterCategories === undefined ? {} : { filterCategories: input.filterCategories }),
      includeDeployScenarios: input.deployScenarios === true,
      ...(input.reader === undefined ? {} : { reader: input.reader }),
    });

    if (resolvedGithubOutput !== undefined) {
      try {
        appendGithubOutput(resolvedGithubOutput, report);
      } catch (error) {
        throw new ImpactPluginError(
          `could not write --github-output ${resolvedGithubOutput}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
          ExitCode.RuntimeError,
        );
      }
    }

    if (json) {
      io.out(JSON.stringify(report, null, 2));
    } else {
      for (const line of formatHumanSummary(report)) io.out(line);
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    io.err(`${PLUGIN_NAME}: ${failure}`);
    exitCode = error instanceof ImpactPluginError ? error.exitCode : ExitCode.RuntimeError;
  }

  if (resolvedJsonFile !== undefined) {
    exitCode = writeResultFile(resolvedJsonFile, exitCode, report, failure, !json, io) as ExitCode;
  }

  return { exitCode, report };
}
