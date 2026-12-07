import fs from 'node:fs';
import path from 'node:path';
import { SEEDABLE_KEYS, type SeedableKey } from './claudeState.js';
import { UsageError } from './stages.js';

/** Where a repo configures this plugin, by Rush's convention for plugin
 * options (`common/config/rush-plugins/<pluginName>.json`). */
export const PLUGIN_OPTIONS_FILE = path.join(
  'common',
  'config',
  'rush-plugins',
  'worktree-rush-plugin.json',
);

/**
 * Where worktrees live, relative to the source checkout:
 *  - `sibling`: `<parent-of-repo>/.worktrees/<repo>/<branch>`, outside the
 *    repo. Works in any repository with no configuration.
 *  - `in-repo`: `<repo>/.worktrees/<branch>`, inside the checkout. Needs
 *    `.worktrees/` to be ignored by the repo. Use it when tooling depends on
 *    the worktree's depth below the checkout (relative symlinks, for one).
 */
export const LAYOUTS = ['sibling', 'in-repo'] as const;
export type Layout = (typeof LAYOUTS)[number];

/** What the claude-bootstrap stage may copy. Both default to nothing. */
export interface ClaudeBootstrapOptions {
  /** Keys of the source checkout's `~/.claude.json` project entry to copy onto
   * the worktree's entry. A subset of `SEEDABLE_KEYS`. */
  seedKeys: SeedableKey[];
  /** Copy the untracked `.claude/settings.local.json` into the worktree. */
  copySettingsLocal: boolean;
}

export interface PluginOptions {
  layout: Layout;
  claude: ClaudeBootstrapOptions;
  /** The options file that was read, or undefined when none exists. */
  source?: string;
}

export const NO_CLAUDE_STATE: ClaudeBootstrapOptions = Object.freeze({
  seedKeys: [],
  copySettingsLocal: false,
}) as ClaudeBootstrapOptions;

export function defaultPluginOptions(): PluginOptions {
  return { layout: 'sibling', claude: { seedKeys: [], copySettingsLocal: false } };
}

export function parseLayout(raw: string, where: string): Layout {
  if ((LAYOUTS as readonly string[]).includes(raw)) return raw as Layout;
  throw new UsageError(`${where}: layout must be one of ${LAYOUTS.join(', ')} (got "${raw}")`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new UsageError(`${where}: unknown key "${key}" (allowed: ${allowed.join(', ')})`);
    }
  }
}

/** Validate a parsed options document. Strict on purpose: an unknown key is
 * an error, so a misspelled opt-in can never silently mean "off" or "on". */
export function parsePluginOptions(raw: unknown, where: string): PluginOptions {
  const options = defaultPluginOptions();
  if (!isRecord(raw)) throw new UsageError(`${where}: expected a JSON object`);
  rejectUnknownKeys(raw, ['$schema', 'layout', 'claude'], where);
  if (raw.layout !== undefined) {
    if (typeof raw.layout !== 'string') throw new UsageError(`${where}: layout must be a string`);
    options.layout = parseLayout(raw.layout, where);
  }
  if (raw.claude !== undefined) {
    const claudeWhere = `${where} → claude`;
    if (!isRecord(raw.claude)) throw new UsageError(`${claudeWhere}: expected an object`);
    rejectUnknownKeys(raw.claude, ['seedKeys', 'copySettingsLocal'], claudeWhere);
    const { seedKeys, copySettingsLocal } = raw.claude;
    if (seedKeys !== undefined) {
      if (!Array.isArray(seedKeys)) {
        throw new UsageError(`${claudeWhere}.seedKeys: expected an array of key names`);
      }
      const seen = new Set<SeedableKey>();
      for (const key of seedKeys) {
        if (typeof key !== 'string' || !(SEEDABLE_KEYS as readonly string[]).includes(key)) {
          throw new UsageError(
            `${claudeWhere}.seedKeys: "${String(key)}" is not a seedable key (allowed: ${SEEDABLE_KEYS.join(', ')})`,
          );
        }
        seen.add(key as SeedableKey);
      }
      options.claude.seedKeys = SEEDABLE_KEYS.filter((key) => seen.has(key));
    }
    if (copySettingsLocal !== undefined) {
      if (typeof copySettingsLocal !== 'boolean') {
        throw new UsageError(`${claudeWhere}.copySettingsLocal: expected true or false`);
      }
      options.claude.copySettingsLocal = copySettingsLocal;
    }
  }
  return options;
}

/** Read `<repoRoot>/common/config/rush-plugins/worktree-rush-plugin.json`.
 * A missing file means the defaults (sibling layout, no agent state copied).
 * A file that exists but cannot be read or parsed is a usage error: guessing
 * would either drop an opt-out or invent an opt-in. The file is plain JSON;
 * comments are not accepted. */
export function loadPluginOptions(repoRoot: string): PluginOptions {
  const file = path.join(repoRoot, PLUGIN_OPTIONS_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultPluginOptions();
    throw new UsageError(
      `${file}: cannot read (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new UsageError(
      `${file}: not valid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  return { ...parsePluginOptions(parsed, file), source: file };
}
