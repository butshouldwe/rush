/**
 * The plugin's own check of its options file.
 *
 * Rush hands the plugin the parsed content of
 * `common/config/rush-plugins/rush-cache-key-plugin.json`, or `{}` when the file is missing. The
 * manifest declares no `optionsSchema`, so Rush does not check the content: with a schema, a
 * missing file makes Rush refuse every command, because this plugin has no associated commands and
 * loads for all of them. Checking here instead lets the plugin turn itself off with a warning
 * while Rush runs as usual.
 */

/** Options read from `common/config/rush-plugins/rush-cache-key-plugin.json`. */
export interface CacheKeyOptions {
  /** Rush versions this plugin has been verified against. On any other version it stays off. */
  readonly supportedRushVersions?: readonly string[];
  /**
   * Optional phase names (for example `["_phase:build", "_phase:test"]`) to scope cache-key
   * annotation and deliberate `Off:` warnings to. When omitted, every phased operation is covered.
   */
  readonly phases?: readonly string[];
}

export type OptionsResult =
  | { readonly ok: true; readonly options: CacheKeyOptions }
  | { readonly ok: false; readonly problems: readonly string[] };

const KNOWN_FIELDS: ReadonlySet<string> = new Set(['$schema', 'supportedRushVersions', 'phases']);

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
  const { $schema, supportedRushVersions, phases } = raw;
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
  if (
    phases !== undefined &&
    !(
      Array.isArray(phases) &&
      phases.every((phase) => typeof phase === 'string' && phase.length > 0)
    )
  ) {
    problems.push('"phases" must be an array of non-empty phase names');
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    options: {
      ...(supportedRushVersions === undefined
        ? {}
        : { supportedRushVersions: supportedRushVersions as string[] }),
      ...(phases === undefined ? {} : { phases: phases as string[] }),
    },
  };
}
