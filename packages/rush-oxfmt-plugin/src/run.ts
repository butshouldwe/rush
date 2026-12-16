import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Git, type IndexEntry } from './git.js';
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
  let restage = false;

  if (scope === 'all') {
    worktreeFiles = git
      .allFiles()
      .filter(inScope)
      .filter((file) => isFile(repoRoot, file));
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
    restage = mode === 'write';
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
  const preflight = oxfmt.preflight();
  if (preflight) {
    reportFailures(io, [preflight]);
    io.err('rush-oxfmt-plugin: oxfmt could not load its configuration.');
    return ExitCode.FormatterError;
  }

  const { unformatted, failures } = oxfmt.listDifferent(worktreeFiles);
  const indexChanges: Array<{ entry: IndexEntry; output: Buffer }> = [];
  for (const entry of indexEntries) {
    const original = git.readBlob(entry.oid);
    const outcome = oxfmt.formatText(entry.path, original);
    if (outcome.kind === 'error') failures.push(outcome.result);
    else if (outcome.kind === 'ok' && !outcome.output.equals(original)) {
      indexChanges.push({ entry, output: outcome.output });
    }
    // 'unsupported': oxfmt has no parser for this file type; leave it alone.
  }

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

  // write
  const { written, failures: writeFailures } = oxfmt.write(unformatted);
  failures.push(...writeFailures);
  for (const { entry, output } of indexChanges) git.replaceIndexBlob(entry, output);
  if (restage) git.add(written);

  const changed = [...written, ...indexChanges.map(({ entry }) => entry.path)];
  if (changed.length > 0) {
    io.out(`rush-oxfmt-plugin: formatted ${changed.length} of ${total} file(s):`);
    reportPaths(io.out, changed);
  } else if (failures.length === 0) {
    io.out(`rush-oxfmt-plugin: ${total} file(s) in scope, all formatted (oxfmt ${oxfmt.version}).`);
  }
  if (indexChanges.length > 0) {
    io.out(
      'rush-oxfmt-plugin: partially staged file(s) were formatted in the index only; ' +
        'their unstaged edits are untouched.',
    );
  }
  reportFailures(io, failures);
  return failures.length > 0 ? ExitCode.FormatterError : ExitCode.Ok;
}

function isFile(root: string, file: string): boolean {
  try {
    return fs.lstatSync(path.join(root, file)).isFile();
  } catch {
    return false;
  }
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
