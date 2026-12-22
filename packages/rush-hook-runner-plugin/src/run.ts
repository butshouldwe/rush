import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  defaultChildRunner,
  expandCommandArgs,
  expandScalarTokens,
  resolveStepCwd,
  stepReferencesChanged,
  stepReferencesStaged,
  type TokenContext,
} from './childRunner.js';
import { defaultExec, Git, SharedGitContext } from './git.js';
import { compileGlobs } from './glob.js';
import { jsonFileRefusal, writeResultFile } from './jsonFile.js';
import {
  DEFAULT_TIMEOUT_MS,
  isEnvTruthy,
  isParallelGroup,
  OPTIONS_FILE,
  PLUGIN_NAME,
} from './options.js';
import { DefaultSiblingPluginDispatcher } from './siblingPlugin.js';
import {
  ExitCode,
  HOOK_MODES,
  HookRunnerError,
  type ChildRunner,
  type HookDefinition,
  type HookMode,
  type HookModuleHandler,
  type HookRunCounts,
  type HookRunReport,
  type Io,
  type PluginOptions,
  type PluginParameterValue,
  type ProcessRunner,
  type RushConfigurationLike,
  type SiblingPluginDispatcher,
  type StageEntry,
  type StepDefinition,
  type StepReport,
} from './types.js';

export type ModuleLoader = (resolvedPath: string, exportName: string) => Promise<HookModuleHandler>;

const defaultModuleLoader: ModuleLoader = async (
  resolvedPath: string,
  exportName: string,
): Promise<HookModuleHandler> => {
  const mod = (await import(pathToFileURL(resolvedPath).href)) as Record<string, unknown>;
  const candidate = mod[exportName] ?? (exportName === 'default' ? mod['run'] : undefined);
  if (typeof candidate !== 'function') {
    throw new HookRunnerError(
      `module "${resolvedPath}" does not export a function "${exportName}".`,
      ExitCode.Usage,
    );
  }
  return candidate as HookModuleHandler;
};

export interface RunHookPipelineInput {
  readonly rushConfiguration: RushConfigurationLike;
  readonly options: PluginOptions;
  readonly hookName: string | undefined;
  readonly base?: string;
  readonly fetch?: boolean;
  readonly mode?: string;
  readonly dryRun?: boolean;
  readonly json?: boolean;
  readonly jsonFile?: string;
  readonly invokedFolder?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly io: Io;
  readonly exec?: ProcessRunner;
  readonly childRunner?: ChildRunner;
  readonly siblingDispatcher?: SiblingPluginDispatcher;
  readonly moduleLoader?: ModuleLoader;
}

export interface RunHookPipelineOutcome {
  readonly exitCode: ExitCode;
  readonly report: HookRunReport | null;
}

function flattenStages(stages: readonly StageEntry[]): Array<{
  stageName: string;
  parallel: boolean;
  maxConcurrency?: number;
  steps: readonly StepDefinition[];
}> {
  return stages.map((entry) =>
    isParallelGroup(entry)
      ? {
          stageName: entry.name,
          parallel: true,
          ...(entry.maxConcurrency === undefined ? {} : { maxConcurrency: entry.maxConcurrency }),
          steps: entry.parallel,
        }
      : {
          stageName: entry.id,
          parallel: false,
          steps: [entry],
        },
  );
}

function parameterNeedsStaged(
  params: Readonly<Record<string, PluginParameterValue>> | undefined,
): boolean {
  if (!params) return false;
  return Object.values(params).some((val) => {
    const texts = Array.isArray(val) ? val : [String(val)];
    return texts.some((t) => t.includes('{stagedFiles}') || t.includes('{matchedStagedFiles}'));
  });
}

function parameterNeedsChanged(
  params: Readonly<Record<string, PluginParameterValue>> | undefined,
): boolean {
  if (!params) return false;
  return Object.values(params).some((val) => {
    const texts = Array.isArray(val) ? val : [String(val)];
    return texts.some(
      (t) =>
        t.includes('{changedFiles}') ||
        t.includes('{matchedChangedFiles}') ||
        t.includes('{baseRef}') ||
        t.includes('{mergeBase}'),
    );
  });
}

