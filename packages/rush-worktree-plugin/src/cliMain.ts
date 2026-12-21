import path from 'node:path';
import { parseArgs } from 'node:util';
import type { Writable } from 'node:stream';
import { formatListReport, listWorktrees, listWorktreesAsync } from './list.js';
import { formatRemoveReport, removeWorktree } from './remove.js';
import { parseLayout, type Layout } from './pluginOptions.js';
import { findRepoRoot } from './rushRepo.js';
import { jsonFileRefusal, writeResultFile } from './jsonFile.js';
import { UsageError } from './stages.js';
import type { InvokingRush } from './rushEngine.js';
import {
  formatTemplateReport,
  formatTemplateStatus,
  refreshTemplate,
  removeTemplate,
  templateStatus,
} from './template.js';
import { toSelectorError } from './toSelector.js';
import { createWorktree, formatReport } from './worktree.js';

const HELP = `worktree-rush: fast, fully-inherited git worktrees for Rush repos

Usage (via Rush):   rush worktree-create --branch <name> [options]
                    rush worktree-create --detach <commit> --name <name> [options]
                    rush worktree-remove --branch <name> [options]
                    rush worktree-remove --name <name> [options]
                    rush worktree-template [--refresh | --remove] [options]
                    rush worktree-list [options]
Usage (standalone): worktree-rush create <branch> [options]
                    worktree-rush create --detach <commit> --name <name> [options]
                    worktree-rush remove <branch> [options]
                    worktree-rush remove --name <name> [options]
                    worktree-rush template [--refresh | --remove] [options]
                    worktree-rush list [options]

create makes the worktree (layout "sibling", the default:
<parent-of-repo>/.worktrees/<repo>/<branch>; layout "in-repo":
<repo>/.worktrees/<branch>), materializes dependencies, and, when the repo
opts in, bootstraps agent state. A new branch starts from its base: by
default the upstream remote's default branch, fetched first (a repo with no
remote uses the source checkout's HEAD). The base is recorded in git config
as branch.<name>.worktreeBase. Re-running against an existing
same-branch worktree CONVERGES it (repairs/completes the bootstrap) instead
of refusing — re-run is the recovery story.

remove is the symmetric inverse: removes the worktree, deletes the branch
after a read-only proof that the merge target already contains its work
(ancestry, tree equality, or a no-op merge, so squash merges prove too), and
prunes the seeded agent state.

A detached worktree (--detach <commit> --name <name>) is checked out at that
exact commit with no branch, for review, bisect or a benchmark, and installed
like any other; no base is recorded. remove --name takes it away when it is
clean and its HEAD is on a local or remote-tracking branch.

Options (create):
  --branch <name>    Branch for the new worktree (rush form; standalone form
                     takes it as a positional).
  --from <path>      Source checkout to inherit from (default: the repo the
                     command runs in).
  --start-point <ref>
                     Use this local commit only when creating a new local branch.
                     Existing branches/worktrees are never moved; no fetch runs.
                     Mutually exclusive with --base.
  --base <ref>       Base for a new branch. Default: "base.ref" in the options
                     file, else the upstream remote's default branch, fetched
                     first. A remote-tracking ref (origin/main) is fetched;
                     HEAD or any other ref resolves locally. Creation-only.
  --detach <commit>  Check out this local commit with a detached HEAD: no
                     branch is created and no base is recorded. Never
                     fetched. Needs --name; excludes --branch, --start-point
                     and --base.
  --name <name>      With --detach: the worktree's name, used in the layout
                     path where a branch name would be (same naming rules).
  --offline          Never fetch: use the last-known remote-tracking ref.
  --to <project>     Filtered install: pass through to \`rush install --to\`
                     (repeatable). The checkout stays full; only dependency
                     materialization narrows. Must be an npm package name
                     (@scope/name, lowercase, <=214 chars); else exit 2.
  --no-install       Skip dependency materialization.
  --no-share-store   Don't link the source's pnpm store + build cache, or the
                     folders "share" in the options file names, into the
                     worktree (sharing is default: installs hardlink from a
                     warm store, builds restore from a warm content-keyed
                     cache; if linking fails the install just runs cold).
  --layout <name>    sibling | in-repo. Overrides "layout" in
                     common/config/rush-plugins/rush-worktree-plugin.json.
                     in-repo needs .worktrees/ ignored by the repo.
  --no-warm-claude   Skip the agent-state bootstrap even when the options
                     file opts in to it.
  --hydrate          Copy the install state of the repo's template before
                     \`rush install\`, which then relinks it (pnpm's global
                     virtual store required). Default: "hydrate.enabled" in
                     the options file.
  --no-hydrate       Do not copy from the template this time.
  --no-pre-create    Do not run the "preCreate.command" check from the
                     options file this time.
  --no-post-create   Do not run "postCreate.command" from the options file
                     this time.
  --json             Print the stage-timing report as JSON on stdout.
  --json-file <file> Also write the result to <file> as one JSON document,
                     { status, exitCode, data }, and print its path. The
                     file must not exist; it is never overwritten. A
                     relative path is from the folder the command was
                     typed in.
  -h, --help         Show this help.

Options (remove):
  --branch <name>    Branch whose worktree to remove (standalone form takes
                     it as a positional).
  --name <name>      Remove the detached worktree of that name instead. It
                     must be clean, and every commit its HEAD reaches must be
                     on a local or remote-tracking branch, unless --force.
                     Excludes --branch and --merged-into.
  --from <path>      Source checkout the worktree belongs to.
  --merged-into <ref>
                     Prove the branch is contained in this ref before removal:
                     ancestry, tree equality, or a no-op merge. Default: the
                     base recorded at create, else "base.ref", else the
                     upstream remote's default branch. A remote-tracking ref
                     is fetched first.
  --force            Remove a dirty worktree / delete an unmerged branch;
                     mutually exclusive with --merged-into.
  --offline          Never fetch: prove against the last-known ref.
  --layout <name>    Must match the layout the worktree was created with.
  --json             Print the stage-timing report as JSON on stdout.
  --json-file <file> As for create.

Options (list): lists the worktrees under the layout's root, each with its
recorded base and the verdict remove would reach now (read-only: nothing is
removed).
  --from <path>      Source checkout whose worktrees to list.
  --offline          Never fetch: prove against the last-known ref.
  --layout <name>    The layout the worktrees were created with.
  --json             Print the list as JSON on stdout.
  --json-file <file> As for create.

Options (template): with neither flag, prints the template's status.
  --refresh          Build the template, or move it to the current base and
                     reinstall it, in the foreground.
  --remove           Delete the template.
  --from <path>      Source checkout the template belongs to.
  --offline          Never fetch: refresh at the last-known base.
  --json             Print the report as JSON on stdout.
  --json-file <file> As for create.

Agent state (details: README and WORKTREE-INHERITANCE.md in this package):
tracked files (.mcp.json, .claude/settings.json, skills) arrive via git.
Nothing else is copied unless the repo's options file opts in:
  "claude": { "copySettingsLocal": true }   copies .claude/settings.local.json
  "claude": { "seedKeys": [...] }           copies those keys of the source's
                                            ~/.claude.json project entry
Seedable keys: hasTrustDialogAccepted, allowedTools, enabledMcpjsonServers,
disabledMcpjsonServers, hasClaudeMdExternalIncludesApproved.

Exit codes: 0 ok · 1 a stage failed · 2 usage error
`;

