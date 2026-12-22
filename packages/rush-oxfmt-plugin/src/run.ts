import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Git, isFile, type IndexEntry } from './git.js';
import { compileGlobs } from './glob.js';
import { DEFAULT_NAMES, optionsFileFor, type CommandNames } from './names.js';
import { Oxfmt, resolveOxfmt, type OxfmtInstall, type OxfmtResult } from './oxfmt.js';
import {
  ExitCode,
  OxfmtPluginError,
  RUSH_MANAGED_GLOBS,
  type Io,
  type Mode,
  type PluginOptions,
  type ProcessRunner,
  type Scope,
} from './types.js';

export interface RunRequest {
  /** The folder that holds `rush.json`. Every path the plugin reports is relative to it. */
  repoRoot: string;
  mode: Mode;
  scope: Scope;
  /** Base ref for `scope: 'changed'`; falls back to `options.baseRef`, then `origin/HEAD`. */
  base?: string;
  /** `scope: 'changed'` only: fetch the base's branch before taking the merge base. */
  fetch?: boolean;
  options?: PluginOptions;
  io: Io;
  /** Process seam for tests. Defaults to `spawnSync` without a shell. */
  exec?: ProcessRunner;
  /** The oxfmt to use. Defaults to the one resolvable from this package. */
  oxfmt?: OxfmtInstall;
  /** The entry whose command and options file the messages name. Defaults to `DEFAULT_NAMES`. */
  names?: CommandNames;
}

/** How many paths a report prints before summarising the rest. */
const REPORT_LIMIT = 50;

