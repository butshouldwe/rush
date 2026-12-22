import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SEEDABLE_KEYS, type SeedableKey } from './claudeState.js';
import { INSTALL_FAILURE_CLASSES, type InstallHints } from './installFailure.js';
import { UsageError } from './stages.js';

/** Where a repo configures this plugin, by Rush's convention for plugin
 * options (`common/config/rush-plugins/<pluginName>.json`). */
export const PLUGIN_OPTIONS_FILE = path.join(
  'common',
  'config',
  'rush-plugins',
  'rush-worktree-plugin.json',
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

/** Which ref new branches start from and removal proves against, and how it
 * is fetched. */
export interface BaseOptions {
  /** `HEAD` (the source checkout's HEAD, never fetched), a remote-tracking
   * ref such as `origin/main` (fetched first), a bare remote name (its
   * default branch), or any local ref. Absent: the upstream remote's default
   * branch. */
  ref?: string;
  /** Fetch remote-tracking refs before using them. `--offline` turns this
   * off for one run. */
  fetch: boolean;
  /** Skip the fetch when that branch tip was fetched this recently. 0 always
   * fetches. */
  fetchMaxAgeSeconds: number;
  /** Give up on a fetch after this long and use the last-known ref. */
  fetchTimeoutSeconds: number;
}

/** When a background refresh of the template runs. */
export const REFRESH_MODES = ['background', 'manual'] as const;
export type RefreshMode = (typeof REFRESH_MODES)[number];

/** Whether new worktrees copy their install state from the template (see
 * template.ts). */
export interface HydrateOptions {
  /** Copy from the template before `rush install`. Default false. */
  enabled: boolean;
  /** `background` (default): a create that finds the template missing or
   * stale starts a detached refresh after its own install. `manual`: only
   * `rush worktree-template --refresh` builds or refreshes it. */
  refresh: RefreshMode;
}

/** How `rush install` runs in a worktree (and in the template). */
export interface InstallOptions {
  /** Stop an install still running after this long, together with every
   * process it started, and report it as `timeout`. */
  timeoutSeconds: number;
  /** Text appended to the remedy of a failure class, for what only this
   * repository knows: where to renew a registry token, which VPN to use. */
  hints: InstallHints;
}

/** A command the options file names for create to run (see commandStage.ts). */
export interface CommandOptions {
  /** The program, then its arguments, each passed exactly as given: no shell
   * starts it. Absent: the stage does not run. */
  command?: string[];
  /** Stop the command, with every process it started, after this long. */
  timeoutSeconds: number;
}

/** The folders share-store-and-cache links, by the key that names each one's
 * target: `pnpmStore` is `common/temp/pnpm-store`, `buildCache` is
 * `common/temp/build-cache`. */
export const SHARE_KEYS = ['pnpmStore', 'buildCache'] as const;
export type ShareKey = (typeof SHARE_KEYS)[number];

/** Operating systems a per-platform `share` target map may name. */
export const SHARE_PLATFORMS = ['darwin', 'linux', 'win32'] as const;
export type SharePlatform = (typeof SHARE_PLATFORMS)[number];
export type PlatformShareTarget = Partial<Record<SharePlatform, string>>;
export type ShareTargetInput = string | PlatformShareTarget;

/** What share-store-and-cache links each folder to (see install.ts), resolved
 * for the active platform. A key that is absent means the main checkout's own
 * folder at the same place. */
export type ShareOptions = Partial<Record<ShareKey, string>>;

/** A command create runs in every worktree it makes or converges on, after
 * every other stage succeeded (see postCreate.ts). */
export type PostCreateOptions = CommandOptions;

/** A check create runs in the source checkout before it fetches or creates
 * anything; a failure stops the create (see preCreate.ts). */
export type PreCreateOptions = CommandOptions;

export interface PluginOptions {
  layout: Layout;
  claude: ClaudeBootstrapOptions;
  base: BaseOptions;
  hydrate: HydrateOptions;
  install: InstallOptions;
  preCreate: PreCreateOptions;
  postCreate: PostCreateOptions;
  share: ShareOptions;
  /** The options file that was read, or undefined when none exists. */
  source?: string;
}

export const NO_CLAUDE_STATE: ClaudeBootstrapOptions = Object.freeze({
  seedKeys: [],
  copySettingsLocal: false,
}) as ClaudeBootstrapOptions;

export function defaultPluginOptions(): PluginOptions {
  return {
    layout: 'sibling',
    claude: { seedKeys: [], copySettingsLocal: false },
    base: { fetch: true, fetchMaxAgeSeconds: 600, fetchTimeoutSeconds: 10 },
    hydrate: { enabled: false, refresh: 'background' },
    install: { timeoutSeconds: DEFAULT_INSTALL_TIMEOUT_SECONDS, hints: {} },
    preCreate: { timeoutSeconds: DEFAULT_PRE_CREATE_TIMEOUT_SECONDS },
    postCreate: { timeoutSeconds: DEFAULT_POST_CREATE_TIMEOUT_SECONDS },
    share: {},
  };
}

/** 1 minute: a check, not a build. Room for a few round trips to a registry,
 * short enough that a hung one does not hold up the create for long. */
export const DEFAULT_PRE_CREATE_TIMEOUT_SECONDS = 60;
/** 10 minutes: room for a setup script that builds a little, short enough
 * that a hung one ends with a reason. */
export const DEFAULT_POST_CREATE_TIMEOUT_SECONDS = 600;
/** Most elements a configured command may have: a program and its
 * arguments, not a generated list. */
const MAX_COMMAND_ARGS = 64;

/** 20 minutes: well past a cold install of a large monorepo, short enough
 * that a stalled one ends with a reason inside a long agent-hook timeout. */
export const DEFAULT_INSTALL_TIMEOUT_SECONDS = 1200;
/** A day: a deadline longer than this is no deadline. */
const MAX_INSTALL_TIMEOUT_SECONDS = 86_400;
/** Longest hint accepted: a hint is a sentence or two, not a runbook. */
const MAX_HINT_LENGTH = 500;

function parseInstallOptions(raw: unknown, where: string): InstallOptions {
  const install = defaultPluginOptions().install;
  if (!isRecord(raw)) throw new UsageError(`${where}: expected an object`);
  rejectUnknownKeys(raw, ['timeoutSeconds', 'hints'], where);
  if (raw.timeoutSeconds !== undefined) {
    install.timeoutSeconds = parseWholeSeconds(
      raw.timeoutSeconds,
      `${where}.timeoutSeconds`,
      1,
      MAX_INSTALL_TIMEOUT_SECONDS,
    );
  }
  if (raw.hints !== undefined) {
    const hintsWhere = `${where}.hints`;
    if (!isRecord(raw.hints)) throw new UsageError(`${hintsWhere}: expected an object`);
    rejectUnknownKeys(raw.hints, INSTALL_FAILURE_CLASSES, hintsWhere);
    for (const [kind, text] of Object.entries(raw.hints)) {
      if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_HINT_LENGTH) {
        throw new UsageError(
          `${hintsWhere}.${kind}: expected a non-empty string of at most ${MAX_HINT_LENGTH} characters`,
        );
      }
      install.hints[kind as keyof InstallHints] = text;
    }
  }
  return install;
}

