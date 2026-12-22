import {
  HOOK_MODES,
  STEP_KINDS,
  type CommandStepDefinition,
  type GlobalPluginStepDefinition,
  type HookDefinition,
  type HookMode,
  type ModuleStepDefinition,
  type ParallelGroupDefinition,
  type PluginOptions,
  type PluginParameterValue,
  type StageEntry,
  type StepDefinition,
  type StepKind,
} from './types.js';

export const PLUGIN_NAME = 'rush-hook-runner-plugin';
export const OPTIONS_FILE = `common/config/rush-plugins/${PLUGIN_NAME}.json`;
export const DEFAULT_TIMEOUT_MS = 300_000;

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TOP_KEYS = new Set(['$schema', 'baseRef', 'skipEnv', 'hooks']);
const HOOK_KEYS = new Set(['description', 'mode', 'baseRef', 'fetch', 'skipEnv', 'stages']);
const GROUP_KEYS = new Set(['name', 'parallel', 'maxConcurrency']);
const COMMON_STEP_KEYS = [
  'id',
  'kind',
  'description',
  'skipEnv',
  'whenStagedGlobs',
  'whenChangedGlobs',
  'excludeGlobs',
  'refreshGitAfter',
] as const;
const GLOBAL_PLUGIN_STEP_KEYS = new Set([
  ...COMMON_STEP_KEYS,
  'commandName',
  'pluginName',
  'parameters',
]);
const MODULE_STEP_KEYS = new Set([...COMMON_STEP_KEYS, 'module', 'exportName', 'options']);
const COMMAND_STEP_KEYS = new Set([
  ...COMMON_STEP_KEYS,
  'command',
  'args',
  'cwd',
  'env',
  'timeoutMs',
]);