export const defaultRunner: ProcessRunner = (bin, args, { cwd, input }) => {
  const result = spawnSync(bin, args, {
    cwd,
    input,
    shell: false,
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr ?? Buffer.alloc(0),
    error: result.error,
  };
};

/**
 * Format (`mode: 'write'`) or verify (`mode: 'check'`) the files in scope and
 * return the exit code. Never calls `process.exit`, never throws for an
 * expected failure: usage and formatter problems come back as exit codes with
 * the reason written to `io.err`.
 */
export function runOxfmt(request: RunRequest): ExitCode {
  try {
    return runUnsafe(request);
  } catch (error) {
    if (error instanceof OxfmtPluginError) {
      request.io.err(`rush-oxfmt-plugin: ${error.message}`);
      return error.exitCode;
    }
    throw error;
  }
}

function runUnsafe(request: RunRequest): ExitCode {
  const { repoRoot, mode, scope, io } = request;
  const options = request.options ?? {};
  const exec = request.exec ?? defaultRunner;
  const names = request.names ?? DEFAULT_NAMES;
  const git = new Git(exec, repoRoot);
  git.assertWorkTree();

  const excluded = compileGlobs([
    ...(options.excludeRushManaged === false ? [] : RUSH_MANAGED_GLOBS),
    ...(options.exclude ?? []),
  ]);
  const inScope = (file: string): boolean => !excluded(file);

  // Worktree files go to oxfmt by path. Index entries whose working-tree copy
  // differs (partially staged files) are formatted from the index blob, so
  // unstaged edits are never staged by accident.
  let worktreeFiles: string[] = [];
  let indexEntries: IndexEntry[] = [];

  if (scope === 'all') {
    const missing = git.missingWorktreeFiles();
    const candidates = git.allFiles().filter(inScope);
    worktreeFiles =
      missing.size === 0 ? candidates : candidates.filter((file) => !missing.has(file));
  } else if (scope === 'changed') {
    const { base, mergeBase, fetched } = git.mergeBase(
      request.base ?? options.baseRef,
      optionsFileFor(names.pluginName),
      request.fetch === true,
    );
    if (fetched && fetched.error === undefined) {
      io.out(`rush-oxfmt-plugin: fetched ${fetched.branch} from ${fetched.remote}`);
    } else if (fetched) {
      // A base that is behind only adds other people's commits to the diff, never hides yours,
      // so the check still runs: on a wider set, and the warning says so.
      io.err(
        `rush-oxfmt-plugin: could not fetch ${fetched.branch} from ${fetched.remote} ` +
          `(${fetched.error}). Checking against the local ${base}, which may be behind: ` +
          'files from commits it lacks are checked too.',
      );
    }
    io.out(`rush-oxfmt-plugin: files changed since ${base} (merge base ${mergeBase.slice(0, 12)})`);
    worktreeFiles = git
      .changedEntries(mergeBase)
      .map((entry) => entry.path)
      .filter(inScope)
      .filter((file) => isFile(repoRoot, file));
  } else {
    // Ask only about the staged files in scope: those are the only ones whose answer is used.
    const staged = git.stagedEntries().filter((entry) => inScope(entry.path));
    const unstaged = git.unstagedPaths(staged.map((entry) => entry.path));
    for (const entry of staged) {
      if (unstaged.has(entry.path)) indexEntries.push(entry);
      else worktreeFiles.push(entry.path);
    }
  }

  const total = worktreeFiles.length + indexEntries.length;
  if (total === 0) {
    io.out('rush-oxfmt-plugin: no files in scope.');
    return ExitCode.Ok;
  }

  const oxfmt = new Oxfmt(
    exec,
    request.oxfmt ?? resolveOxfmt(path.dirname(fileURLToPath(import.meta.url))),
    repoRoot,
    options.config,
  );
  if (mode === 'write' && scope === 'staged') {
    return writeStaged({ io, git, oxfmt, worktreeFiles, indexEntries, total });
  }

  const { unformatted, failures, configLoaded } = oxfmt.listDifferent(worktreeFiles);
  // A batch that exited 0, or exited 1 naming unformatted files, already loaded its configuration.
  // Confirm only when a batch exited 1 naming none, or before reading stdin's exit 1 as "no parser".
  if (failures.some((failure) => failure.status === 1) && configUnreadable(io, oxfmt)) {
    return ExitCode.FormatterError;
  }
  if (indexEntries.length > 0 && !configLoaded && configUnreadable(io, oxfmt)) {
    return ExitCode.FormatterError;
  }
  const indexChanges = formatIndexEntries(git, oxfmt, indexEntries, failures);

  if (mode === 'check') {
    reportFailures(io, failures);
    const all = [...unformatted, ...indexChanges.map(({ entry }) => entry.path)];
    if (all.length > 0) {
      io.err(`rush-oxfmt-plugin: ${all.length} of ${total} file(s) in scope are not formatted:`);
      reportPaths(io.err, all);
      io.err(`Run \`rush ${names.format}${scopeFlags(request)}\` to format them.`);
    }
    // A file oxfmt could not read is worse than one it would reformat.
    if (failures.length > 0) return ExitCode.FormatterError;
    if (all.length > 0) return ExitCode.Unformatted;
    io.out(`rush-oxfmt-plugin: ${total} file(s) in scope, all formatted (oxfmt ${oxfmt.version}).`);
    return ExitCode.Ok;
  }

  // write, whole repository or changed files: nothing was staged, so nothing is re-staged.
  const { written, failures: writeFailures } = oxfmt.write(unformatted);
  failures.push(...writeFailures);
  reportWrite(io, total, written, [], failures, oxfmt.version);
  return failures.length > 0 ? ExitCode.FormatterError : ExitCode.Ok;
}

interface StagedWrite {
  io: Io;
  git: Git;
  oxfmt: Oxfmt;
  worktreeFiles: readonly string[];
  indexEntries: readonly IndexEntry[];
  total: number;
}

/**
 * `--staged` in write mode, the pre-commit path, starting oxfmt as few times as it can. One
 * `--write` formats the files whose working tree matches the index. It leaves formatted files
 * alone, and by exiting 0 it shows the configuration loads, so neither `--list-different` nor
 * the preflight runs before it. Every path in `worktreeFiles` matched the index beforehand, so
 * `git diff` against the index names the files `--write` changed on disk without buffering file
 * contents in memory.
 */
function writeStaged(request: StagedWrite): ExitCode {
  const { io, git, oxfmt, worktreeFiles, indexEntries, total } = request;

  // `written` holds every file of a batch that exited 0. A failed batch gives no guarantee about
  // which of its files were fully written, so none of them is re-staged.
  const { written: inCleanBatches, failures } = oxfmt.write(worktreeFiles);
  // With `--write`, oxfmt exits 1 only when it cannot load its configuration: confirm, and say so.
  if (failures.some((failure) => failure.status === 1) && configUnreadable(io, oxfmt)) {
    return ExitCode.FormatterError;
  }
  const clean = new Set(inCleanBatches);
  const dirty = git.unstagedPaths(failures.length === 0 ? inCleanBatches : worktreeFiles);
  const written = inCleanBatches.filter((file) => dirty.has(file));
  const leftUnstaged =
    failures.length === 0
      ? []
      : worktreeFiles.filter((file) => !clean.has(file) && dirty.has(file));

  // A batch that exited 0 already showed the configuration loads. Without one, ask before reading
  // stdin's exit 1 as "no parser for this file type".
  if (indexEntries.length > 0 && clean.size === 0 && configUnreadable(io, oxfmt)) {
    return ExitCode.FormatterError;
  }
  const indexChanges = formatIndexEntries(git, oxfmt, indexEntries, failures);
  for (const { entry, output } of indexChanges) git.replaceIndexBlob(entry, output);
  git.add(written);

  const indexOnly = indexChanges.map(({ entry }) => entry.path);
  reportWrite(io, total, written, indexOnly, failures, oxfmt.version);
  if (leftUnstaged.length > 0) {
    io.err(
      `rush-oxfmt-plugin: ${leftUnstaged.length} file(s) were formatted on disk ` +
        'in a batch oxfmt failed, and left unstaged:',
    );
    reportPaths(io.err, leftUnstaged);
  }
  return failures.length > 0 ? ExitCode.FormatterError : ExitCode.Ok;
}

/**
 * Whether oxfmt cannot load its configuration, with the reason written to `io.err` if so. It
 * asks about a path that matches no file: a clean no-op when the configuration loads. It costs a
 * whole oxfmt process, so it runs only where an exit 1 would otherwise be misread.
 */
function configUnreadable(io: Io, oxfmt: Oxfmt): boolean {
  const preflight = oxfmt.preflight();
  if (!preflight) return false;
  reportFailures(io, [preflight]);
  io.err('rush-oxfmt-plugin: oxfmt could not load its configuration.');
  return true;
}

/** Format partially staged files from their index blobs; failures are appended to `failures`. */
function formatIndexEntries(
  git: Git,
  oxfmt: Oxfmt,
  entries: readonly IndexEntry[],
  failures: OxfmtResult[],
): Array<{ entry: IndexEntry; output: Buffer }> {
  const changes: Array<{ entry: IndexEntry; output: Buffer }> = [];
  for (const entry of entries) {
    const original = git.readBlob(entry.oid);
    const outcome = oxfmt.formatText(entry.path, original);
    if (outcome.kind === 'error') failures.push(outcome.result);
    else if (outcome.kind === 'ok' && !outcome.output.equals(original)) {
      changes.push({ entry, output: outcome.output });
    }
    // 'unsupported': oxfmt has no parser for this file type; leave it alone.
  }
  return changes;
}

function reportWrite(
  io: Io,
  total: number,
  written: readonly string[],
  indexOnly: readonly string[],
  failures: readonly OxfmtResult[],
  version: string,
): void {
  const changed = [...written, ...indexOnly];
  if (changed.length > 0) {
    io.out(`rush-oxfmt-plugin: formatted ${changed.length} of ${total} file(s):`);
    reportPaths(io.out, changed);
  } else if (failures.length === 0) {
    io.out(`rush-oxfmt-plugin: ${total} file(s) in scope, all formatted (oxfmt ${version}).`);
  }
  if (indexOnly.length > 0) {
    io.out(
      'rush-oxfmt-plugin: partially staged file(s) were formatted in the index only; ' +
        'their unstaged edits are untouched.',
    );
  }
  reportFailures(io, failures);
}

function reportPaths(write: (line: string) => void, paths: readonly string[]): void {
  for (const file of paths.slice(0, REPORT_LIMIT)) write(`  ${file}`);
  if (paths.length > REPORT_LIMIT) write(`  … and ${paths.length - REPORT_LIMIT} more`);
}

function reportFailures(io: Io, failures: readonly OxfmtResult[]): void {
  for (const failure of failures) {
    const text = `${failure.stderr}${failure.stdout}`.trim();
    if (text) io.err(text);
  }
  if (failures.length > 0) {
    io.err('rush-oxfmt-plugin: oxfmt reported errors (see above).');
  }
}

function scopeFlags(request: RunRequest): string {
  if (request.scope === 'staged') return ' --staged';
  if (request.scope === 'changed')
    return request.base ? ` --changed --base ${request.base}` : ' --changed';
  return '';
}