/**
 * The folders and streams one run works with. The standalone bin and the Rush
 * plugin each fill it from their own process, so `run` itself reads no
 * working directory or environment variable.
 */
export interface RunContext {
  /** The folder the command was invoked from. Without `--from`, the source
   * checkout is the git repository around this folder. */
  invokedFolder: string;
  /** The working directory. A relative `--from` resolves against it when
   * `repoRoot` is absent. */
  cwd: string;
  /** The Rush repo root (the folder holding rush.json), when Rush runs the
   * command. A relative `--from` resolves against it, so a command typed in
   * a subfolder means what it means at the root. */
  repoRoot?: string;
  /** The Rush launcher running the command, when Rush runs it. A create
   * reuses it for the worktree's `rush install` when the worktree asks for
   * the same Rush version. */
  invokingRush?: InvokingRush;
  /** Default: process.stdout. */
  stdout?: Writable;
  /** Default: process.stderr. */
  stderr?: Writable;
}

/**
 * Runs one worktree-rush command line (`create|remove [branch] [options]`,
 * `template [options]` or `list [options]`)
 * and resolves to its exit code: 0 ok, 1 a stage failed, 2 usage error. The
 * standalone bin and the Rush plugin both call this. It never exits, changes
 * directory or writes to the environment.
 */