/** `preCreate` and `postCreate` share one shape and one set of rules; only
 * the default timeout differs. */
function parseCommandOptions(
  raw: unknown,
  where: string,
  defaults: CommandOptions,
): CommandOptions {
  const parsed: CommandOptions = { ...defaults };
  if (!isRecord(raw)) throw new UsageError(`${where}: expected an object`);
  rejectUnknownKeys(raw, ['command', 'timeoutSeconds'], where);
  if (raw.command !== undefined) {
    const commandWhere = `${where}.command`;
    const { command } = raw;
    if (
      !Array.isArray(command) ||
      command.length === 0 ||
      command.length > MAX_COMMAND_ARGS ||
      !command.every((part) => typeof part === 'string' && !part.includes('\0'))
    ) {
      throw new UsageError(
        `${commandWhere}: expected an array of 1 to ${MAX_COMMAND_ARGS} strings, the program and then its arguments (no shell starts it, so give each argument as its own string)`,
      );
    }
    if ((command[0] as string).trim().length === 0) {
      throw new UsageError(`${commandWhere}: the first element, the program, is empty`);
    }
    parsed.command = [...(command as string[])];
  }
  if (raw.timeoutSeconds !== undefined) {
    parsed.timeoutSeconds = parseWholeSeconds(
      raw.timeoutSeconds,
      `${where}.timeoutSeconds`,
      1,
      MAX_INSTALL_TIMEOUT_SECONDS,
    );
  }
  return parsed;
}

