/**
 * `rush operation-priority`: workspace diagnostics, critical-path explanation, and telemetry
 * configuration generator (`--validate`, `--from-telemetry <dir>`, `--explain`).
 *
 * Runs in-process as a `globalPlugin` command with zero runtime dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';

import { parseJsonc } from './jsonc.js';
import { jsonFileRefusal, writeResultFile } from './jsonFile.js';
import { readOptions, type OperationPriorityOptions, type SlotWeightsByPhase } from './options.js';
import { compareOrdinal } from './order.js';
import {
  displayName,
  planIterationPriorities,
  restoreWeights,
  type ExecutionRecordLike,
  type PrioritiesByPhase,
  type SkippedPhase,
} from './priority.js';

export const OPTIONS_FILE = 'common/config/rush-plugins/rush-operation-priority-plugin.json';
const UNKNOWN_VERSION = '(unknown)';

export const enum ExitCode {
  Ok = 0,
  PublicationFailed = 1,
  Usage = 2,
}

export interface RushProjectLike {
  readonly packageName: string;
  readonly projectFolder: string;
  readonly decoupledLocalDependencies?: ReadonlySet<string> | readonly string[];
  readonly dependencyProjects?: Iterable<{ readonly packageName: string }>;
  readonly packageJson?: {
    readonly scripts?: Readonly<Record<string, string | undefined>>;
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly devDependencies?: Readonly<Record<string, string>>;
    readonly optionalDependencies?: Readonly<Record<string, string>>;
  };
}

export interface WorkspaceConfigurationLike {
  readonly rushJsonFolder?: string;
  readonly commonRushConfigFolder?: string;
  readonly rushConfigurationJson?: { readonly rushVersion?: string } | undefined;
  readonly projects?: ReadonlyArray<RushProjectLike>;
}

export interface CommandIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export interface PhaseDefinition {
  readonly name: string;
  readonly selfDependencies: readonly string[];
  readonly upstreamDependencies: readonly string[];
}

interface WorkspaceProject {
  readonly packageName: string;
  readonly projectFolder: string;
  readonly scripts: Readonly<Record<string, string>>;
  readonly dependencies: readonly string[];
}

interface WorkspaceModel {
  readonly repoRoot: string;
  readonly rushVersion: string;
  readonly projects: ReadonlyMap<string, WorkspaceProject>;
  readonly phases: ReadonlyMap<string, PhaseDefinition>;
  readonly phasedCommands: ReadonlyMap<string, readonly string[]>;
}

interface RawCommandLineJson {
  readonly phases?: ReadonlyArray<{
    readonly name?: unknown;
    readonly dependencies?: {
      readonly self?: unknown;
      readonly upstream?: unknown;
    };
  }>;
  readonly commands?: ReadonlyArray<{
    readonly commandKind?: unknown;
    readonly name?: unknown;
    readonly phases?: unknown;
  }>;
}

interface RawRushJson {
  readonly rushVersion?: unknown;
  readonly projects?: ReadonlyArray<{
    readonly packageName?: unknown;
    readonly projectFolder?: unknown;
    readonly decoupledLocalDependencies?: unknown;
  }>;
}

function normalizePhaseName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  return trimmed.startsWith('_phase:') ? trimmed : `_phase:${trimmed}`;
}

function stringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}

function loadProjectScriptsAndDeps(
  projectFolder: string,
  knownProjectNames: ReadonlySet<string>,
  decoupled: ReadonlySet<string>,
  inlinePkg?: RushProjectLike['packageJson'],
): { scripts: Record<string, string>; deps: string[] } {
  let pkg = inlinePkg;
  if (!pkg) {
    const pkgPath = path.join(projectFolder, 'package.json');
    if (fs.existsSync(pkgPath)) {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as RushProjectLike['packageJson'];
    }
  }
  const scripts: Record<string, string> = {};
  for (const [name, value] of Object.entries(pkg?.scripts ?? {})) {
    if (typeof value === 'string') scripts[name] = value;
  }
  const depSet = new Set<string>();
  for (const section of [pkg?.dependencies, pkg?.devDependencies, pkg?.optionalDependencies]) {
    for (const [depName, spec] of Object.entries(section ?? {})) {
      if (decoupled.has(depName) || !knownProjectNames.has(depName)) continue;
      if (typeof spec === 'string') depSet.add(depName);
    }
  }
  return { scripts, deps: [...depSet].sort(compareOrdinal) };
}

/** Builds an in-memory workspace model from Rush's configuration (with disk fallback for tests). */
export function loadWorkspaceModel(
  rushConfiguration: WorkspaceConfigurationLike,
  fallbackRoot?: string,
): WorkspaceModel {
  const repoRoot = rushConfiguration.rushJsonFolder ?? fallbackRoot ?? process.cwd();
  const rushConfigFolder =
    rushConfiguration.commonRushConfigFolder ?? path.join(repoRoot, 'common', 'config', 'rush');

  let rushVersion = rushConfiguration.rushConfigurationJson?.rushVersion;
  let rawProjects = rushConfiguration.projects;

  if (!rawProjects || rushVersion === undefined) {
    const rushJsonPath = path.join(repoRoot, 'rush.json');
    if (fs.existsSync(rushJsonPath)) {
      const parsed = parseJsonc<RawRushJson>(fs.readFileSync(rushJsonPath, 'utf8'));
      if (rushVersion === undefined && typeof parsed.rushVersion === 'string') {
        rushVersion = parsed.rushVersion;
      }
      if (!rawProjects && Array.isArray(parsed.projects)) {
        rawProjects = parsed.projects
          .filter(
            (
              p,
            ): p is {
              packageName: string;
              projectFolder: string;
              decoupledLocalDependencies?: readonly string[];
            } => typeof p?.packageName === 'string' && typeof p?.projectFolder === 'string',
          )
          .map((p) => ({
            packageName: p.packageName,
            projectFolder: path.resolve(repoRoot, p.projectFolder),
            decoupledLocalDependencies: stringArray(p.decoupledLocalDependencies),
          }));
      }
    }
  }

  const projectList = rawProjects ?? [];
  const knownNames = new Set(projectList.map((p) => p.packageName));
  const projects = new Map<string, WorkspaceProject>();

  for (const proj of [...projectList].sort((a, b) =>
    compareOrdinal(a.packageName, b.packageName),
  )) {
    const absFolder = path.isAbsolute(proj.projectFolder)
      ? proj.projectFolder
      : path.resolve(repoRoot, proj.projectFolder);
    const decoupled = new Set<string>(
      proj.decoupledLocalDependencies ? [...proj.decoupledLocalDependencies] : [],
    );
    const { scripts, deps } = loadProjectScriptsAndDeps(
      absFolder,
      knownNames,
      decoupled,
      proj.packageJson,
    );
    const resolvedDeps = proj.dependencyProjects
      ? [...new Set(Array.from(proj.dependencyProjects, (d) => d.packageName))]
          .filter((name) => knownNames.has(name) && !decoupled.has(name))
          .sort(compareOrdinal)
      : deps;
    projects.set(proj.packageName, {
      packageName: proj.packageName,
      projectFolder: absFolder,
      scripts,
      dependencies: resolvedDeps,
    });
  }

  const phases = new Map<string, PhaseDefinition>();
  const phasedCommands = new Map<string, readonly string[]>();
  const commandLinePath = path.join(rushConfigFolder, 'command-line.json');
  if (fs.existsSync(commandLinePath)) {
    const cmdLine = parseJsonc<RawCommandLineJson>(fs.readFileSync(commandLinePath, 'utf8'));
    for (const phase of cmdLine.phases ?? []) {
      if (typeof phase?.name !== 'string') continue;
      phases.set(phase.name, {
        name: phase.name,
        selfDependencies: stringArray(phase.dependencies?.self),
        upstreamDependencies: stringArray(phase.dependencies?.upstream),
      });
    }
    for (const cmd of cmdLine.commands ?? []) {
      if (cmd?.commandKind === 'phased' && typeof cmd.name === 'string') {
        phasedCommands.set(cmd.name, stringArray(cmd.phases));
      }
    }
  }
  if (!phases.has('_phase:build')) {
    phases.set('_phase:build', {
      name: '_phase:build',
      selfDependencies: [],
      upstreamDependencies: ['_phase:build'],
    });
  }
  if (!phasedCommands.has('build')) {
    phasedCommands.set('build', ['_phase:build']);
  }

  return {
    repoRoot,
    rushVersion: rushVersion ?? UNKNOWN_VERSION,
    projects,
    phases,
    phasedCommands,
  };
}

