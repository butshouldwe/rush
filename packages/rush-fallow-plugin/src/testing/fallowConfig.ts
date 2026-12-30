import type { ProcessResult } from '../scan.js';

/**
 * Answer the root pass's `fallow config show --path` as fallow does for a
 * repository with no fallow config (exit 3, nothing printed). Undefined for
 * every other run, so a fake runner can try this first and fall through.
 */
export function noRepoConfig(args: readonly string[]): ProcessResult | undefined {
  const at = args.indexOf('config');
  return at !== -1 && args[at + 1] === 'show' && args[at + 2] === '--path'
    ? { status: 3, stdout: '', stderr: '' }
    : undefined;
}

/** The `--config <file>` pair the root pass adds, as a matcher-friendly tail. */
export const ROOT_PASS_CONFIG =
  /[/\\]common[/\\]temp[/\\]fallow-rush-config-[^/\\]+[/\\]fallow-rush\.json$/;