function expandPluginParameters(
  params: Readonly<Record<string, PluginParameterValue>> | undefined,
  ctx: TokenContext,
): Record<string, PluginParameterValue> {
  if (!params) return {};
  const out: Record<string, PluginParameterValue> = {};
  for (const [key, val] of Object.entries(params)) {
    if (typeof val === 'string') {
      if (val === '{stagedFiles}') out[key] = ctx.getStagedFiles();
      else if (val === '{changedFiles}') out[key] = ctx.getChangedFiles();
      else if (val === '{matchedStagedFiles}') out[key] = ctx.matchedStagedFiles;
      else if (val === '{matchedChangedFiles}') out[key] = ctx.matchedChangedFiles;
      else out[key] = expandScalarTokens(val, ctx);
    } else if (Array.isArray(val)) {
      const list: string[] = [];
      for (const item of val) {
        if (item === '{stagedFiles}') list.push(...ctx.getStagedFiles());
        else if (item === '{changedFiles}') list.push(...ctx.getChangedFiles());
        else if (item === '{matchedStagedFiles}') list.push(...ctx.matchedStagedFiles);
        else if (item === '{matchedChangedFiles}') list.push(...ctx.matchedChangedFiles);
        else list.push(expandScalarTokens(item, ctx));
      }
      out[key] = list;
    } else {
      out[key] = val;
    }
  }
  return out;
}

function resolveModulePath(repoRoot: string, specifier: string, stepId: string): string {
  if (path.isAbsolute(specifier)) {
    throw new HookRunnerError(
      `step "${stepId}": module path must be relative to the repository root, got "${specifier}".`,
      ExitCode.Usage,
    );
  }
  const root = path.resolve(repoRoot);
  const resolved = path.resolve(root, specifier);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new HookRunnerError(
      `step "${stepId}": module path "${specifier}" escapes the repository root.`,
      ExitCode.Usage,
    );
  }
  return resolved;
}

function summarizeCounts(steps: readonly StepReport[]): HookRunCounts {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let cancelled = 0;
  let dryRun = 0;
  for (const step of steps) {
    if (step.status === 'passed') passed++;
    else if (step.status === 'failed') failed++;
    else if (step.status === 'skipped') skipped++;
    else if (step.status === 'cancelled') cancelled++;
    else if (step.status === 'dry-run') dryRun++;
  }
  return {
    total: steps.length,
    passed,
    failed,
    skipped,
    cancelled,
    dryRun,
  };
}

function statusGlyph(status: StepReport['status']): string {
  switch (status) {
    case 'passed':
      return '✓';
    case 'failed':
      return '✗';
    case 'skipped':
      return '↷';
    case 'cancelled':
      return '⊘';
    case 'dry-run':
      return '•';
  }
}

function formatHumanReport(report: HookRunReport): string[] {
  const headlineMark = report.ok ? '✓' : '✗';
  const summaryParts = [
    `${report.counts.passed} passed`,
    `${report.counts.skipped} skipped`,
    `${report.counts.failed} failed`,
    ...(report.counts.cancelled > 0 ? [`${report.counts.cancelled} cancelled`] : []),
    ...(report.counts.dryRun > 0 ? [`${report.counts.dryRun} dry-run`] : []),
  ];
  const lines = [
    `${headlineMark} ${PLUGIN_NAME}: ${report.hook} ${report.ok ? 'succeeded' : 'failed'} ` +
      `in ${Math.round(report.totalDurationMs)}ms (${summaryParts.join(', ')})`,
  ];
  if (report.skippedByEnv !== undefined) {
    lines.push(`  skipped entire hook via $${report.skippedByEnv}`);
  }
  for (const step of report.steps) {
    const label = step.parallel ? `[${step.stageName}] ${step.id}` : step.id;
    const ms = `${Math.round(step.durationMs)}ms`.padStart(7);
    lines.push(`  ${statusGlyph(step.status)} ${label.padEnd(32)} ${ms}  ${step.detail}`);
    if (step.status === 'failed' && step.output) {
      for (const errLine of step.output.trim().split('\n').slice(-12)) {
        lines.push(`      ${errLine}`);
      }
    }
  }
  return lines;
}

async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  shouldStop: () => boolean,
  worker: (item: T, index: number) => Promise<void>,
  onSkippedByStop: (item: T, index: number) => void,
): Promise<void> {
  let cursor = 0;
  const width = Math.max(1, Math.min(concurrency, items.length));
  const runners = Array.from({ length: width }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx]!;
      if (shouldStop()) {
        onSkippedByStop(item, idx);
        continue;
      }
      await worker(item, idx);
    }
  });
  await Promise.all(runners);
}

