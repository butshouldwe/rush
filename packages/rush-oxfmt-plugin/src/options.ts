import { DEFAULT_NAMES, optionsFileFor } from './names.js';
import { DEFAULT_SCOPES, type DefaultScope, type PluginOptions } from './types.js';

/** Where Rush reads the default entry's options, relative to the folder that holds `rush.json`. */
export const OPTIONS_FILE = optionsFileFor(DEFAULT_NAMES.pluginName);

export type OptionsResult =
  | { readonly ok: true; readonly options: PluginOptions }
  | { readonly ok: false; readonly problems: readonly string[] };

const KNOWN_OPTIONS = new Set([
  '$schema',
  'baseRef',
  'excludeRushManaged',
  'exclude',
  'config',
  'defaultScope',
]);

/**
 * Check the options Rush read from {@link OPTIONS_FILE}. Rush passes the parsed
 * file, or `{}` when there is no file, so no file selects every default.
 * `undefined` is accepted too, for callers other than Rush.
 * The manifest declares no `optionsSchema`, so this is the only check: it lists
 * every problem, and the plugin reports them as a configuration error (exit 2).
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
  for (const key of ['baseRef', 'config'] as const) {
    if (!(key in file)) continue;
    const value = file[key];
    if (typeof value === 'string' && value.length > 0) options[key] = value;
    else problems.push(`"${key}" must be a non-empty string`);
  }
  if ('excludeRushManaged' in file) {
    const value = file['excludeRushManaged'];
    if (typeof value === 'boolean') options.excludeRushManaged = value;
    else problems.push('"excludeRushManaged" must be true or false');
  }
  if ('defaultScope' in file) {
    const value = file['defaultScope'];
    if (DEFAULT_SCOPES.includes(value as DefaultScope)) {
      options.defaultScope = value as DefaultScope;
    } else {
      const allowed = DEFAULT_SCOPES.map((scope) => `"${scope}"`).join(', ');
      problems.push(`"defaultScope" must be one of ${allowed}`);
    }
  }
  if ('exclude' in file) {
    const value = file['exclude'];
    if (!Array.isArray(value) || value.some((glob) => typeof glob !== 'string' || glob === '')) {
      problems.push('"exclude" must be an array of non-empty strings');
    } else if (new Set(value).size !== value.length) {
      problems.push('"exclude" lists the same glob more than once');
    } else {
      options.exclude = value as string[];
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, options };
}