function parseSingleSharePath(value: unknown, where: string, homedir: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new UsageError(
      `${where}: expected a non-empty path, absolute or relative to the main checkout`,
    );
  }
  const home = value === '~' || value.startsWith('~/');
  if (value.startsWith('~') && !home) {
    throw new UsageError(
      `${where}: only a leading "~/" (the home folder) is expanded, not "~user"`,
    );
  }
  return home ? path.join(homedir, value.slice(1)) : value;
}

/** Each target is either a path string or a per-OS map `{ darwin?, linux?, win32? }`.
 * Every supplied path is validated up front (so a broken inactive-OS path fails
 * immediately), and `~/` expands to `homedir`. When a platform map omits the
 * running OS, the key stays unset so the checkout falls back to its default. */
function parseShareOptions(
  raw: unknown,
  where: string,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir(),
): ShareOptions {
  const share: ShareOptions = {};
  if (!isRecord(raw)) throw new UsageError(`${where}: expected an object`);
  rejectUnknownKeys(raw, SHARE_KEYS, where);
  for (const key of SHARE_KEYS) {
    const value = raw[key];
    if (value === undefined) continue;
    const keyWhere = `${where}.${key}`;
    if (typeof value === 'string') {
      share[key] = parseSingleSharePath(value, keyWhere, homedir);
      continue;
    }
    if (!isRecord(value)) {
      throw new UsageError(
        `${keyWhere}: expected a non-empty path string or a platform map { ${SHARE_PLATFORMS.join(', ')} }`,
      );
    }
    rejectUnknownKeys(value, SHARE_PLATFORMS, keyWhere);
    if (Object.keys(value).length === 0) {
      throw new UsageError(
        `${keyWhere}: expected at least one platform key (${SHARE_PLATFORMS.join(', ')})`,
      );
    }
    const resolvedByOs: Partial<Record<SharePlatform, string>> = {};
    for (const osKey of SHARE_PLATFORMS) {
      const osPath = value[osKey];
      if (osPath === undefined) continue;
      resolvedByOs[osKey] = parseSingleSharePath(osPath, `${keyWhere}.${osKey}`, homedir);
    }
    if ((SHARE_PLATFORMS as readonly string[]).includes(platform)) {
      const chosen = resolvedByOs[platform as SharePlatform];
      if (chosen !== undefined) share[key] = chosen;
    }
  }
  return share;
}

function parseHydrateOptions(raw: unknown, where: string): HydrateOptions {
  const hydrate = defaultPluginOptions().hydrate;
  if (!isRecord(raw)) throw new UsageError(`${where}: expected an object`);
  rejectUnknownKeys(raw, ['enabled', 'refresh'], where);
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      throw new UsageError(`${where}.enabled: expected true or false`);
    }
    hydrate.enabled = raw.enabled;
  }
  if (raw.refresh !== undefined) {
    if (
      typeof raw.refresh !== 'string' ||
      !(REFRESH_MODES as readonly string[]).includes(raw.refresh)
    ) {
      throw new UsageError(`${where}.refresh: expected one of ${REFRESH_MODES.join(', ')}`);
    }
    hydrate.refresh = raw.refresh as RefreshMode;
  }
  return hydrate;
}

/** The longest fetch timeout accepted: a create that waits longer than this
 * on the network is better off failing over to the last-known ref. */