// ---------------------------------------------------------------------------
// 1. --validate
// ---------------------------------------------------------------------------

export type ValidationIssueCode =
  | 'MISSING_OPTIONS'
  | 'INVALID_OPTIONS'
  | 'EMPTY_SUPPORTED_VERSIONS'
  | 'UNKNOWN_PHASE'
  | 'UNKNOWN_PROJECT'
  | 'MISSING_PHASE_SCRIPT';

export interface ValidationIssue {
  readonly code: ValidationIssueCode;
  readonly source: 'options' | 'priorities' | 'slotWeights' | 'minParallelism';
  readonly phase?: string;
  readonly packageName?: string;
  readonly message: string;
}

export interface ValidateReport {
  readonly mode: 'validate';
  readonly optionsFile: string;
  readonly valid: boolean;
  readonly rushVersion: string;
  readonly rushVersionSupported: boolean;
  readonly checkedPriorities: number;
  readonly checkedSlotWeights: number;
  readonly issues: readonly ValidationIssue[];
}

export function validatePriorityConfig(
  rawOptions: unknown,
  workspace: WorkspaceModel,
): ValidateReport {
  const issues: ValidationIssue[] = [];
  const parsed = readOptions(rawOptions);
  if (!parsed.ok) {
    for (const problem of parsed.problems) {
      issues.push({ code: 'INVALID_OPTIONS', source: 'options', message: problem });
    }
    return {
      mode: 'validate',
      optionsFile: OPTIONS_FILE,
      valid: false,
      rushVersion: workspace.rushVersion,
      rushVersionSupported: false,
      checkedPriorities: 0,
      checkedSlotWeights: 0,
      issues,
    };
  }

  const { options } = parsed;
  if (Object.keys(options).length === 0) {
    issues.push({
      code: 'MISSING_OPTIONS',
      source: 'options',
      message: `${OPTIONS_FILE} is missing or empty; add supportedRushVersions and priorities`,
    });
    return {
      mode: 'validate',
      optionsFile: OPTIONS_FILE,
      valid: false,
      rushVersion: workspace.rushVersion,
      rushVersionSupported: false,
      checkedPriorities: 0,
      checkedSlotWeights: 0,
      issues,
    };
  }

  const supported = options.supportedRushVersions ?? [];
  if (supported.length === 0) {
    issues.push({
      code: 'EMPTY_SUPPORTED_VERSIONS',
      source: 'options',
      message: '"supportedRushVersions" must list at least one verified Rush version',
    });
  }
  const rushVersionSupported = supported.includes(workspace.rushVersion);

  if (options.minParallelism !== undefined && typeof options.minParallelism === 'object') {
    for (const phase of Object.keys(options.minParallelism).sort(compareOrdinal)) {
      if (!workspace.phases.has(phase)) {
        issues.push({
          code: 'UNKNOWN_PHASE',
          source: 'minParallelism',
          phase,
          message: `phase "${phase}" in minParallelism is not defined in command-line.json`,
        });
      }
    }
  }

  const checkTable = (
    table: Readonly<Record<string, Readonly<Record<string, number>>>> | undefined,
    source: 'priorities' | 'slotWeights',
  ): number => {
    if (!table) return 0;
    let checked = 0;
    for (const phase of Object.keys(table).sort(compareOrdinal)) {
      const byPkg = table[phase]!;
      const phaseKnown = workspace.phases.has(phase);
      if (!phaseKnown) {
        issues.push({
          code: 'UNKNOWN_PHASE',
          source,
          phase,
          message: `phase "${phase}" in ${source} is not defined in command-line.json`,
        });
      }
      for (const packageName of Object.keys(byPkg).sort(compareOrdinal)) {
        checked++;
        const project = workspace.projects.get(packageName);
        if (!project) {
          issues.push({
            code: 'UNKNOWN_PROJECT',
            source,
            phase,
            packageName,
            message: `package "${packageName}" in ${source}.${phase} is not registered in rush.json`,
          });
          continue;
        }
        if (phaseKnown && (project.scripts[phase] ?? '').trim().length === 0) {
          issues.push({
            code: 'MISSING_PHASE_SCRIPT',
            source,
            phase,
            packageName,
            message: `package "${packageName}" in ${source}.${phase} defines no non-empty "${phase}" script in package.json`,
          });
        }
      }
    }
    return checked;
  };

  const checkedPriorities = checkTable(options.priorities, 'priorities');
  const checkedSlotWeights = checkTable(options.slotWeights, 'slotWeights');

  return {
    mode: 'validate',
    optionsFile: OPTIONS_FILE,
    valid: issues.length === 0,
    rushVersion: workspace.rushVersion,
    rushVersionSupported,
    checkedPriorities,
    checkedSlotWeights,
    issues,
  };
}

