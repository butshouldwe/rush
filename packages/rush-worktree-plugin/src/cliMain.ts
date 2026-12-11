import path from 'node:path';
import { parseArgs } from 'node:util';
import type { Writable } from 'node:stream';
import { formatRemoveReport, removeWorktree } from './remove.js';
import { parseLayout, type Layout } from './pluginOptions.js';
import { findRepoRoot } from './rushRepo.js';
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
                    rush worktree-remove --branch <name> [options]
                    rush worktree-template [--refresh | --remove] [options]
Usage (standalone): worktree-rush create <branch> [options]
                    worktree-rush remove <branch> [options]
                    worktree-rush template [--refresh | --remove] [options]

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
  --offline          Never fetch: use the last-known remote-tracking ref.
  --to <project>     Filtered install: pass through to \`rush install --to\`
                     (repeatable). The checkout stays full; only dependency
                     materialization narrows. Must be an npm package name
                     (@scope/name, lowercase, <=214 chars); else exit 2.
  --no-install       Skip dependency materialization.
  --no-share-store   Don't link the source's pnpm store + build cache into the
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
  --json             Print the stage-timing report as JSON on stdout.
  -h, --help         Show this help.

Options (remove):
  --branch <name>    Branch whose worktree to remove (standalone form takes
                     it as a positional).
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

Options (template): with neither flag, prints the template's status.
  --refresh          Build the template, or move it to the current base and
                     reinstall it, in the foreground.
  --remove           Delete the template.
  --from <path>      Source checkout the template belongs to.
  --offline          Never fetch: refresh at the last-known base.
  --json             Print the report as JSON on stdout.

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
 * Runs one worktree-rush command line (`create|remove [branch] [options]`)
 * and resolves to its exit code: 0 ok, 1 a stage failed, 2 usage error. The
 * standalone bin and the Rush plugin both call this. It never exits, changes
 * directory or writes to the environment.
 */
export async function run(argv: string[], context: RunContext): Promise<number> {
  return cliMain(argv, context);
}

/**
 * The synchronous core of `run`: parses argv, runs worktree-rush, and writes
 * to the context's streams. Unit tests drive it in-process (no dist build, no
 * child process).
 */
export function cliMain(argv: string[], context: RunContext): number {
  const stdout = context.stdout ?? process.stdout;
  const stderr = context.stderr ?? process.stderr;
  let verb: 'create' | 'remove' | 'template' = 'create';
  let positionalBranch: string | undefined;
  let rest = argv;
  if (argv[0] === 'create' || argv[0] === 'remove' || argv[0] === 'template') {
    verb = argv[0];
    rest = argv.slice(1);
    if (verb !== 'template' && rest[0] && !rest[0].startsWith('-')) {
      positionalBranch = rest[0];
      rest = rest.slice(1);
    }
  }

  let values: {
    branch?: string;
    from?: string;
    'start-point'?: string;
    base?: string;
    offline?: boolean;
    'merged-into'?: string;
    to?: string[];
    force?: boolean;
    'no-install'?: boolean;
    'no-share-store'?: boolean;
    'no-warm-claude'?: boolean;
    hydrate?: boolean;
    'no-hydrate'?: boolean;
    refresh?: boolean;
    remove?: boolean;
    layout?: string;
    json?: boolean;
    help?: boolean;
  };
  for (const flag of ['--start-point', '--base', '--merged-into']) {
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
        offline: { type: 'boolean' },
        'merged-into': { type: 'string' },
        to: { type: 'string', multiple: true },
        force: { type: 'boolean' },
        'no-install': { type: 'boolean' },
        'no-share-store': { type: 'boolean' },
        'no-warm-claude': { type: 'boolean' },
        hydrate: { type: 'boolean' },
        'no-hydrate': { type: 'boolean' },
        refresh: { type: 'boolean' },
        remove: { type: 'boolean' },
        layout: { type: 'string' },
        json: { type: 'boolean' },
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

  // The template verb takes none of create's or remove's flags, and they
  // take none of its own.
  const templateFlags = new Set(['refresh', 'remove']);
  const shared = new Set(['from', 'offline', 'json', 'help']);
  for (const [flag, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const forTemplate = templateFlags.has(flag);
    if (verb === 'template' ? !forTemplate && !shared.has(flag) : forTemplate) {
      stderr.write(
        `--${flag} is valid only for ${forTemplate ? 'template' : 'create and remove'}\n\n${HELP}`,
      );
      return 2;
    }
  }
  if (verb === 'remove' && (values.hydrate || values['no-hydrate'])) {
    stderr.write(
      `--${values.hydrate ? 'hydrate' : 'no-hydrate'} is valid only for create\n\n${HELP}`,
    );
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
        stdout.write(
          values.json ? `${JSON.stringify(result, null, 2)}\n` : formatTemplateReport(result),
        );
        return result.ok ? 0 : 1;
      }
      const status = templateStatus(sourceRoot, options);
      stdout.write(
        values.json ? `${JSON.stringify(status, null, 2)}\n` : formatTemplateStatus(status),
      );
      return 0;
    } catch (err) {
      stderr.write(`worktree-rush: ${err instanceof Error ? err.message : String(err)}\n`);
      return err instanceof UsageError ? 2 : 1;
    }
  }

  const branch = values.branch ?? positionalBranch;
  if (!branch) {
    stderr.write(
      `a branch name is required (--branch <name>, or \`worktree-rush ${verb} <branch>\`)\n\n${HELP}`,
    );
    return 2;
  }

  try {
    const { root: sourceRoot } = findRepoRoot(from ?? context.invokedFolder);
    if (verb === 'remove') {
      const result = removeWorktree(sourceRoot, {
        branch,
        from,
        force: values.force,
        mergedInto: values['merged-into'],
        offline: values.offline,
        layout,
      });
      if (values.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout.write(formatRemoveReport(result));
      }
      return result.ok ? 0 : 1;
    }
    const result = createWorktree(sourceRoot, {
      branch,
      from,
      startPoint: values['start-point'],
      base: values.base,
      offline: values.offline,
      to: values.to,
      install: !values['no-install'],
      shareStore: !values['no-share-store'],
      warmClaude: !values['no-warm-claude'],
      ...(values.hydrate ? { hydrate: true } : values['no-hydrate'] ? { hydrate: false } : {}),
      layout,
      ...(context.invokingRush === undefined ? {} : { invokingRush: context.invokingRush }),
    });
    if (values.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(formatReport(result));
    }
    return result.ok ? 0 : 1;
  } catch (err) {
    stderr.write(`worktree-rush: ${err instanceof Error ? err.message : String(err)}\n`);
    // Family exit contract: 2 is reserved for usage/validation errors
    // (bad branch name, not in a repo); unexpected runtime throws are 1.
    return err instanceof UsageError ? 2 : 1;
  }
}