export type OptionsResult =
  | { readonly ok: true; readonly options: PluginOptions }
  | { readonly ok: false; readonly problems: readonly string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readGlobArray(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  where: string,
  problems: string[],
): string[] | undefined {
  if (!(key in obj)) return undefined;
  const value = obj[key];
  if (!Array.isArray(value) || value.some((g) => typeof g !== 'string' || g.trim() === '')) {
    problems.push(`${where}.${key} must be an array of non-empty strings`);
    return undefined;
  }
  return [...(value as string[])];
}

function readEnvVarName(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  where: string,
  problems: string[],
): string | undefined {
  if (!(key in obj)) return undefined;
  const value = obj[key];
  if (typeof value !== 'string' || !ENV_NAME_PATTERN.test(value)) {
    problems.push(`${where}.${key} must be a valid environment variable name`);
    return undefined;
  }
  return value;
}

function readStep(
  raw: unknown,
  where: string,
  seenStepIds: Set<string>,
  problems: string[],
): StepDefinition | undefined {
  if (!isRecord(raw)) {
    problems.push(`${where} must be an object`);
    return undefined;
  }
  const id = raw['id'];
  if (typeof id !== 'string' || id.trim() === '') {
    problems.push(`${where}.id must be a non-empty string`);
  } else if (seenStepIds.has(id)) {
    problems.push(`${where}.id "${id}" is duplicated within the same hook`);
  } else {
    seenStepIds.add(id);
  }

  const kind = raw['kind'];
  if (!STEP_KINDS.includes(kind as StepKind)) {
    const allowed = STEP_KINDS.map((k) => `"${k}"`).join(', ');
    problems.push(`${where}.kind must be one of ${allowed}`);
    return undefined;
  }

  const allowedKeys =
    kind === 'globalPlugin'
      ? GLOBAL_PLUGIN_STEP_KEYS
      : kind === 'module'
        ? MODULE_STEP_KEYS
        : COMMAND_STEP_KEYS;
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      problems.push(`${where}: unknown property "${key}" for kind "${kind}"`);
    }
  }

  if ('description' in raw && typeof raw['description'] !== 'string') {
    problems.push(`${where}.description must be a string`);
  }
  const skipEnv = readEnvVarName(raw, 'skipEnv', where, problems);
  const whenStagedGlobs = readGlobArray(raw, 'whenStagedGlobs', where, problems);
  const whenChangedGlobs = readGlobArray(raw, 'whenChangedGlobs', where, problems);
  const excludeGlobs = readGlobArray(raw, 'excludeGlobs', where, problems);

  let refreshGitAfter: boolean | undefined;
  if ('refreshGitAfter' in raw) {
    if (typeof raw['refreshGitAfter'] === 'boolean') refreshGitAfter = raw['refreshGitAfter'];
    else problems.push(`${where}.refreshGitAfter must be true or false`);
  }

  const baseFields = {
    id: typeof id === 'string' ? id : '',
    ...(typeof raw['description'] === 'string' ? { description: raw['description'] } : {}),
    ...(skipEnv === undefined ? {} : { skipEnv }),
    ...(whenStagedGlobs === undefined ? {} : { whenStagedGlobs }),
    ...(whenChangedGlobs === undefined ? {} : { whenChangedGlobs }),
    ...(excludeGlobs === undefined ? {} : { excludeGlobs }),
    ...(refreshGitAfter === undefined ? {} : { refreshGitAfter }),
  };

  if (kind === 'globalPlugin') {
    const commandName = raw['commandName'];
    if (typeof commandName !== 'string' || commandName.trim() === '') {
      problems.push(`${where}.commandName must be a non-empty string`);
    }
    let pluginName: string | undefined;
    if ('pluginName' in raw) {
      if (typeof raw['pluginName'] === 'string' && raw['pluginName'].trim() !== '') {
        pluginName = raw['pluginName'];
      } else {
        problems.push(`${where}.pluginName must be a non-empty string`);
      }
    }
    let parameters: Record<string, PluginParameterValue> | undefined;
    if ('parameters' in raw) {
      if (!isRecord(raw['parameters'])) {
        problems.push(`${where}.parameters must be an object keyed by "--flag"`);
      } else {
        parameters = {};
        for (const [paramKey, paramVal] of Object.entries(raw['parameters'])) {
          if (!paramKey.startsWith('--') || paramKey.length <= 2) {
            problems.push(`${where}.parameters key "${paramKey}" must start with "--"`);
            continue;
          }
          if (
            typeof paramVal === 'boolean' ||
            typeof paramVal === 'string' ||
            typeof paramVal === 'number' ||
            (Array.isArray(paramVal) && paramVal.every((v) => typeof v === 'string'))
          ) {
            parameters[paramKey] = paramVal as PluginParameterValue;
          } else {
            problems.push(
              `${where}.parameters["${paramKey}"] must be a boolean, string, number, or string[]`,
            );
          }
        }
      }
    }
    const step: GlobalPluginStepDefinition = {
      ...baseFields,
      kind: 'globalPlugin',
      commandName: typeof commandName === 'string' ? commandName : '',
      ...(pluginName === undefined ? {} : { pluginName }),
      ...(parameters === undefined ? {} : { parameters }),
    };
    return step;
  }

  if (kind === 'module') {
    const mod = raw['module'];
    if (typeof mod !== 'string' || mod.trim() === '') {
      problems.push(`${where}.module must be a non-empty string`);
    }
    let exportName: string | undefined;
    if ('exportName' in raw) {
      if (typeof raw['exportName'] === 'string' && raw['exportName'].trim() !== '') {
        exportName = raw['exportName'];
      } else {
        problems.push(`${where}.exportName must be a non-empty string`);
      }
    }
    let stepOptions: Record<string, unknown> | undefined;
    if ('options' in raw) {
      if (isRecord(raw['options'])) stepOptions = raw['options'];
      else problems.push(`${where}.options must be a JSON object`);
    }
    const step: ModuleStepDefinition = {
      ...baseFields,
      kind: 'module',
      module: typeof mod === 'string' ? mod : '',
      ...(exportName === undefined ? {} : { exportName }),
      ...(stepOptions === undefined ? {} : { options: stepOptions }),
    };
    return step;
  }

  const cmd = raw['command'];
  if (typeof cmd !== 'string' || cmd.trim() === '') {
    problems.push(`${where}.command must be a non-empty string`);
  }
  let args: string[] | undefined;
  if ('args' in raw) {
    if (Array.isArray(raw['args']) && raw['args'].every((a) => typeof a === 'string')) {
      args = [...(raw['args'] as string[])];
    } else {
      problems.push(`${where}.args must be an array of strings`);
    }
  }
  let cwd: string | undefined;
  if ('cwd' in raw) {
    if (typeof raw['cwd'] === 'string' && raw['cwd'].trim() !== '') {
      cwd = raw['cwd'];
    } else {
      problems.push(`${where}.cwd must be a non-empty relative path`);
    }
  }
  let env: Record<string, string> | undefined;
  if ('env' in raw) {
    if (!isRecord(raw['env'])) {
      problems.push(`${where}.env must be an object of string values`);
    } else {
      env = {};
      for (const [envKey, envVal] of Object.entries(raw['env'])) {
        if (!ENV_NAME_PATTERN.test(envKey)) {
          problems.push(`${where}.env key "${envKey}" is not a valid variable name`);
        } else if (typeof envVal !== 'string') {
          problems.push(`${where}.env["${envKey}"] must be a string`);
        } else {
          env[envKey] = envVal;
        }
      }
    }
  }
  let timeoutMs: number | undefined;
  if ('timeoutMs' in raw) {
    const val = raw['timeoutMs'];
    if (typeof val === 'number' && Number.isInteger(val) && val > 0 && val <= 3_600_000) {
      timeoutMs = val;
    } else {
      problems.push(`${where}.timeoutMs must be a positive integer <= 3600000`);
    }
  }

  const step: CommandStepDefinition = {
    ...baseFields,
    kind: 'command',
    command: typeof cmd === 'string' ? cmd : '',
    ...(args === undefined ? {} : { args }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(env === undefined ? {} : { env }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
  return step;
}

function readStageEntry(
  raw: unknown,
  where: string,
  seenStepIds: Set<string>,
  problems: string[],
): StageEntry | undefined {
  if (!isRecord(raw)) {
    problems.push(`${where} must be a step object or a { name, parallel } group`);
    return undefined;
  }
  if ('parallel' in raw) {
    for (const key of Object.keys(raw)) {
      if (!GROUP_KEYS.has(key)) problems.push(`${where}: unknown parallel group property "${key}"`);
    }
    const name = raw['name'];
    if (typeof name !== 'string' || name.trim() === '') {
      problems.push(`${where}.name must be a non-empty string`);
    }
    const list = raw['parallel'];
    if (!Array.isArray(list) || list.length === 0) {
      problems.push(`${where}.parallel must be a non-empty array of steps`);
      return undefined;
    }
    let maxConcurrency: number | undefined;
    if ('maxConcurrency' in raw) {
      const mc = raw['maxConcurrency'];
      if (typeof mc === 'number' && Number.isInteger(mc) && mc >= 1) {
        maxConcurrency = mc;
      } else {
        problems.push(`${where}.maxConcurrency must be an integer >= 1`);
      }
    }
    const steps: StepDefinition[] = [];
    list.forEach((item, idx) => {
      const parsed = readStep(item, `${where}.parallel[${idx}]`, seenStepIds, problems);
      if (parsed) steps.push(parsed);
    });
    const group: ParallelGroupDefinition = {
      name: typeof name === 'string' ? name : 'parallel',
      parallel: steps,
      ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
    };
    return group;
  }
  return readStep(raw, where, seenStepIds, problems);
}

function readHook(name: string, raw: unknown, problems: string[]): HookDefinition | undefined {
  const where = `hooks["${name}"]`;
  if (!isRecord(raw)) {
    problems.push(`${where} must be an object`);
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!HOOK_KEYS.has(key)) problems.push(`${where}: unknown property "${key}"`);
  }
  if ('description' in raw && typeof raw['description'] !== 'string') {
    problems.push(`${where}.description must be a string`);
  }
  let mode: HookMode | undefined;
  if ('mode' in raw) {
    if (HOOK_MODES.includes(raw['mode'] as HookMode)) {
      mode = raw['mode'] as HookMode;
    } else {
      problems.push(`${where}.mode must be "fail-fast" or "collect-all"`);
    }
  }
  let baseRef: string | undefined;
  if ('baseRef' in raw) {
    if (typeof raw['baseRef'] === 'string' && raw['baseRef'].trim() !== '') {
      baseRef = raw['baseRef'];
    } else {
      problems.push(`${where}.baseRef must be a non-empty string`);
    }
  }
  let fetch: boolean | undefined;
  if ('fetch' in raw) {
    if (typeof raw['fetch'] === 'boolean') fetch = raw['fetch'];
    else problems.push(`${where}.fetch must be true or false`);
  }
  const skipEnv = readEnvVarName(raw, 'skipEnv', where, problems);

  const rawStages = raw['stages'];
  if (!Array.isArray(rawStages) || rawStages.length === 0) {
    problems.push(`${where}.stages must be a non-empty array`);
    return undefined;
  }
  const seenStepIds = new Set<string>();
  const stages: StageEntry[] = [];
  rawStages.forEach((entry, idx) => {
    const parsed = readStageEntry(entry, `${where}.stages[${idx}]`, seenStepIds, problems);
    if (parsed) stages.push(parsed);
  });

  return {
    ...(typeof raw['description'] === 'string' ? { description: raw['description'] } : {}),
    ...(mode === undefined ? {} : { mode }),
    ...(baseRef === undefined ? {} : { baseRef }),
    ...(fetch === undefined ? {} : { fetch }),
    ...(skipEnv === undefined ? {} : { skipEnv }),
    stages,
  };
}

export function isParallelGroup(entry: StageEntry): entry is ParallelGroupDefinition {
  return 'parallel' in entry;
}

export function isEnvTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== '0' && trimmed !== 'false';
}

