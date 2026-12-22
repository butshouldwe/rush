import { CLOSURE_MODES, type ClosureMode, type PluginOptions } from './types.js';

export const PLUGIN_NAME = 'rush-impact-plugin';

/** Where Rush reads the plugin's options, relative to the folder holding `rush.json`. */
export const OPTIONS_FILE = `common/config/rush-plugins/${PLUGIN_NAME}.json`;

export type OptionsResult =
  | { readonly ok: true; readonly options: PluginOptions }
  | { readonly ok: false; readonly problems: readonly string[] };

const KNOWN_OPTIONS = new Set([
  '$schema',
  'baseRef',
  'defaultClosure',
  'rootTriggers',
  'ignoreGlobs',
]);

function readGlobList(
  file: Readonly<Record<string, unknown>>,
  key: 'rootTriggers' | 'ignoreGlobs',
  problems: string[],
): string[] | undefined {
  if (!(key in file)) return undefined;
  const value = file[key];
  if (
    !Array.isArray(value) ||
    value.some((glob) => typeof glob !== 'string' || glob.trim() === '')
  ) {
    problems.push(`"${key}" must be an array of non-empty strings`);
    return undefined;
  }
  if (new Set(value).size !== value.length) {
    problems.push(`"${key}" lists the same glob more than once`);
    return undefined;
  }
  return [...(value as string[])];
}

/**
 * Validate the options Rush read from {@link OPTIONS_FILE}. Rush passes `{}` when
 * the file is absent. No `optionsSchema` is declared in the plugin manifest, so
 * invalid options are reported cleanly with exit code 2.
 */
export function readOptions(raw: unknown): OptionsResult {
  if (raw === undefined) return { ok: true, options: {} };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, problems: ['the file must hold a JSON object'] };
  }
  const file = raw as Record<string, unknown>;
  const problems: string[] = [];
  const options: PluginOptions = {};

  for (const key of Object.keys(file)) {
    if (!KNOWN_OPTIONS.has(key)) problems.push(`unknown option "${key}"`);
  }
  if ('$schema' in file && typeof file['$schema'] !== 'string') {
    problems.push('"$schema" must be a string');
  }
  if ('baseRef' in file) {
    const value = file['baseRef'];
    if (typeof value === 'string' && value.trim().length > 0) options.baseRef = value;
    else problems.push('"baseRef" must be a non-empty string');
  }
  if ('defaultClosure' in file) {
    const value = file['defaultClosure'];
    if (CLOSURE_MODES.includes(value as ClosureMode)) {
      options.defaultClosure = value as ClosureMode;
    } else {
      const allowed = CLOSURE_MODES.map((mode) => `"${mode}"`).join(', ');
      problems.push(`"defaultClosure" must be one of ${allowed}`);
    }
  }
  const rootTriggers = readGlobList(file, 'rootTriggers', problems);
  if (rootTriggers !== undefined) options.rootTriggers = rootTriggers;

  const ignoreGlobs = readGlobList(file, 'ignoreGlobs', problems);
  if (ignoreGlobs !== undefined) options.ignoreGlobs = ignoreGlobs;

  return problems.length > 0 ? { ok: false, problems } : { ok: true, options };
}