const MAX_FETCH_TIMEOUT_SECONDS = 600;

function parseWholeSeconds(value: unknown, where: string, min: number, max?: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    (max !== undefined && value > max)
  ) {
    const range = max === undefined ? `${min} or more` : `from ${min} to ${max}`;
    throw new UsageError(`${where}: expected a whole number ${range} (seconds)`);
  }
  return value;
}

function parseBaseOptions(raw: unknown, where: string): BaseOptions {
  const base = defaultPluginOptions().base;
  if (!isRecord(raw)) throw new UsageError(`${where}: expected an object`);
  rejectUnknownKeys(raw, ['ref', 'fetch', 'fetchMaxAgeSeconds', 'fetchTimeoutSeconds'], where);
  if (raw.ref !== undefined) {
    if (typeof raw.ref !== 'string' || raw.ref.length === 0 || raw.ref.startsWith('-')) {
      throw new UsageError(`${where}.ref: expected a non-empty ref name`);
    }
    base.ref = raw.ref;
  }
  if (raw.fetch !== undefined) {
    if (typeof raw.fetch !== 'boolean')
      throw new UsageError(`${where}.fetch: expected true or false`);
    base.fetch = raw.fetch;
  }
  if (raw.fetchMaxAgeSeconds !== undefined) {
    base.fetchMaxAgeSeconds = parseWholeSeconds(
      raw.fetchMaxAgeSeconds,
      `${where}.fetchMaxAgeSeconds`,
      0,
    );
  }
  if (raw.fetchTimeoutSeconds !== undefined) {
    base.fetchTimeoutSeconds = parseWholeSeconds(
      raw.fetchTimeoutSeconds,
      `${where}.fetchTimeoutSeconds`,
      1,
      MAX_FETCH_TIMEOUT_SECONDS,
    );
  }
  return base;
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

export interface ParsePluginOptionsContext {
  platform?: NodeJS.Platform;
  homedir?: string;
}

/** Validate a parsed options document. Strict on purpose: an unknown key is
 * an error, so a misspelled opt-in can never silently mean "off" or "on". */
export function parsePluginOptions(
  raw: unknown,
  where: string,
  context: ParsePluginOptionsContext = {},
): PluginOptions {
  const options = defaultPluginOptions();
  if (!isRecord(raw)) throw new UsageError(`${where}: expected a JSON object`);
  rejectUnknownKeys(
    raw,
    [
      '$schema',
      'layout',
      'claude',
      'base',
      'hydrate',
      'install',
      'preCreate',
      'postCreate',
      'share',
    ],
    where,
  );
  if (raw.share !== undefined) {
    options.share = parseShareOptions(
      raw.share,
      `${where} → share`,
      context.platform,
      context.homedir,
    );
  }
  if (raw.preCreate !== undefined) {
    options.preCreate = parseCommandOptions(
      raw.preCreate,
      `${where} → preCreate`,
      options.preCreate,
    );
  }
  if (raw.postCreate !== undefined) {
    options.postCreate = parseCommandOptions(
      raw.postCreate,
      `${where} → postCreate`,
      options.postCreate,
    );
  }
  if (raw.base !== undefined) options.base = parseBaseOptions(raw.base, `${where} → base`);
  if (raw.install !== undefined) {
    options.install = parseInstallOptions(raw.install, `${where} → install`);
  }
  if (raw.hydrate !== undefined) {
    options.hydrate = parseHydrateOptions(raw.hydrate, `${where} → hydrate`);
  }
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

/** Read `<repoRoot>/common/config/rush-plugins/rush-worktree-plugin.json`.
 * A missing file means the defaults (sibling layout, no agent state copied).
 * A file that exists but cannot be read or parsed is a usage error: guessing
 * would either drop an opt-out or invent an opt-in. The file is plain JSON;
 * comments are not accepted. */
export function loadPluginOptions(
  repoRoot: string,
  context: ParsePluginOptionsContext = {},
): PluginOptions {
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
  return { ...parsePluginOptions(parsed, file, context), source: file };
}