export function readOptions(raw: unknown): OptionsResult {
  if (raw === undefined) return { ok: true, options: {} };
  if (!isRecord(raw)) {
    return { ok: false, problems: ['the file must hold a JSON object'] };
  }
  const problems: string[] = [];
  const options: PluginOptions = {};

  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) problems.push(`unknown option "${key}"`);
  }
  if ('$schema' in raw && typeof raw['$schema'] !== 'string') {
    problems.push('"$schema" must be a string');
  }
  if ('baseRef' in raw) {
    if (typeof raw['baseRef'] === 'string' && raw['baseRef'].trim() !== '') {
      options.baseRef = raw['baseRef'];
    } else {
      problems.push('"baseRef" must be a non-empty string');
    }
  }
  const skipEnv = readEnvVarName(raw, 'skipEnv', 'options', problems);
  if (skipEnv !== undefined) options.skipEnv = skipEnv;

  if ('hooks' in raw) {
    if (!isRecord(raw['hooks'])) {
      problems.push('"hooks" must be an object keyed by hook name');
    } else {
      const hooks: Record<string, HookDefinition> = {};
      for (const [hookName, hookRaw] of Object.entries(raw['hooks'])) {
        if (hookName.trim() === '') {
          problems.push('"hooks" contains an empty hook name');
          continue;
        }
        const parsed = readHook(hookName, hookRaw, problems);
        if (parsed) hooks[hookName] = parsed;
      }
      options.hooks = hooks;
    }
  }

  return problems.length > 0 ? { ok: false, problems } : { ok: true, options };
}