// ---------------------------------------------------------------------------
// 2. --from-telemetry <dir>
// ---------------------------------------------------------------------------

const NON_EXECUTED_STATUSES: ReadonlySet<string> = new Set([
  'fromcache',
  'from cache',
  'skipped',
  'noop',
  'no-op',
  'blocked',
  'aborted',
]);

function walkJsonFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkJsonFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      results.push(full);
    }
  }
  return results.sort(compareOrdinal);
}

function parseOperationKey(
  rawKey: string,
  fallbackCommandName?: string,
): { packageName: string; phaseName: string } | undefined {
  const match = /^(.+) \(([^()]+)\)$/.exec(rawKey.trim());
  if (match) {
    const [, pkg = '', shortPhase = ''] = match;
    return {
      packageName: pkg,
      phaseName: normalizePhaseName(shortPhase),
    };
  }
  if (fallbackCommandName && rawKey.trim().length > 0) {
    return {
      packageName: rawKey.trim(),
      phaseName: normalizePhaseName(fallbackCommandName),
    };
  }
  return undefined;
}

function extractDurationSeconds(record: Record<string, unknown>): number | undefined {
  if (
    typeof record.nonCachedDurationMs === 'number' &&
    Number.isFinite(record.nonCachedDurationMs)
  ) {
    return record.nonCachedDurationMs / 1000;
  }
  if (typeof record.totalDurationMs === 'number' && Number.isFinite(record.totalDurationMs)) {
    return record.totalDurationMs / 1000;
  }
  if (typeof record.durationSeconds === 'number' && Number.isFinite(record.durationSeconds)) {
    return record.durationSeconds;
  }
  if (
    typeof record.startTimestampMs === 'number' &&
    typeof record.endTimestampMs === 'number' &&
    Number.isFinite(record.startTimestampMs) &&
    Number.isFinite(record.endTimestampMs) &&
    record.endTimestampMs >= record.startTimestampMs
  ) {
    return (record.endTimestampMs - record.startTimestampMs) / 1000;
  }
  return undefined;
}

