import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type {
  IPhase,
  RushConfiguration,
  RushConfigurationProject,
  RushProjectConfiguration,
} from '@rushstack/rush-sdk';
import type { CommandLineConfiguration } from '@rushstack/rush-sdk/lib/api/CommandLineConfiguration';
import { Predicate } from 'effect';
import { parse as parseJsonc } from 'jsonc-parser';
import { parseJson, pointer } from './json.js';
import { compareOrdinal } from './order.js';
import type { RushEngine, RushLib } from './rush-engine.js';
import type { Diagnostic, EvaluatedTarget } from './types.js';

/**
 * The built-in domains: Rush's own configuration files, checked by Rush's own loaders. They need
 * no registration. Their names carry a `rush:` prefix, which registered domain names cannot.
 *
 * Each one covers configuration that Rush reads only in some commands, so a defect hides until
 * one of them runs. Rush validates `rush.json`, `command-line.json` and the files `rush.json`
 * loads (experiments, plugins, pnpm, version policies, subspaces) before any command starts, so
 * those need no domain here.
 */
export const builtInDomains = [
  {
    name: 'rush:rush-project',
    scope: 'project',
    file: 'config/rush-project.json',
    description:
      "Each project's rush-project.json, as Rush loads it for a phased command (local file or rig profile, with extends), checked against every phased command's phases",
  },
  {
    name: 'rush:deploy',
    scope: 'repository',
    file: 'common/config/rush/deploy*.json',
    description:
      'Every rush deploy scenario, loaded as rush deploy loads it, with every project it names checked against rush.json',
  },
] as const;

export type BuiltInName = (typeof builtInDomains)[number]['name'];
export const builtInNames: readonly string[] = builtInDomains.map((domain) => domain.name);
export const isBuiltInName = (name: string): name is BuiltInName => builtInNames.includes(name);

export interface PackSelection {
  /** Exact project names for the project-scoped built-in domains. */
  readonly projects: readonly string[];
  readonly domains: readonly BuiltInName[];
}
export interface PackResult {
  readonly evaluated: EvaluatedTarget[];
  /** Targets in `evaluated` with no document to check: a project with no rush-project.json. */
  readonly absent: EvaluatedTarget[];
  readonly diagnostics: Diagnostic[];
}

export type AvailableEngine = Extract<RushEngine, { available: true }>;

