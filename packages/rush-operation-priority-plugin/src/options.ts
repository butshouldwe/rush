/**
 * The plugin's own check of its options file.
 *
 * Rush hands the plugin the parsed content of
 * `common/config/rush-plugins/rush-operation-priority-plugin.json`, or `{}` when the file is
 * missing. The manifest declares no `optionsSchema`, so Rush does not check the content: with a
 * schema, a missing file makes Rush refuse every command, `rush install` and `rush build`
 * included, because this plugin has no associated commands and loads for all of them. Checking
 * here instead lets the plugin turn itself off with a warning while Rush runs as usual.
 */
import type { PrioritiesByPhase } from './priority.js';

/** Options read from `common/config/rush-plugins/rush-operation-priority-plugin.json`. */
export interface OperationPriorityOptions {
  /** Rush versions this plugin has been verified against. On any other version it stays off. */
  readonly supportedRushVersions?: readonly string[];
  /** Where the durations came from: the query, its time window and when it was read. */
  readonly source?: string;
  /** Expected duration in whole seconds, by phase name, then by package name. */
  readonly priorities?: PrioritiesByPhase;
}

export type OptionsResult =
  | { readonly ok: true; readonly options: OperationPriorityOptions }
  | { readonly ok: false; readonly problems: readonly string[] };

const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  '$schema',
  'supportedRushVersions',
  'source',
  'priorities',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Checks the options Rush passed. Every problem is reported, not only the first. */
export function readOptions(raw: unknown): OptionsResult {
  if (raw === undefined) return { ok: true, options: {} };
  if (!isPlainObject(raw)) return { ok: false, problems: ['the file must hold a JSON object'] };

  const problems: string[] = [];
  for (const field of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(field)) problems.push(`unknown field "${field}"`);
  }
  const { $schema, supportedRushVersions, source, priorities } = raw;
  if ($schema !== undefined && typeof $schema !== 'string') {
    problems.push('"$schema" must be a string');
  }
  if (
    supportedRushVersions !== undefined &&
    !(
      Array.isArray(supportedRushVersions) &&
      supportedRushVersions.every((version) => typeof version === 'string')
    )
  ) {
    problems.push('"supportedRushVersions" must be an array of version strings');
  }
  if (source !== undefined && typeof source !== 'string') {
    problems.push('"source" must be a string');
  }
  if (priorities !== undefined) {
    if (!isPlainObject(priorities)) {
      problems.push('"priorities" must be an object keyed by phase name');
    } else {
      for (const [phase, byPackage] of Object.entries(priorities)) {
        if (!isPlainObject(byPackage)) {
          problems.push(`"priorities.${phase}" must be an object keyed by package name`);
          continue;
        }
        for (const [packageName, seconds] of Object.entries(byPackage)) {
          if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 0) {
            problems.push(
              `"priorities.${phase}.${packageName}" must be a whole number of seconds, 0 or more`,
            );
          }
        }
      }
    }
  }
  return problems.length > 0
    ? { ok: false, problems }
    : { ok: true, options: raw as OperationPriorityOptions };
}