function isExecutedResult(record: Record<string, unknown>): boolean {
  if (record.wasExecutedOnThisMachine === false) return false;
  if (typeof record.result === 'string') {
    const normalized = record.result.trim().toLowerCase();
    if (NON_EXECUTED_STATUSES.has(normalized)) return false;
  }
  return true;
}

function median(sortedAscending: readonly number[]): number {
  const n = sortedAscending.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1
    ? sortedAscending[mid]!
    : (sortedAscending[mid - 1]! + sortedAscending[mid]!) / 2;
}

export interface GenerateTelemetryInput {
  readonly telemetryDir: string;
  readonly minSeconds?: number;
  readonly phases?: readonly string[];
  readonly existingOptions?: OperationPriorityOptions;
  readonly workspace: WorkspaceModel;
}

export type GenerateTelemetryOutcome =
  | {
      readonly ok: true;
      readonly config: OperationPriorityOptions;
      readonly filesRead: number;
      readonly samplesUsed: number;
    }
  | { readonly ok: false; readonly error: string };

export function generateConfigFromTelemetry(
  input: GenerateTelemetryInput,
): GenerateTelemetryOutcome {
  const { telemetryDir, workspace, existingOptions } = input;
  const minSeconds = input.minSeconds ?? 2;
  const phaseFilter =
    input.phases && input.phases.length > 0
      ? new Set(input.phases.map(normalizePhaseName))
      : undefined;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(telemetryDir);
  } catch {
    return {
      ok: false,
      error: `--from-telemetry ${telemetryDir}: folder does not exist`,
    };
  }
  if (!stat.isDirectory()) {
    return {
      ok: false,
      error: `--from-telemetry ${telemetryDir}: path is not a folder`,
    };
  }

  const files = walkJsonFiles(telemetryDir);
  if (files.length === 0) {
    return {
      ok: false,
      error: `--from-telemetry ${telemetryDir}: no .json telemetry files found`,
    };
  }

  // phase -> packageName -> durations in seconds
  const samples = new Map<string, Map<string, number[]>>();
  let samplesUsed = 0;

  const recordSample = (phaseName: string, packageName: string, seconds: number): void => {
    if (seconds <= 0 || !Number.isFinite(seconds)) return;
    if (phaseFilter && !phaseFilter.has(phaseName)) return;
    if (workspace.projects.size > 0) {
      const proj = workspace.projects.get(packageName);
      if (!proj) return;
      if (workspace.phases.has(phaseName) && (proj.scripts[phaseName] ?? '').trim().length === 0) {
        return;
      }
    }
    let byPkg = samples.get(phaseName);
    if (!byPkg) {
      byPkg = new Map();
      samples.set(phaseName, byPkg);
    }
    let list = byPkg.get(packageName);
    if (!list) {
      list = [];
      byPkg.set(packageName, list);
    }
    list.push(seconds);
    samplesUsed++;
  };

  const ingestObject = (item: unknown): void => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return;
    const obj = item as Record<string, unknown>;
    if (
      typeof obj.operationResults === 'object' &&
      obj.operationResults !== null &&
      !Array.isArray(obj.operationResults)
    ) {
      const fallbackCmd = typeof obj.name === 'string' ? obj.name : undefined;
      for (const [opKey, rawOp] of Object.entries(
        obj.operationResults as Record<string, unknown>,
      )) {
        if (typeof rawOp !== 'object' || rawOp === null || Array.isArray(rawOp)) continue;
        const opRecord = rawOp as Record<string, unknown>;
        if (!isExecutedResult(opRecord)) continue;
        const dur = extractDurationSeconds(opRecord);
        if (dur === undefined) continue;
        const parsedKey = parseOperationKey(opKey, fallbackCmd);
        if (!parsedKey) continue;
        recordSample(parsedKey.phaseName, parsedKey.packageName, dur);
      }
      return;
    }

    // Flat per-operation record (e.g. exported CI telemetry rows)
    const pkgName =
      typeof obj.projectName === 'string'
        ? obj.projectName
        : typeof obj.packageName === 'string'
          ? obj.packageName
          : undefined;
    const rawPhase =
      typeof obj.phaseName === 'string'
        ? obj.phaseName
        : typeof obj.phase === 'string'
          ? obj.phase
          : undefined;
    if (pkgName && rawPhase && isExecutedResult(obj)) {
      const dur = extractDurationSeconds(obj);
      if (dur !== undefined) {
        recordSample(normalizePhaseName(rawPhase), pkgName, dur);
      }
    }
  };

  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      return {
        ok: false,
        error: `--from-telemetry: invalid JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (Array.isArray(parsed)) {
      for (const entry of parsed) ingestObject(entry);
    } else {
      ingestObject(parsed);
    }
  }

  const priorities: Record<string, Record<string, number>> = {};
  for (const phaseName of [...samples.keys()].sort(compareOrdinal)) {
    const byPkg = samples.get(phaseName)!;
    const entries: Array<[string, number]> = [];
    for (const [pkgName, durations] of byPkg.entries()) {
      durations.sort((a, b) => a - b);
      const p50 = Math.round(median(durations));
      if (p50 >= minSeconds) {
        entries.push([pkgName, p50]);
      }
    }
    entries.sort((a, b) => b[1] - a[1] || compareOrdinal(a[0], b[0]));
    if (entries.length > 0) {
      priorities[phaseName] = Object.fromEntries(entries);
    }
  }

  const supportedRushVersions =
    existingOptions?.supportedRushVersions && existingOptions.supportedRushVersions.length > 0
      ? [...existingOptions.supportedRushVersions]
      : workspace.rushVersion !== UNKNOWN_VERSION
        ? [workspace.rushVersion]
        : [];

  const config: OperationPriorityOptions = {
    ...(existingOptions?.$schema !== undefined ? { $schema: existingOptions.$schema } : {}),
    supportedRushVersions,
    source: `p50 non-cached operation duration from ${files.length} telemetry file(s) (${samplesUsed} executed operation sample(s), >= ${minSeconds}s)`,
    ...(existingOptions?.minParallelism !== undefined
      ? { minParallelism: existingOptions.minParallelism }
      : {}),
    ...(existingOptions?.cobuildJitter !== undefined
      ? { cobuildJitter: existingOptions.cobuildJitter }
      : {}),
    priorities,
    ...(existingOptions?.slotWeights !== undefined
      ? { slotWeights: existingOptions.slotWeights }
      : {}),
  };

  return { ok: true, config, filesRead: files.length, samplesUsed };
}

// ---------------------------------------------------------------------------
// 3. --explain
// ---------------------------------------------------------------------------

export interface ExplainedChainOperation {
  readonly name: string;
  readonly packageName: string;
  readonly phase: string;
  readonly sortWeight: number;
  readonly slotWeight: number;
  readonly criticalPathLength: number;
  readonly vanillaCriticalPathLength: number;
}

export interface BottleneckChain {
  readonly criticalPathLength: number;
  readonly vanillaCriticalPathLength: number;
  readonly hops: number;
  readonly operations: readonly ExplainedChainOperation[];
}

export interface ExplainReport {
  readonly mode: 'explain';
  readonly command?: string;
  readonly phases: readonly string[];
  readonly parallelism?: number;
  readonly totalOperations: number;
  readonly activeOperations: number;
  readonly noOpOperations: number;
  readonly prioritizedOperations: number;
  readonly slotWeightedOperations: number;
  readonly skippedPhases: readonly SkippedPhase[];
  readonly criticalPathLength: number;
  readonly vanillaCriticalPathLength: number;
  readonly topBottleneckChains: readonly BottleneckChain[];
  readonly topOperations: readonly ExplainedChainOperation[];
}

interface ExplainNode extends ExecutionRecordLike {
  readonly key: string;
  readonly name: string;
  readonly packageName: string;
  readonly phaseName: string;
  readonly isNoOp: boolean;
  readonly baseWeight: number;
  weight: number;
  sortWeight: number;
  slotWeight: number;
  criticalPathLength: number;
  vanillaCriticalPathLength: number;
  readonly dependencies: Set<ExplainNode>;
  readonly consumers: Set<ExplainNode>;
}

function expandPhases(
  seedPhases: readonly string[],
  knownPhases: ReadonlyMap<string, PhaseDefinition>,
): { ok: true; phases: string[] } | { ok: false; error: string } {
  const visited = new Set<string>();
  const stack = [...seedPhases];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    const def = knownPhases.get(current);
    if (!def) {
      return {
        ok: false,
        error: `unknown phase "${current}" (not defined in common/config/rush/command-line.json)`,
      };
    }
    visited.add(current);
    for (const dep of [...def.selfDependencies, ...def.upstreamDependencies]) {
      if (!visited.has(dep)) stack.push(dep);
    }
  }
  return { ok: true, phases: [...visited].sort(compareOrdinal) };
}

export interface ExplainInput {
  readonly workspace: WorkspaceModel;
  readonly options: OperationPriorityOptions;
  readonly commandName?: string;
  readonly phases?: readonly string[];
  readonly parallelism?: number;
  readonly top?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export type ExplainOutcome =
  | { readonly ok: true; readonly report: ExplainReport }
  | { readonly ok: false; readonly error: string };

export function explainPriorities(input: ExplainInput): ExplainOutcome {
  const { workspace, options, commandName, parallelism } = input;
  const topCount = input.top ?? 10;

  let seedPhases: readonly string[];
  if (input.phases && input.phases.length > 0) {
    seedPhases = input.phases.map(normalizePhaseName);
  } else if (commandName !== undefined) {
    const cmdPhases = workspace.phasedCommands.get(commandName);
    if (!cmdPhases) {
      return {
        ok: false,
        error: `--command "${commandName}" is not a phased command in common/config/rush/command-line.json`,
      };
    }
    seedPhases = cmdPhases;
  } else {
    const configured = new Set<string>([
      ...Object.keys(options.priorities ?? {}),
      ...Object.keys(options.slotWeights ?? {}),
    ]);
    const validConfigured = [...configured].filter((p) => workspace.phases.has(p));
    seedPhases = validConfigured.length > 0 ? validConfigured : [...workspace.phases.keys()];
  }

  const expanded = expandPhases(seedPhases, workspace.phases);
  if (!expanded.ok) return expanded;
  const phases = expanded.phases;

  const nodes = new Map<string, ExplainNode>();
  const nodeKey = (pkg: string, phase: string): string => `${pkg}\0${phase}`;

  for (const phaseName of phases) {
    for (const [packageName, proj] of workspace.projects) {
      const hasScript = (proj.scripts[phaseName] ?? '').trim().length > 0;
      const baseWeight = hasScript ? 1 : 0;
      const node: ExplainNode = {
        key: nodeKey(packageName, phaseName),
        name: displayName({
          associatedProject: { packageName },
          associatedPhase: { name: phaseName },
        }),
        packageName,
        phaseName,
        isNoOp: !hasScript,
        baseWeight,
        weight: baseWeight,
        sortWeight: baseWeight,
        slotWeight: baseWeight,
        criticalPathLength: 0,
        vanillaCriticalPathLength: 0,
        enabled: true,
        runner: { isNoOp: !hasScript },
        associatedProject: { packageName },
        associatedPhase: { name: phaseName },
        dependencies: new Set(),
        consumers: new Set(),
      };
      nodes.set(node.key, node);
    }
  }

  for (const phaseName of phases) {
    const phaseDef = workspace.phases.get(phaseName)!;
    for (const [packageName, proj] of workspace.projects) {
      const current = nodes.get(nodeKey(packageName, phaseName))!;
      for (const selfDep of phaseDef.selfDependencies) {
        const target = nodes.get(nodeKey(packageName, selfDep));
        if (target && target !== current) {
          current.dependencies.add(target);
          target.consumers.add(current);
        }
      }
      for (const upstreamPhase of phaseDef.upstreamDependencies) {
        for (const depPkg of proj.dependencies) {
          const target = nodes.get(nodeKey(depPkg, upstreamPhase));
          if (target && target !== current) {
            current.dependencies.add(target);
            target.consumers.add(current);
          }
        }
      }
    }
  }

  const computeCpl = (
    readWeight: (n: ExplainNode) => number,
    writeCpl: (n: ExplainNode, v: number) => void,
  ): Map<ExplainNode, ExplainNode | undefined> => {
    const memo = new Map<ExplainNode, number>();
    const visiting = new Set<ExplainNode>();
    const bestNext = new Map<ExplainNode, ExplainNode | undefined>();

    const visit = (node: ExplainNode): number => {
      const cached = memo.get(node);
      if (cached !== undefined) return cached;
      if (visiting.has(node)) return 0; // cycle guard
      visiting.add(node);
      let maxDownstream = 0;
      let chosen: ExplainNode | undefined;
      for (const consumer of node.consumers) {
        const sub = visit(consumer);
        if (
          sub > maxDownstream ||
          (sub === maxDownstream &&
            chosen !== undefined &&
            compareOrdinal(consumer.name, chosen.name) < 0)
        ) {
          maxDownstream = sub;
          chosen = consumer;
        } else if (chosen === undefined && sub > 0) {
          chosen = consumer;
        }
      }
      visiting.delete(node);
      const total = readWeight(node) + maxDownstream;
      memo.set(node, total);
      bestNext.set(node, chosen);
      writeCpl(node, total);
      return total;
    };

    for (const node of nodes.values()) visit(node);
    return bestNext;
  };

  computeCpl(
    (n) => n.baseWeight,
    (n, v) => {
      n.vanillaCriticalPathLength = v;
    },
  );

  const planned = planIterationPriorities(nodes.values(), options.priorities, {
    slotWeights: options.slotWeights,
    minParallelism: options.minParallelism,
    maxParallelism: parallelism,
    cobuildJitter: options.cobuildJitter,
    env: input.env,
  });

  for (const node of nodes.values()) {
    node.sortWeight = node.weight;
  }

  const bestConsumer = computeCpl(
    (n) => n.sortWeight,
    (n, v) => {
      n.criticalPathLength = v;
    },
  );

  restoreWeights(planned.applied, {
    maxParallelism: parallelism,
    slotWeights: options.slotWeights,
  });

  for (const node of nodes.values()) {
    node.slotWeight = node.weight;
  }

  let activeOperations = 0;
  let noOpOperations = 0;
  let maxCpl = 0;
  let maxVanillaCpl = 0;
  for (const node of nodes.values()) {
    if (node.isNoOp) {
      noOpOperations++;
    } else {
      activeOperations++;
    }
    if (node.criticalPathLength > maxCpl) maxCpl = node.criticalPathLength;
    if (node.vanillaCriticalPathLength > maxVanillaCpl) {
      maxVanillaCpl = node.vanillaCriticalPathLength;
    }
  }

  let prioritizedOperations = 0;
  let slotWeightedOperations = 0;
  for (const entry of planned.applied.values()) {
    if (!entry.slotOnly) prioritizedOperations++;
    if (entry.slotWeight !== undefined) slotWeightedOperations++;
  }

  // Root entry candidates for distinct critical chains: active nodes with no active dependency
  const hasActiveDep = (node: ExplainNode): boolean => {
    const seen = new Set<ExplainNode>();
    const stack = [...node.dependencies];
    while (stack.length > 0) {
      const dep = stack.pop()!;
      if (seen.has(dep)) continue;
      seen.add(dep);
      if (!dep.isNoOp) return true;
      for (const d of dep.dependencies) stack.push(d);
    }
    return false;
  };

  const toExplainedOp = (n: ExplainNode): ExplainedChainOperation => ({
    name: n.name,
    packageName: n.packageName,
    phase: n.phaseName,
    sortWeight: n.sortWeight,
    slotWeight: n.slotWeight,
    criticalPathLength: n.criticalPathLength,
    vanillaCriticalPathLength: n.vanillaCriticalPathLength,
  });

  const roots = [...nodes.values()]
    .filter((n) => !n.isNoOp && !hasActiveDep(n))
    .sort((a, b) => b.criticalPathLength - a.criticalPathLength || compareOrdinal(a.name, b.name));

  const chains: BottleneckChain[] = [];
  for (const root of roots.slice(0, topCount)) {
    const chainOps: ExplainedChainOperation[] = [];
    const visited = new Set<ExplainNode>();
    let cur: ExplainNode | undefined = root;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      if (!cur.isNoOp) chainOps.push(toExplainedOp(cur));
      cur = bestConsumer.get(cur);
    }
    chains.push({
      criticalPathLength: root.criticalPathLength,
      vanillaCriticalPathLength: root.vanillaCriticalPathLength,
      hops: chainOps.length,
      operations: chainOps,
    });
  }

  const topOperations = [...nodes.values()]
    .filter((n) => !n.isNoOp)
    .sort((a, b) => b.criticalPathLength - a.criticalPathLength || compareOrdinal(a.name, b.name))
    .slice(0, topCount)
    .map(toExplainedOp);

  return {
    ok: true,
    report: {
      mode: 'explain',
      ...(commandName !== undefined ? { command: commandName } : {}),
      phases,
      ...(parallelism !== undefined ? { parallelism } : {}),
      totalOperations: nodes.size,
      activeOperations,
      noOpOperations,
      prioritizedOperations,
      slotWeightedOperations,
      skippedPhases: planned.skippedPhases,
      criticalPathLength: maxCpl,
      vanillaCriticalPathLength: maxVanillaCpl,
      topBottleneckChains: chains,
      topOperations,
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Unified CLI Command Runner (`rush operation-priority`)
// ---------------------------------------------------------------------------

export interface RunCliInput {
  readonly validate: boolean;
  readonly fromTelemetry?: string;
  readonly minSeconds?: string;
  readonly explain: boolean;
  readonly command?: string;
  readonly phases?: readonly string[];
  readonly parallelism?: string;
  readonly top?: string;
  readonly json: boolean;
  readonly jsonFile?: string;
  readonly rawOptions: unknown;
  readonly rushConfiguration: WorkspaceConfigurationLike;
  readonly invokedFolder?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly io: CommandIo;
}

function parsePositiveIntFlag(
  flag: string,
  raw: string | undefined,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    return {
      ok: false,
      error: `${flag} requires a positive whole number, got "${raw}"`,
    };
  }
  return { ok: true, value: Number(trimmed) };
}

export function runOperationPriorityCommand(input: RunCliInput): number {
  const { io } = input;
  const invokedFolder = input.invokedFolder ?? process.cwd();
  const resolvedJsonFile =
    input.jsonFile !== undefined ? path.resolve(invokedFolder, input.jsonFile) : undefined;

  if (input.jsonFile !== undefined && input.jsonFile.trim().length === 0) {
    io.err('[operation-priority] --json-file requires a non-empty file path.');
    return ExitCode.Usage;
  }
  if (resolvedJsonFile !== undefined) {
    const refusal = jsonFileRefusal(resolvedJsonFile);
    if (refusal !== undefined) {
      io.err(`[operation-priority] ${refusal}`);
      return ExitCode.Usage;
    }
  }

  const finish = (exitCode: number, data: unknown): number => {
    if (input.json) {
      io.out(JSON.stringify(data, null, 2));
    }
    if (resolvedJsonFile !== undefined) {
      return writeResultFile(resolvedJsonFile, exitCode, data, {
        announce: input.json ? undefined : io.out,
        err: io.err,
      });
    }
    return exitCode;
  };

  const failUsage = (message: string): number => {
    io.err(`[operation-priority] ${message}`);
    return finish(ExitCode.Usage, { error: message });
  };

  const modesSelected = [input.validate, input.fromTelemetry !== undefined, input.explain].filter(
    Boolean,
  ).length;

  if (modesSelected === 0) {
    return failUsage('pass one mode: --validate, --from-telemetry <dir>, or --explain.');
  }
  if (modesSelected > 1) {
    return failUsage(
      '--validate, --from-telemetry, and --explain are mutually exclusive; pass only one.',
    );
  }

  const minSecParsed = parsePositiveIntFlag('--min-seconds', input.minSeconds);
  if (!minSecParsed.ok) return failUsage(minSecParsed.error);

  const parallelismParsed = parsePositiveIntFlag('--parallelism', input.parallelism);
  if (!parallelismParsed.ok) return failUsage(parallelismParsed.error);

  const topParsed = parsePositiveIntFlag('--top', input.top);
  if (!topParsed.ok) return failUsage(topParsed.error);

  let workspace: WorkspaceModel;
  try {
    workspace = loadWorkspaceModel(input.rushConfiguration, invokedFolder);
  } catch (error) {
    return failUsage(
      `could not read workspace configuration: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (input.validate) {
    const report = validatePriorityConfig(input.rawOptions, workspace);
    const exitCode = report.valid ? ExitCode.Ok : ExitCode.Usage;
    if (!input.json) {
      if (report.valid) {
        const statusNote = report.rushVersionSupported
          ? 'active'
          : `off on Rush ${report.rushVersion}`;
        io.out(
          `[operation-priority] Valid: checked ${report.checkedPriorities} priority entry/entries ` +
            `and ${report.checkedSlotWeights} slotWeight entry/entries against ` +
            `${workspace.projects.size} project(s) (${statusNote}).`,
        );
      } else {
        for (const issue of report.issues) {
          io.err(`[operation-priority] ${issue.code}: ${issue.message}`);
        }
      }
    }
    return finish(exitCode, report);
  }

  if (input.fromTelemetry !== undefined) {
    if (input.fromTelemetry.trim().length === 0) {
      return failUsage('--from-telemetry requires a non-empty directory path.');
    }
    const existingRead = readOptions(input.rawOptions);
    const resolvedDir = path.resolve(invokedFolder, input.fromTelemetry);
    const generated = generateConfigFromTelemetry({
      telemetryDir: resolvedDir,
      minSeconds: minSecParsed.value,
      phases: input.phases,
      existingOptions: existingRead.ok ? existingRead.options : undefined,
      workspace,
    });
    if (!generated.ok) return failUsage(generated.error);
    if (!input.json) {
      io.out(JSON.stringify(generated.config, null, 2));
    }
    return finish(ExitCode.Ok, generated.config);
  }

  // --explain
  const parsedOptions = readOptions(input.rawOptions);
  if (!parsedOptions.ok) {
    return failUsage(`${OPTIONS_FILE} is not valid: ${parsedOptions.problems.join('; ')}.`);
  }
  const explained = explainPriorities({
    workspace,
    options: parsedOptions.options,
    commandName: input.command,
    phases: input.phases,
    parallelism: parallelismParsed.value,
    top: topParsed.value,
    env: input.env,
  });
  if (!explained.ok) return failUsage(explained.error);

  const { report } = explained;
  if (!input.json) {
    io.out(
      `[operation-priority] Explain (${report.phases.join(', ')}): ` +
        `${report.activeOperations} active operation(s), ` +
        `${report.prioritizedOperations} prioritized, ` +
        `${report.slotWeightedOperations} with slotWeights, ` +
        `criticalPathLength=${report.criticalPathLength} (vanilla=${report.vanillaCriticalPathLength})`,
    );
    for (const skipped of report.skippedPhases) {
      io.out(
        `[operation-priority] Skipped ${skipped.phase}: parallelism ${report.parallelism} is below minParallelism ${skipped.minParallelism}.`,
      );
    }
    for (const [idx, chain] of report.topBottleneckChains.entries()) {
      const pathStr = chain.operations
        .map((op) =>
          op.slotWeight > 1
            ? `${op.name} [${op.sortWeight}s, ${op.slotWeight} slots]`
            : `${op.name} [${op.sortWeight}s]`,
        )
        .join(' -> ');
      io.out(
        `  #${idx + 1} [CPL=${chain.criticalPathLength}, vanilla=${chain.vanillaCriticalPathLength}, ${chain.hops} op(s)]: ${pathStr}`,
      );
    }
  }
  return finish(ExitCode.Ok, report);
}

// Re-export types used by consumers
export type { PrioritiesByPhase, SlotWeightsByPhase };