/** Rush's loaders report through a terminal. This one keeps the error and warning lines. */
class CapturingTerminal {
  readonly errors: string[] = [];
  readonly warnings: string[] = [];
  #pending = { error: '', warning: '' };
  // Without the colour sequences that Rush's Colorize adds around names.
  static #plain = (parts: readonly unknown[]): string =>
    stripVTControlCharacters(parts.map(String).join(''));
  write(): void {}
  writeLine(): void {}
  writeVerbose(): void {}
  writeVerboseLine(): void {}
  writeDebug(): void {}
  writeDebugLine(): void {}
  registerProvider(): void {}
  unregisterProvider(): void {}
  writeError(...parts: unknown[]): void {
    this.#pending.error += CapturingTerminal.#plain(parts);
  }
  writeErrorLine(...parts: unknown[]): void {
    this.errors.push(this.#pending.error + CapturingTerminal.#plain(parts));
    this.#pending.error = '';
  }
  writeWarning(...parts: unknown[]): void {
    this.#pending.warning += CapturingTerminal.#plain(parts);
  }
  writeWarningLine(...parts: unknown[]): void {
    this.warnings.push(this.#pending.warning + CapturingTerminal.#plain(parts));
    this.#pending.warning = '';
  }
  /** The error lines written since `mark`, or the error's own message when there are none. */
  failure(error: unknown, mark = 0): string {
    const lines = this.errors.slice(mark).filter((line) => line.trim());
    if (lines.length) return lines.join('\n');
    return error instanceof Error && error.message ? error.message : String(error);
  }
}
type Terminal = Parameters<RushLib['RushProjectConfiguration']['tryLoadForProjectAsync']>[1];
const asTerminal = (terminal: CapturingTerminal): Terminal => terminal as unknown as Terminal;

/** Whether this Rush has the @alpha rush-project.json loader the project checks call. */
function hasProjectLoader(lib: RushLib): boolean {
  const loader: unknown = Reflect.get(lib, 'RushProjectConfiguration');
  return (
    (typeof loader === 'function' || Predicate.isObject(loader)) &&
    typeof Reflect.get(loader, 'tryLoadForProjectAsync') === 'function'
  );
}

/**
 * A class of rush-lib that its public API does not export. rush-sdk's own `lib/...` entry points
 * reach these through `_RushInternals.loadModule`. Returns the reason, as a string, when this
 * engine does not have it.
 */
function internal<T>(engine: AvailableEngine, module: string, name: string): T | string {
  // `_RushInternals` is a class with a static `loadModule`, so it is a function, not an object.
  const internals: unknown = Reflect.get(engine.lib, '_RushInternals');
  const loadModule: unknown =
    typeof internals === 'function' || Predicate.isObject(internals)
      ? Reflect.get(internals, 'loadModule')
      : undefined;
  try {
    const loaded =
      typeof loadModule === 'function' ? loadModule.call(internals, module) : undefined;
    if (Predicate.isObject(loaded) && loaded[name] !== undefined) return loaded[name] as T;
  } catch (error) {
    if (error instanceof Error && error.message) return error.message;
  }
  return `Rush ${engine.version} does not expose ${name}`;
}

type CommandLineApi = typeof CommandLineConfiguration;

/** Every phased command Rush can run: the repository's and those its registered plugins add. */
function phasedCommands(api: CommandLineApi, rush: RushConfiguration): CommandLineConfiguration[] {
  const configurations = [
    api.loadFromFileOrDefault(path.join(rush.commonRushConfigFolder, 'command-line.json'), false),
  ];
  // A plugin's command-line.json is read from the plugin store that `rush update` fills:
  // common/autoinstallers/<autoinstaller>/rush-plugins/<package>/<plugin>/command-line.json
  // (AutoinstallerPluginLoader in rush-lib). Rush has already validated rush-plugins.json.
  const pluginsFile = path.join(rush.commonRushConfigFolder, 'rush-plugins.json');
  if (fs.existsSync(pluginsFile)) {
    const json = parseJson(fs.readFileSync(pluginsFile, 'utf8'), pluginsFile);
    const plugins = Predicate.isObject(json) && Array.isArray(json.plugins) ? json.plugins : [];
    for (const plugin of plugins) {
      if (!Predicate.isObject(plugin)) continue;
      const { autoinstallerName, packageName, pluginName } = plugin;
      if (![autoinstallerName, packageName, pluginName].every((v) => typeof v === 'string'))
        continue;
      const file = path.join(
        rush.commonAutoinstallersFolder,
        autoinstallerName as string,
        'rush-plugins',
        packageName as string,
        pluginName as string,
        'command-line.json',
      );
      const loaded = fs.existsSync(file) ? api.tryLoadFromFile(file) : undefined;
      if (loaded) configurations.push(loaded);
    }
  }
  return configurations;
}

/**
 * Whether Rush would run a phase for a project: the phase's own shell command or the project's
 * script of the same name, when nonempty. Otherwise Rush uses a no-op runner and skips the phase's
 * project checks (ShellOperationRunnerPlugin and ValidateOperationsPlugin in rush-lib).
 */
function runs(phase: IPhase, project: RushConfigurationProject): boolean {
  const command = phase.shellCommand ?? project.packageJson.scripts?.[phase.name];
  return typeof command === 'string' && command.length > 0;
}

/**
 * Whether Rush could not load a project's configuration because a package it names is not
 * installed: the rig package of `config/rig.json` (Node's MODULE_NOT_FOUND), or the package an
 * `extends` names (node-core-library's "Cannot find module" message). Not a defect in the file.
 */
function notInstalled(error: unknown): boolean {
  if (Predicate.isObject(error) && error.code === 'MODULE_NOT_FOUND') return true;
  return error instanceof Error && error.message.startsWith('Cannot find module ');
}

function projectDocument(project: RushConfigurationProject): string | undefined {
  for (const name of ['config/rush-project.json', 'config/rig.json']) {
    const file = path.join(project.projectFolder, name);
    if (fs.existsSync(file)) return file;
  }
  return undefined;
}

async function checkRushProjects(
  engine: AvailableEngine,
  rush: RushConfiguration,
  projects: readonly string[],
  result: PackResult,
): Promise<void> {
  const domain: BuiltInName = 'rush:rush-project';
  const { lib } = engine;
  const api = internal<CommandLineApi>(
    engine,
    'api/CommandLineConfiguration',
    'CommandLineConfiguration',
  );
  // Without the command-line loader the phase checks cannot run; the load checks still do.
  const configurations = typeof api === 'string' ? undefined : phasedCommands(api, rush);
  if (typeof api === 'string')
    result.diagnostics.push({
      domain,
      code: 'RUSH_CHECK_UNAVAILABLE',
      severity: 'skipped',
      message: `The phase checks did not run: ${api}`,
      nextAction: 'Run with a Rush version whose command-line loader rush-sdk can reach',
    });
  const commands = (configurations ?? []).flatMap((configuration) =>
    [...configuration.commands.values()].filter((command) => command.commandKind === 'phased'),
  );
  // Operation settings are looked up by phase name, plus `<phase>:shard` for sharded phases
  // (PhasedOperationPlugin, ShardedPhaseOperationPlugin). A setting under any other name is
  // never read, and the phase it was meant for runs without its outputs cached.
  const phaseNames = new Set<string>();
  for (const configuration of configurations ?? [])
    for (const name of configuration.phases.keys()) phaseNames.add(name);
  const operationNames = new Set([...phaseNames].flatMap((name) => [name, `${name}:shard`]));
  // RushProjectConfiguration is exported, but tagged @alpha in rush-lib.d.ts: not guaranteed
  // across versions. Without it no project is checked, and the validation cannot pass.
  if (!hasProjectLoader(lib)) {
    result.diagnostics.push({
      domain,
      code: 'RUSH_CHECK_UNAVAILABLE',
      severity: 'skipped',
      message: `No rush-project.json was checked: Rush ${engine.version} does not expose RushProjectConfiguration.tryLoadForProjectAsync`,
      nextAction: 'Run with a Rush version whose rush-project.json loader rush-sdk can reach',
    });
    return;
  }
  for (const name of projects) {
    const project = rush.getProjectByName(name);
    if (!project) continue;
    const target = { project: name, domain };
    result.evaluated.push(target);
    const file = projectDocument(project);
    const base = { domain, project: name, ...(file ? { file } : {}) };
    const terminal = new CapturingTerminal();
    let configuration: RushProjectConfiguration | undefined;
    try {
      // eslint-disable-next-line no-await-in-loop -- Rush's loader caches per project; keep diagnostics ordered.
      configuration = await lib.RushProjectConfiguration.tryLoadForProjectAsync(
        project,
        asTerminal(terminal),
      );
    } catch (error) {
      result.diagnostics.push(
        notInstalled(error)
          ? {
              ...base,
              code: 'RUSH_PROJECT_NOT_INSTALLED',
              severity: 'skipped',
              message: terminal.failure(error),
              nextAction:
                "Run rush install: Rush resolves the project's rig or extends package from its node_modules, so it cannot check this file until then",
            }
          : {
              ...base,
              code: 'RUSH_PROJECT_INVALID',
              message: terminal.failure(error),
              nextAction:
                'Fix rush-project.json (or the rig profile it comes from): every phased command fails to load it until then',
            },
      );
      continue;
    }
    for (const warning of terminal.warnings)
      result.diagnostics.push({
        ...base,
        code: 'RUSH_PROJECT_WARNING',
        severity: 'warning',
        message: warning,
      });
    // Rush's loader returns nothing when neither the project nor a rig has a rush-project.json.
    // Rush treats the file as optional, so that is not a defect, but nothing was checked.
    if (!configuration) {
      result.absent.push(target);
      continue;
    }
    const conflicts = new Set<string>();
    for (const command of commands) {
      const phases = [...command.phases].filter((phase) => runs(phase, project));
      if (!phases.length) continue;
      const mark = terminal.errors.length;
      try {
        configuration.validatePhaseConfiguration(new Set(phases), asTerminal(terminal));
      } catch (error) {
        conflicts.add(terminal.failure(error, mark));
      }
    }
    for (const message of [...conflicts].toSorted(compareOrdinal))
      result.diagnostics.push({
        ...base,
        code: 'RUSH_PROJECT_PHASE_CONFLICT',
        message,
        nextAction:
          'Fix the named operation settings: Rush fails every command that runs these phases together',
      });
    if (!configurations) continue;
    // A rig is shared between repositories, so its profile may name operations for phases that
    // only other repositories define. A name inherited from one is a warning; a name in the
    // project's own file is an error.
    const local = localOperationNames(project);
    const phases = [...phaseNames].toSorted(compareOrdinal).join(', ') || '(none)';
    for (const operationName of [...configuration.operationSettingsByOperationName.keys()].toSorted(
      compareOrdinal,
    )) {
      if (operationNames.has(operationName)) continue;
      const own = local.has(operationName);
      result.diagnostics.push({
        ...base,
        code: 'RUSH_PROJECT_UNKNOWN_OPERATION',
        ...(own ? {} : { severity: 'warning' as const }),
        message: own
          ? `operationSettings names "${operationName}", which no phase defines, so Rush never reads these settings`
          : `operationSettings inherited from the rig or extends chain names "${operationName}", which no phase of this repository defines, so Rush never reads these settings here`,
        nextAction: own
          ? `Use the name of a phase from command-line.json: ${phases}`
          : `Nothing to fix if the rig serves other repositories; otherwise remove it from the rig profile. This repository's phases: ${phases}`,
      });
    }
  }
}

/** The operation names a project's own `config/rush-project.json` declares, not inherited ones. */
function localOperationNames(project: RushConfigurationProject): Set<string> {
  const names = new Set<string>();
  const file = path.join(project.projectFolder, 'config', 'rush-project.json');
  if (!fs.existsSync(file)) return names;
  // Rush has already loaded this file, so it parses; leniently, as Rush's own loader does.
  const json: unknown = parseJsonc(fs.readFileSync(file, 'utf8'), [], { allowTrailingComma: true });
  const settings =
    Predicate.isObject(json) && Array.isArray(json.operationSettings) ? json.operationSettings : [];
  for (const setting of settings)
    if (Predicate.isObject(setting) && typeof setting.operationName === 'string')
      names.add(setting.operationName);
  return names;
}

interface DeployScenarioApi {
  validateScenarioName(name: string): void;
  loadFromFile(
    terminal: Terminal,
    file: string,
    rush: RushConfiguration,
  ): { json: Record<string, unknown> };
}

async function checkDeployScenarios(
  engine: AvailableEngine,
  rush: RushConfiguration,
  result: PackResult,
): Promise<void> {
  const domain: BuiltInName = 'rush:deploy';
  const folder = rush.commonRushConfigFolder;
  const files = fs.existsSync(folder)
    ? fs
        .readdirSync(folder)
        .filter((name) => /^deploy(?:-.*)?\.json$/u.test(name))
        .toSorted(compareOrdinal)
    : [];
  if (!files.length) return;
  // rush deploy's loader is not part of Rush's public API either.
  const loaded = internal<DeployScenarioApi>(
    engine,
    'logic/deploy/DeployScenarioConfiguration',
    'DeployScenarioConfiguration',
  );
  const api = typeof loaded === 'string' ? undefined : loaded;
  const unavailable = typeof loaded === 'string' ? loaded : '';
  for (const name of files) {
    const file = path.join(folder, name);
    result.evaluated.push({ domain, file });
    if (!api) {
      result.diagnostics.push({
        domain,
        file,
        code: 'RUSH_CHECK_UNAVAILABLE',
        severity: 'skipped',
        message: unavailable,
        nextAction: 'Run with a Rush version that ships rush deploy, or deselect rush:deploy',
      });
      continue;
    }
    const scenario =
      name === 'deploy.json' ? undefined : name.slice('deploy-'.length, -'.json'.length);
    if (scenario !== undefined)
      try {
        api.validateScenarioName(scenario);
      } catch (error) {
        result.diagnostics.push({
          domain,
          file,
          code: 'DEPLOY_SCENARIO_NAME',
          message: `rush deploy --scenario can never select this file: ${error instanceof Error ? error.message : String(error)}`,
          nextAction: 'Rename the file to deploy-<name>.json with a valid scenario name',
        });
      }
    const terminal = new CapturingTerminal();
    let json: Record<string, unknown>;
    try {
      json = api.loadFromFile(asTerminal(terminal), file, rush).json;
    } catch (error) {
      result.diagnostics.push({
        domain,
        file,
        code: 'DEPLOY_SCENARIO_INVALID',
        message: terminal.failure(error),
        nextAction: 'Fix the scenario: rush deploy refuses to load it',
      });
      continue;
    }
    // The loader checks only projectSettings[].projectName. rush deploy checks one entry of
    // deploymentProjectNames, the project being deployed, and only when it is deployed; and the
    // loader's check of additionalProjectsToInclude tests projectName again, so it never fails.
    const unknown = (value: unknown, at: string[]): void => {
      if (typeof value === 'string' && !rush.getProjectByName(value))
        result.diagnostics.push({
          domain,
          file,
          pointer: pointer(at),
          code: 'DEPLOY_PROJECT_UNKNOWN',
          message: `The scenario names the project "${value}", which rush.json does not register`,
          nextAction: 'Remove the name or register the project in rush.json',
        });
    };
    const names = Array.isArray(json.deploymentProjectNames) ? json.deploymentProjectNames : [];
    names.forEach((value, index) => unknown(value, ['deploymentProjectNames', String(index)]));
    const settings = Array.isArray(json.projectSettings) ? json.projectSettings : [];
    settings.forEach((setting, index) => {
      if (!Predicate.isObject(setting) || !Array.isArray(setting.additionalProjectsToInclude))
        return;
      setting.additionalProjectsToInclude.forEach((value, inner) =>
        unknown(value, [
          'projectSettings',
          String(index),
          'additionalProjectsToInclude',
          String(inner),
        ]),
      );
    });
  }
}

/**
 * Runs the selected built-in domains with the engine's own loaders. `rush.json` is loaded once,
 * as Rush loads it; if Rush refuses it, that is the only diagnostic.
 */
export async function runRushPack(
  root: string,
  engine: AvailableEngine,
  selection: PackSelection,
): Promise<PackResult> {
  const result: PackResult = { evaluated: [], absent: [], diagnostics: [] };
  // Rush's rush.json loader creates common/config/rush when it is missing. Validation writes
  // nothing, so it does not load a repository in which Rush has never run.
  const configFolder = path.join(root, 'common', 'config', 'rush');
  if (!fs.existsSync(configFolder)) {
    for (const domain of selection.domains)
      result.diagnostics.push({
        domain,
        file: configFolder,
        code: 'RUSH_CHECK_UNAVAILABLE',
        severity: 'skipped',
        message: `${configFolder} does not exist, and Rush's loader would create it; validation writes nothing`,
        nextAction: 'Run rush install once, which creates it',
      });
    return result;
  }
  // Rush's loaders print some notes with console.log (a graduated experiment, for one). Under
  // --json, stdout carries only the result, so they go to stderr while the loaders run.
  const restore = consoleToStderr();
  try {
    await runLoaders(root, engine, selection, result);
  } finally {
    restore();
  }
  return result;
}

function consoleToStderr(): () => void {
  const methods = ['log', 'info', 'debug'] as const;
  const saved = methods.map((name) => console[name]);
  for (const name of methods)
    console[name] = (...parts: unknown[]) => {
      process.stderr.write(`${parts.map(String).join(' ')}\n`);
    };
  return () => {
    methods.forEach((name, index) => {
      console[name] = saved[index]!;
    });
  };
}

async function runLoaders(
  root: string,
  engine: AvailableEngine,
  selection: PackSelection,
  result: PackResult,
): Promise<void> {
  let rush: RushConfiguration;
  try {
    rush = engine.lib.RushConfiguration.loadFromConfigurationFile(path.join(root, 'rush.json'));
  } catch (error) {
    for (const domain of selection.domains)
      result.diagnostics.push({
        domain,
        file: path.join(root, 'rush.json'),
        code: 'RUSH_CONFIGURATION_INVALID',
        message: error instanceof Error ? error.message : String(error),
        nextAction: `Fix the configuration Rush ${engine.version} refuses; every rush command fails until then`,
      });
    return;
  }
  if (selection.domains.includes('rush:rush-project'))
    await checkRushProjects(engine, rush, selection.projects, result);
  if (selection.domains.includes('rush:deploy')) await checkDeployScenarios(engine, rush, result);
}