export async function run(argv: string[], context: RunContext): Promise<number> {
  return cliMainCore(argv, context, true);
}

/**
 * The synchronous core of `run`: parses argv, runs worktree-rush, and writes
 * to the context's streams. Unit tests drive it in-process (no dist build, no
 * child process).
 */
export function cliMain(argv: string[], context: RunContext): number {
  return cliMainCore(argv, context, false);
}

function cliMainCore(argv: string[], context: RunContext, asyncList: true): Promise<number>;
function cliMainCore(argv: string[], context: RunContext, asyncList: false): number;
function cliMainCore(
  argv: string[],
  context: RunContext,
  asyncList: boolean,
): number | Promise<number> {
  const stdout = context.stdout ?? process.stdout;
  const stderr = context.stderr ?? process.stderr;
  let verb: 'create' | 'remove' | 'template' | 'list' = 'create';
  let positionalBranch: string | undefined;
  let rest = argv;
  if (
    argv[0] === 'create' ||
    argv[0] === 'remove' ||
    argv[0] === 'template' ||
    argv[0] === 'list'
  ) {
    verb = argv[0];
    rest = argv.slice(1);
    if ((verb === 'create' || verb === 'remove') && rest[0] && !rest[0].startsWith('-')) {
      positionalBranch = rest[0];
      rest = rest.slice(1);
    }
  }

  let values: {
    branch?: string;
    from?: string;
    'start-point'?: string;
    base?: string;
    detach?: string;
    name?: string;
    offline?: boolean;
    'merged-into'?: string;
    to?: string[];
    force?: boolean;
    'no-install'?: boolean;
    'no-share-store'?: boolean;
    'no-warm-claude'?: boolean;
    hydrate?: boolean;
    'no-hydrate'?: boolean;
    'no-pre-create'?: boolean;
    'no-post-create'?: boolean;
    refresh?: boolean;
    remove?: boolean;
    layout?: string;
    json?: boolean;
    'json-file'?: string;
    help?: boolean;
  };
  for (const flag of [
    '--start-point',
    '--base',
    '--detach',
    '--name',
    '--merged-into',
    '--json-file',
  ]) {
    const occurrences = rest.filter((arg) => arg === flag || arg.startsWith(`${flag}=`)).length;
    if (occurrences > 1) {
      stderr.write(`${flag} may be specified only once\n\n${HELP}`);
      return 2;
    }
  }
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        branch: { type: 'string' },
        from: { type: 'string' },
        'start-point': { type: 'string' },
        base: { type: 'string' },
        detach: { type: 'string' },
        name: { type: 'string' },
        offline: { type: 'boolean' },
        'merged-into': { type: 'string' },
        to: { type: 'string', multiple: true },
        force: { type: 'boolean' },
        'no-install': { type: 'boolean' },
        'no-share-store': { type: 'boolean' },
        'no-warm-claude': { type: 'boolean' },
        hydrate: { type: 'boolean' },
        'no-hydrate': { type: 'boolean' },
        'no-pre-create': { type: 'boolean' },
        'no-post-create': { type: 'boolean' },
        refresh: { type: 'boolean' },
        remove: { type: 'boolean' },
        layout: { type: 'string' },
        json: { type: 'boolean' },
        'json-file': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (err) {
    stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    return 2;
  }

  const toError = toSelectorError(values.to);
  if (toError) {
    stderr.write(`${toError}\n\n${HELP}`);
    return 2;
  }

  if (values.help) {
    stdout.write(HELP);
    return 0;
  }

  if (values['start-point'] === '') {
    stderr.write(`--start-point requires one non-empty value\n\n${HELP}`);
    return 2;
  }
  if (verb === 'remove' && values['start-point'] !== undefined) {
    stderr.write(`--start-point is valid only for create\n\n${HELP}`);
    return 2;
  }
  if (values.base === '') {
    stderr.write(`--base requires one non-empty value\n\n${HELP}`);
    return 2;
  }
  if (verb === 'remove' && values.base !== undefined) {
    stderr.write(`--base is valid only for create\n\n${HELP}`);
    return 2;
  }
  if (values.base !== undefined && values['start-point'] !== undefined) {
    stderr.write(`--base and --start-point are mutually exclusive\n\n${HELP}`);
    return 2;
  }
  if (values['merged-into'] === '') {
    stderr.write(`--merged-into requires one non-empty value\n\n${HELP}`);
    return 2;
  }
  if (verb === 'create' && values['merged-into'] !== undefined) {
    stderr.write(`--merged-into is valid only for remove\n\n${HELP}`);
    return 2;
  }
  if (values['merged-into'] !== undefined && values.force) {
    stderr.write(`--merged-into and --force are mutually exclusive\n\n${HELP}`);
    return 2;
  }
  for (const flag of ['detach', 'name'] as const) {
    if (values[flag] === '') {
      stderr.write(`--${flag} requires one non-empty value\n\n${HELP}`);
      return 2;
    }
  }
  if (verb === 'remove' && values.detach !== undefined) {
    stderr.write(`--detach is valid only for create\n\n${HELP}`);
    return 2;
  }
  for (const flag of ['start-point', 'base'] as const) {
    if (values.detach !== undefined && values[flag] !== undefined) {
      stderr.write(`--detach and --${flag} are mutually exclusive\n\n${HELP}`);
      return 2;
    }
  }
  if (values.name !== undefined && values['merged-into'] !== undefined) {
    stderr.write(`--name and --merged-into are mutually exclusive\n\n${HELP}`);
    return 2;
  }

  // The template verb takes none of create's or remove's flags, and they
  // take none of its own.
  const templateFlags = new Set(['refresh', 'remove']);
  const shared = new Set(['from', 'offline', 'json', 'json-file', 'help']);
  // list takes the shared flags and --layout, and nothing else.
  const listFlags = new Set([...shared, 'layout']);
  for (const [flag, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (verb === 'list') {
      if (listFlags.has(flag)) continue;
      stderr.write(`--${flag} is not valid for list\n\n${HELP}`);
      return 2;
    }
    const forTemplate = templateFlags.has(flag);
    if (verb === 'template' ? !forTemplate && !shared.has(flag) : forTemplate) {
      stderr.write(
        `--${flag} is valid only for ${forTemplate ? 'template' : flag === 'layout' ? 'create, remove and list' : 'create and remove'}\n\n${HELP}`,
      );
      return 2;
    }
  }
  const createOnlyFlags = ['hydrate', 'no-hydrate', 'no-pre-create', 'no-post-create'] as const;
  const createOnly = createOnlyFlags.find((flag) => values[flag]);
  if (verb === 'remove' && createOnly !== undefined) {
    stderr.write(`--${createOnly} is valid only for create\n\n${HELP}`);
    return 2;
  }
  if (values.hydrate && values['no-hydrate']) {
    stderr.write(`--hydrate and --no-hydrate are mutually exclusive\n\n${HELP}`);
    return 2;
  }
  if (values.refresh && values.remove) {
    stderr.write(`--refresh and --remove are mutually exclusive\n\n${HELP}`);
    return 2;
  }

  let layout: Layout | undefined;
  if (values.layout !== undefined) {
    try {
      layout = parseLayout(values.layout, '--layout');
    } catch (err) {
      stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
      return 2;
    }
  }

  const from =
    values.from === undefined
      ? undefined
      : path.resolve(context.repoRoot ?? context.cwd, values.from);

  // An error in the command line, including a missing branch name (checked
  // below), writes no file. A run that gets past the command line writes
  // one: exit 0, exit 1, or exit 2 for a usage error found while running.
  let jsonFile: string | undefined;
  if (values['json-file'] !== undefined) {
    if (values['json-file'] === '') {
      stderr.write(`--json-file requires one non-empty value\n\n${HELP}`);
      return 2;
    }
    jsonFile = path.resolve(context.invokedFolder, values['json-file']);
    const refusal = jsonFileRefusal(jsonFile);
    if (refusal !== undefined) {
      stderr.write(`worktree-rush: ${refusal}\n`);
      return 2;
    }
  }
  /** Prints the result as before (JSON or the human report), then writes it
   * to the --json-file, if any. */
  const finish = (exitCode: number, data: unknown, human: () => string): number => {
    stdout.write(values.json ? `${JSON.stringify(data, null, 2)}\n` : human());
    if (jsonFile === undefined) return exitCode;
    return writeResultFile(jsonFile, exitCode, data, values.json ? undefined : stdout, stderr);
  };
  /** A run that threw: usage errors are 2, anything else 1. */
  const fail = (err: unknown): number => {
    const message = err instanceof Error ? err.message : String(err);
    stderr.write(`worktree-rush: ${message}\n`);
    const exitCode = err instanceof UsageError ? 2 : 1;
    if (jsonFile === undefined) return exitCode;
    return writeResultFile(
      jsonFile,
      exitCode,
      { error: message },
      values.json ? undefined : stdout,
      stderr,
    );
  };
  if (verb === 'list') {
    if (asyncList) {
      return (async () => {
        try {
          const { checkout: sourceRoot } = findRepoRoot(from ?? context.invokedFolder);
          const result = await listWorktreesAsync(sourceRoot, {
            from,
            offline: values.offline,
            layout,
          });
          return finish(result.ok ? 0 : 1, result, () => formatListReport(result));
        } catch (err) {
          return fail(err);
        }
      })();
    }
    try {
      // The checkout it was typed in, not the main one: list maps it to the
      // main checkout itself, and warns when the two options files differ.
      const { checkout: sourceRoot } = findRepoRoot(from ?? context.invokedFolder);
      const result = listWorktrees(sourceRoot, { from, offline: values.offline, layout });
      return finish(result.ok ? 0 : 1, result, () => formatListReport(result));
    } catch (err) {
      return fail(err);
    }
  }

  if (verb === 'template') {
    try {
      const { root: sourceRoot } = findRepoRoot(from ?? context.invokedFolder);
      const options = {
        from,
        offline: values.offline,
        ...(context.invokingRush === undefined ? {} : { invokingRush: context.invokingRush }),
      };
      if (values.refresh || values.remove) {
        const result = values.refresh
          ? refreshTemplate(sourceRoot, options)
          : removeTemplate(sourceRoot, options);
        return finish(result.ok ? 0 : 1, result, () => formatTemplateReport(result));
      }
      const status = templateStatus(sourceRoot, options);
      return finish(0, status, () => formatTemplateStatus(status));
    } catch (err) {
      return fail(err);
    }
  }

  const branch = values.branch ?? positionalBranch;
  // A detached worktree is named by --name, and has no branch.
  for (const flag of ['detach', 'name'] as const) {
    if (values[flag] !== undefined && branch !== undefined) {
      stderr.write(`--${flag} and --branch are mutually exclusive\n\n${HELP}`);
      return 2;
    }
  }
  if (verb === 'create' && values.name !== undefined && values.detach === undefined) {
    stderr.write(`--name is valid only with --detach\n\n${HELP}`);
    return 2;
  }
  if (verb === 'create' && values.detach !== undefined && values.name === undefined) {
    stderr.write(`--detach needs --name <name> for the worktree directory\n\n${HELP}`);
    return 2;
  }
  if (!branch && values.name === undefined) {
    stderr.write(
      `a branch name is required (--branch <name>, or \`worktree-rush ${verb} <branch>\`; a detached worktree takes --name <name>)\n\n${HELP}`,
    );
    return 2;
  }

  try {
    // create and remove find the main checkout themselves; handing them the
    // checkout the command runs in lets them say when its options file is not
    // the one that applies.
    const { checkout: sourceRoot } = findRepoRoot(from ?? context.invokedFolder);
    if (verb === 'remove') {
      const result = removeWorktree(sourceRoot, {
        branch,
        name: values.name,
        from,
        force: values.force,
        mergedInto: values['merged-into'],
        offline: values.offline,
        layout,
      });
      return finish(result.ok ? 0 : 1, result, () => formatRemoveReport(result));
    }
    const result = createWorktree(sourceRoot, {
      branch,
      detach: values.detach,
      name: values.name,
      from,
      startPoint: values['start-point'],
      base: values.base,
      offline: values.offline,
      to: values.to,
      install: !values['no-install'],
      shareStore: !values['no-share-store'],
      warmClaude: !values['no-warm-claude'],
      ...(values.hydrate ? { hydrate: true } : values['no-hydrate'] ? { hydrate: false } : {}),
      ...(values['no-pre-create'] ? { preCreate: false } : {}),
      ...(values['no-post-create'] ? { postCreate: false } : {}),
      layout,
      ...(context.invokingRush === undefined ? {} : { invokingRush: context.invokingRush }),
    });
    return finish(result.ok ? 0 : 1, result, () => formatReport(result));
  } catch (err) {
    // Family exit contract: 2 is reserved for usage/validation errors
    // (bad branch name, not in a repo); unexpected runtime throws are 1.
    return fail(err);
  }
}