export async function runHookPipeline(
  input: RunHookPipelineInput,
): Promise<RunHookPipelineOutcome> {
  const { rushConfiguration, options, io } = input;
  const repoRoot = rushConfiguration.rushJsonFolder;
  const invokedFolder = input.invokedFolder ?? repoRoot;
  const env = input.env ?? process.env;
  const json = input.json === true;
  const dryRun = input.dryRun === true;

  const resolvedJsonFile =
    input.jsonFile === undefined ? undefined : path.resolve(invokedFolder, input.jsonFile);
  if (resolvedJsonFile !== undefined) {
    const refusal = jsonFileRefusal(resolvedJsonFile);
    if (refusal !== undefined) {
      io.err(`${PLUGIN_NAME}: ${refusal}`);
      return { exitCode: ExitCode.Usage, report: null };
    }
  }

  let report: HookRunReport | null = null;
  let exitCode: ExitCode = ExitCode.Ok;
  let failure: string | undefined;

  try {
    const hookName = input.hookName?.trim();
    if (!hookName) {
      throw new HookRunnerError(
        'Missing hook name. Pass `--hook <name>` (for example `rush hook-run --hook pre-commit`), ' +
          'or invoke `rush pre-commit` / `rush pre-push`.',
        ExitCode.Usage,
      );
    }

    const hookDef: HookDefinition | undefined = options.hooks?.[hookName];
    if (!hookDef) {
      const configured = Object.keys(options.hooks ?? {});
      const hint =
        configured.length > 0
          ? `Configured hooks: ${configured.join(', ')}.`
          : `No hooks are configured in ${OPTIONS_FILE}.`;
      throw new HookRunnerError(`Hook "${hookName}" is not defined. ${hint}`, ExitCode.Usage);
    }

    const rawMode = input.mode ?? hookDef.mode ?? 'fail-fast';
    if (!HOOK_MODES.includes(rawMode as HookMode)) {
      throw new HookRunnerError(
        `--mode must be "fail-fast" or "collect-all", got "${rawMode}".`,
        ExitCode.Usage,
      );
    }
    const mode = rawMode as HookMode;
    const baseRefConfig = input.base ?? hookDef.baseRef ?? options.baseRef;
    const fetchRequested = input.fetch === true || hookDef.fetch === true;

    const pipelineStart = process.hrtime.bigint();
    const gitClient = new Git(input.exec ?? defaultExec, repoRoot);
    const sharedGit = new SharedGitContext(
      gitClient,
      baseRefConfig,
      rushConfiguration.repositoryDefaultFullyQualifiedRemoteBranch,
      fetchRequested,
      io,
      PLUGIN_NAME,
    );

    const stages = flattenStages(hookDef.stages);

    // Whole-hook environment skip (`options.skipEnv` or `hook.skipEnv`).
    const activeHookSkipEnv =
      options.skipEnv && isEnvTruthy(env[options.skipEnv])
        ? options.skipEnv
        : hookDef.skipEnv && isEnvTruthy(env[hookDef.skipEnv])
          ? hookDef.skipEnv
          : undefined;

    if (activeHookSkipEnv !== undefined) {
      const skippedSteps: StepReport[] = stages.flatMap((stage) =>
        stage.steps.map((step) => ({
          id: step.id,
          kind: step.kind,
          stageName: stage.stageName,
          parallel: stage.parallel,
          status: 'skipped' as const,
          exitCode: 0,
          durationMs: 0,
          skipReason: 'hook-skipped' as const,
          detail: `skipped via $${activeHookSkipEnv}`,
        })),
      );
      const totalDurationMs = Number(process.hrtime.bigint() - pipelineStart) / 1e6;
      report = {
        hook: hookName,
        mode,
        dryRun,
        ok: true,
        skippedByEnv: activeHookSkipEnv,
        totalDurationMs,
        git: sharedGit.summary(),
        counts: summarizeCounts(skippedSteps),
        steps: skippedSteps,
      };
      if (json) io.out(JSON.stringify(report, null, 2));
      else for (const line of formatHumanReport(report)) io.out(line);

      if (resolvedJsonFile !== undefined) {
        exitCode = writeResultFile(
          resolvedJsonFile,
          ExitCode.Ok,
          report,
          undefined,
          !json,
          io,
        ) as ExitCode;
      }
      return { exitCode, report };
    }

    const childRunner = input.childRunner ?? defaultChildRunner;
    const siblingDispatcher =
      input.siblingDispatcher ?? new DefaultSiblingPluginDispatcher(rushConfiguration);
    const moduleLoader = input.moduleLoader ?? defaultModuleLoader;

    const stepReports: StepReport[] = [];
    let failedSoFar = false;

    const executeOneStep = async (
      step: StepDefinition,
      stageName: string,
      isParallel: boolean,
    ): Promise<StepReport> => {
      const stepStart = process.hrtime.bigint();
      if (step.skipEnv && isEnvTruthy(env[step.skipEnv])) {
        return {
          id: step.id,
          kind: step.kind,
          stageName,
          parallel: isParallel,
          status: 'skipped',
          exitCode: 0,
          durationMs: Number(process.hrtime.bigint() - stepStart) / 1e6,
          skipReason: 'env',
          detail: `skipped via $${step.skipEnv}`,
        };
      }

      const isExcluded = compileGlobs(step.excludeGlobs ?? []);
      let matchedStagedFiles: string[] = [];
      let matchedChangedFiles: string[] = [];
      const hasStagedPred = (step.whenStagedGlobs?.length ?? 0) > 0;
      const hasChangedPred = (step.whenChangedGlobs?.length ?? 0) > 0;

      if (hasStagedPred) {
        const matchStaged = compileGlobs(step.whenStagedGlobs!);
        matchedStagedFiles = sharedGit
          .stagedFiles()
          .filter((f) => !isExcluded(f) && matchStaged(f));
      }
      if (hasChangedPred) {
        const matchChanged = compileGlobs(step.whenChangedGlobs!);
        matchedChangedFiles = sharedGit
          .changedFiles()
          .filter((f) => !isExcluded(f) && matchChanged(f));
      }

      if (hasStagedPred || hasChangedPred) {
        const anyMatched =
          (hasStagedPred && matchedStagedFiles.length > 0) ||
          (hasChangedPred && matchedChangedFiles.length > 0);
        if (!anyMatched) {
          const scopeDesc =
            hasStagedPred && hasChangedPred
              ? 'staged or changed'
              : hasStagedPred
                ? 'staged'
                : 'changed';
          return {
            id: step.id,
            kind: step.kind,
            stageName,
            parallel: isParallel,
            status: 'skipped',
            exitCode: 0,
            durationMs: Number(process.hrtime.bigint() - stepStart) / 1e6,
            skipReason: 'no-matching-files',
            matchedStagedCount: matchedStagedFiles.length,
            matchedChangedCount: matchedChangedFiles.length,
            detail: `skipped (0 matching ${scopeDesc} files)`,
          };
        }
      }

      if (dryRun) {
        return {
          id: step.id,
          kind: step.kind,
          stageName,
          parallel: isParallel,
          status: 'dry-run',
          exitCode: 0,
          durationMs: Number(process.hrtime.bigint() - stepStart) / 1e6,
          ...(hasStagedPred ? { matchedStagedCount: matchedStagedFiles.length } : {}),
          ...(hasChangedPred ? { matchedChangedCount: matchedChangedFiles.length } : {}),
          detail: `would run (${step.kind})`,
        };
      }

      // Eagerly resolve changed/staged if tokens or module context require them.
      if (step.kind === 'command') {
        if (stepReferencesStaged(step.args)) sharedGit.stagedFiles();
        if (stepReferencesChanged(step.args)) sharedGit.changedFiles();
      } else if (step.kind === 'globalPlugin') {
        if (parameterNeedsStaged(step.parameters)) sharedGit.stagedFiles();
        if (parameterNeedsChanged(step.parameters)) sharedGit.changedFiles();
      }

      const baseInfo = sharedGit.baseInfo();
      const tokenCtx: TokenContext = {
        hookName,
        repoRoot,
        ...(baseInfo.base === undefined ? {} : { baseRef: baseInfo.base }),
        ...(baseInfo.mergeBase === undefined ? {} : { mergeBase: baseInfo.mergeBase }),
        getStagedFiles: () => sharedGit.stagedFiles().filter((f) => !isExcluded(f)),
        getChangedFiles: () => sharedGit.changedFiles().filter((f) => !isExcluded(f)),
        matchedStagedFiles,
        matchedChangedFiles,
      };

      if (step.kind === 'globalPlugin') {
        const expandedParams = expandPluginParameters(step.parameters, tokenCtx);
        const res = await siblingDispatcher.dispatch({
          commandName: step.commandName,
          ...(step.pluginName === undefined ? {} : { pluginName: step.pluginName }),
          parameters: expandedParams,
        });
        const ok = res.exitCode === 0;
        return {
          id: step.id,
          kind: step.kind,
          stageName,
          parallel: isParallel,
          status: ok ? 'passed' : 'failed',
          exitCode: res.exitCode,
          durationMs: Number(process.hrtime.bigint() - stepStart) / 1e6,
          ...(hasStagedPred ? { matchedStagedCount: matchedStagedFiles.length } : {}),
          ...(hasChangedPred ? { matchedChangedCount: matchedChangedFiles.length } : {}),
          detail: res.detail,
          ...(res.output ? { output: res.output } : {}),
        };
      }

      if (step.kind === 'module') {
        const resolvedMod = resolveModulePath(repoRoot, step.module, step.id);
        const exportName = step.exportName ?? 'default';
        const handler = await moduleLoader(resolvedMod, exportName);
        const stepLines: string[] = [];
        const stepIo: Io = {
          out: (line) => stepLines.push(line),
          err: (line) => stepLines.push(line),
        };
        const stagedForMod = hasStagedPred ? sharedGit.stagedFiles() : [];
        const changedForMod = hasChangedPred ? sharedGit.changedFiles() : [];
        const updatedBase = sharedGit.baseInfo();

        let stepExit = 0;
        let detail = `${step.module}#${exportName} passed`;
        try {
          const outcome = await handler({
            stepId: step.id,
            hookName,
            repoRoot,
            rushConfiguration,
            stagedFiles: stagedForMod,
            changedFiles: changedForMod,
            matchedStagedFiles,
            matchedChangedFiles,
            ...(updatedBase.base === undefined ? {} : { baseRef: updatedBase.base }),
            ...(updatedBase.mergeBase === undefined ? {} : { mergeBase: updatedBase.mergeBase }),
            ...(step.options === undefined ? {} : { options: step.options }),
            io: stepIo,
          });
          if (typeof outcome === 'number') {
            stepExit = outcome;
            detail = stepExit === 0 ? detail : `${step.module} exited ${stepExit}`;
          } else if (typeof outcome === 'object' && outcome !== null) {
            stepExit = outcome.ok ? 0 : (outcome.exitCode ?? 1);
            detail = outcome.detail ?? (outcome.ok ? detail : `${step.module} failed`);
          }
        } catch (err) {
          stepExit = 1;
          const msg = err instanceof Error ? err.message : String(err);
          stepLines.push(msg);
          detail = msg;
        }

        const output = stepLines.join('\n');
        return {
          id: step.id,
          kind: step.kind,
          stageName,
          parallel: isParallel,
          status: stepExit === 0 ? 'passed' : 'failed',
          exitCode: stepExit,
          durationMs: Number(process.hrtime.bigint() - stepStart) / 1e6,
          ...(hasStagedPred ? { matchedStagedCount: matchedStagedFiles.length } : {}),
          ...(hasChangedPred ? { matchedChangedCount: matchedChangedFiles.length } : {}),
          detail,
          ...(output ? { output } : {}),
        };
      }

      const cwd = resolveStepCwd(repoRoot, step.cwd, step.id);
      const args = expandCommandArgs(step.args ?? [], tokenCtx);
      const timeoutMs = step.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const childEnv: Record<string, string> = {
        RUSH_HOOK_NAME: hookName,
        RUSH_REPO_ROOT: repoRoot,
        ...step.env,
      };
      const childResult = await childRunner(step.command, args, {
        cwd,
        env: childEnv,
        timeoutMs,
      });

      const combinedOutput = [childResult.stdout.trim(), childResult.stderr.trim()]
        .filter((s) => s.length > 0)
        .join('\n');
      if (childResult.error) {
        return {
          id: step.id,
          kind: step.kind,
          stageName,
          parallel: isParallel,
          status: 'failed',
          exitCode: 1,
          durationMs: Number(process.hrtime.bigint() - stepStart) / 1e6,
          detail: `failed to spawn ${step.command}: ${childResult.error.message}`,
          ...(combinedOutput ? { output: combinedOutput } : {}),
        };
      }
      if (childResult.timedOut) {
        return {
          id: step.id,
          kind: step.kind,
          stageName,
          parallel: isParallel,
          status: 'failed',
          exitCode: 124,
          durationMs: Number(process.hrtime.bigint() - stepStart) / 1e6,
          timedOut: true,
          detail: `timed out after ${timeoutMs}ms`,
          ...(combinedOutput ? { output: combinedOutput } : {}),
        };
      }
      const code = childResult.status ?? 1;
      return {
        id: step.id,
        kind: step.kind,
        stageName,
        parallel: isParallel,
        status: code === 0 ? 'passed' : 'failed',
        exitCode: code,
        durationMs: Number(process.hrtime.bigint() - stepStart) / 1e6,
        ...(hasStagedPred ? { matchedStagedCount: matchedStagedFiles.length } : {}),
        ...(hasChangedPred ? { matchedChangedCount: matchedChangedFiles.length } : {}),
        detail: code === 0 ? `${step.command} passed` : `${step.command} exited ${code}`,
        ...(combinedOutput ? { output: combinedOutput } : {}),
      };
    };

    for (const stage of stages) {
      if (mode === 'fail-fast' && failedSoFar) {
        for (const step of stage.steps) {
          stepReports.push({
            id: step.id,
            kind: step.kind,
            stageName: stage.stageName,
            parallel: stage.parallel,
            status: 'cancelled',
            exitCode: 0,
            durationMs: 0,
            skipReason: 'fail-fast',
            detail: 'not started (fail-fast after earlier failure)',
          });
        }
        continue;
      }

      if (!stage.parallel) {
        const step = stage.steps[0]!;
        const stepReport = await executeOneStep(step, stage.stageName, false);
        stepReports.push(stepReport);
        if (stepReport.status === 'failed') failedSoFar = true;
        if (step.refreshGitAfter && stepReport.status === 'passed') {
          sharedGit.invalidate();
        }
        continue;
      }

      const stageResults: Array<StepReport | undefined> = Array.from(
        { length: stage.steps.length },
        () => undefined,
      );
      const concurrency = stage.maxConcurrency ?? stage.steps.length;
      await runPool(
        stage.steps,
        concurrency,
        () => mode === 'fail-fast' && failedSoFar,
        async (step, idx) => {
          const result = await executeOneStep(step, stage.stageName, true);
          stageResults[idx] = result;
          if (result.status === 'failed') failedSoFar = true;
        },
        (step, idx) => {
          stageResults[idx] = {
            id: step.id,
            kind: step.kind,
            stageName: stage.stageName,
            parallel: true,
            status: 'cancelled',
            exitCode: 0,
            durationMs: 0,
            skipReason: 'fail-fast',
            detail: 'not started (fail-fast after parallel peer failure)',
          };
        },
      );

      let shouldInvalidate = false;
      for (let i = 0; i < stage.steps.length; i++) {
        const res = stageResults[i]!;
        stepReports.push(res);
        if (stage.steps[i]!.refreshGitAfter && res.status === 'passed') {
          shouldInvalidate = true;
        }
      }
      if (shouldInvalidate) sharedGit.invalidate();
    }

    const totalDurationMs = Number(process.hrtime.bigint() - pipelineStart) / 1e6;
    const counts = summarizeCounts(stepReports);
    const ok = counts.failed === 0;
    exitCode = ok ? ExitCode.Ok : ExitCode.StepFailed;

    report = {
      hook: hookName,
      mode,
      dryRun,
      ok,
      totalDurationMs,
      git: sharedGit.summary(),
      counts,
      steps: stepReports,
    };

    if (json) {
      io.out(JSON.stringify(report, null, 2));
    } else {
      for (const line of formatHumanReport(report)) io.out(line);
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    io.err(`${PLUGIN_NAME}: ${failure}`);
    exitCode = error instanceof HookRunnerError ? error.exitCode : ExitCode.StepFailed;
  }

  if (resolvedJsonFile !== undefined) {
    exitCode = writeResultFile(resolvedJsonFile, exitCode, report, failure, !json, io) as ExitCode;
  }

  return { exitCode, report };
}
