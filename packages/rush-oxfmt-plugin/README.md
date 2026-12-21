# @butshouldwe/rush-oxfmt-plugin

A [Rush](https://rushjs.io) plugin that runs [oxfmt](https://oxc.rs/docs/guide/usage/formatter),
the Oxc formatter, across a Rush monorepo. It adds two commands:

- `rush oxfmt` formats files in place;
- `rush oxfmt-check` reports the files oxfmt would change and touches nothing.

Both take the same three scopes: the whole repository, the **staged** files (for a
pre-commit hook), or the files **changed** since a base branch (for CI). The scope is
what makes oxfmt adoptable in a large repository: you can enforce formatting on every
line people touch from day one, without a repo-wide reformat commit first.

## Why a plugin, and not a one-line global command

`oxfmt --check .` is one line. Running it on the right files, with the right exit
codes, is where the work is:

- **Staged means the index, not the working tree.** A file can be partially staged.
  Formatting the working-tree copy and running `git add` would stage the hunks you
  deliberately left out. This plugin formats the staged content of such a file in the
  index and leaves your unstaged edits exactly as they were.
- **A set of files that oxfmt ignores entirely is a pass, not an error.** When every
  file passed to oxfmt is excluded by its ignore rules or has no parser (for example, a
  commit that only touches generated `*.api.json` files and a `.txt`), oxfmt reports
  "no target files". The plugin treats that as nothing to do.
- **"Not formatted" and "oxfmt failed" are different results.** oxfmt uses exit 1 both
  for unformatted files and for an unreadable config. The plugin keeps them apart, so a
  broken `.oxfmtrc.json` fails CI as a configuration error instead of passing silently
  or reading as a formatting problem.
- **Rush rewrites some files itself.** Change files, `common/config/**`, the installer
  scripts and pnpm lockfiles are owned by Rush and are skipped by default.
- **No base, no pass.** If `--changed` cannot find a base ref or a merge base (in a
  shallow clone, for example), the command fails with a clear message. It does not quietly
  check nothing.
- **Large change sets and odd file names work.** Paths come from git as NUL-separated
  records, so names with spaces, quotes or newlines survive intact, and they reach oxfmt
  in batches sized for the Windows command-line limit.

Commands run in-process, through Rush's `globalPlugin` command API.

## Requirements

**Rush 5.172.0 or later, and check it before you install.** Older Rush cannot read a
`globalPlugin` command. With this plugin installed, *every* Rush command in the
repository prints the error below and does nothing. Started through
`common/scripts/install-run-rush.js` it exits 1. Started through a globally installed
`rush`, which hands over to the version `rush.json` names, it **exits 0**, so a hook or
CI step would appear to pass. Measured with Rush 5.166.0 in `rush.json` and a 5.177.2
global `rush`, Node 24.22.2, macOS, 2026-12-10:

```text
Error: JSON validation failed:
…/common/autoinstallers/rush-plugins/rush-plugins/@butshouldwe/rush-oxfmt-plugin/rush-oxfmt-plugin/command-line.json
Error: #/commands/0/commandKind
       must be equal to one of the allowed values
```

| | Version |
|---|---|
| Rush | 5.172.0 or later. This is the first release with `globalPlugin` commands. |
| Node.js | 22 or later |
| oxfmt | `>=0.67.0 <1`, a peer dependency: you choose the version |
| git | any version that supports `git diff -z`, `git diff-files -z`, `git diff-index -z` and `git ls-files -z` |

The tests run against oxfmt 0.67.0 and 0.82.0. The end-to-end suite runs at Rush 5.172.0
and at the testbed's own Rush version.

Why 0.67.0: every earlier oxfmt pins `tinypool@2.1.0`, which two critical advisories cover
(GHSA-5gmw-xhrv-c9v3 and GHSA-85c8-ppgw-ccpr, fixed in tinypool 2.1.2). The flags the plugin
relies on are older than that, so older oxfmt would still work, but the plugin does not
support an install that pulls in those advisories.

## Install

Add the plugin **and oxfmt** to an autoinstaller, then register the plugin:

```jsonc
// common/autoinstallers/rush-plugins/package.json
{
  "name": "rush-plugins",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "@butshouldwe/rush-oxfmt-plugin": "^0.1.0",
    "oxfmt": "0.82.0"
  }
}
```

```jsonc
// common/config/rush/rush-plugins.json
{
  "plugins": [
    {
      "packageName": "@butshouldwe/rush-oxfmt-plugin",
      "pluginName": "rush-oxfmt-plugin",
      "autoinstallerName": "rush-plugins"
    }
  ]
}
```

No options file is needed: without one the plugin uses every default. See
[Configure](#configure) to change one.

Then run `rush update-autoinstaller --name rush-plugins` and `rush update`. Rush picks up
plugin manifests on update. Configure oxfmt itself as usual, with `.oxfmtrc.json`,
`.prettierignore` and `ignorePatterns`; the plugin passes no formatting options of its own.

### When the repo already has an `oxfmt` command

Many repos already have a command named `oxfmt` in `common/config/rush/command-line.json`,
often one that a pre-commit hook calls. Rush registers the repo's own commands first and
refuses a plugin command whose name is taken. The first `rush update` after the install
still succeeds, because it is the one that copies the plugin's manifest. From then on every
Rush command fails, `rush update` and `rush install` included:

```text
ERROR: Error from plugin rush-oxfmt-plugin by @butshouldwe/rush-oxfmt-plugin:
Error: command-line.json defines a command "oxfmt" using a name that already exists
```

A command named `oxfmt-check` collides the same way; `oxfmt:check` does not. Rush takes a
plugin's command names from the package, never from the repo, so the package ships a second
entry for this case. Pick one of two paths.

**Run beside the old command.** Register the entry `rush-oxfmt-plugin-alternate-names`
instead of `rush-oxfmt-plugin`. It is the same plugin, under the names `rush oxfmt-plugin`
and `rush oxfmt-plugin-check`, so nothing collides and callers can move one at a time:

```jsonc
// common/config/rush/rush-plugins.json
{
  "plugins": [
    {
      "packageName": "@butshouldwe/rush-oxfmt-plugin",
      "pluginName": "rush-oxfmt-plugin-alternate-names",
      "autoinstallerName": "rush-plugins"
    }
  ]
}
```

Rush names the options file after the entry, so this one reads
`common/config/rush-plugins/rush-oxfmt-plugin-alternate-names.json`. A repository that is
already failing recovers the same way: change `pluginName` and run `rush update`.

**Swap in one change.** To take the names `rush oxfmt` and `rush oxfmt-check`:

1. Install and register `rush-oxfmt-plugin` as above.
2. Delete the old `oxfmt` command from `command-line.json`. Remove `oxfmt` from the
   `associatedCommands` of each parameter that lists it, and delete the parameters that no
   other command uses. A parameter still associated with the deleted command fails every
   Rush command too: `defines a parameter "…" that is associated with a command "oxfmt"
   that is not defined in this file`.
3. Change each caller of the old command (the pre-commit hook, setup scripts, docs) from
   `rush oxfmt` to `rush oxfmt --staged`, if the old command formatted staged files. A bare
   `rush oxfmt` formats the whole repository, untracked files included, so a caller you
   miss does not fail. It rewrites files that were never staged. Set
   [`defaultScope`](#configure) to `"staged"` and a caller you miss keeps doing what the old
   command did. That includes a git hook installed from an older commit, which every
   worktree of a clone shares.

To finish a move that started beside the old command, do steps 2 and 3, change `pluginName`
back to `rush-oxfmt-plugin`, rename the options file to match, and move callers from
`rush oxfmt-plugin` to `rush oxfmt`.

## Use

| Command | Scope | What it does |
|---|---|---|
| `rush oxfmt` | `defaultScope` | Formats the scope `defaultScope` names: unless it is set, every tracked file, plus untracked files git does not ignore |
| `rush oxfmt --all` | whole repo | Formats every tracked file, plus untracked files git does not ignore, whatever `defaultScope` says |
| `rush oxfmt --staged` | staged files | Formats the staged content and re-stages it |
| `rush oxfmt --changed` | changed files | Formats files that differ from the merge base with the base branch |
| `rush oxfmt-check …` | any of the above | The same selection, reported and not changed |

`--base <ref>` names the base branch and implies `--changed`. Without it the plugin
uses `baseRef` from the options file, then the branch `origin/HEAD` points at.

By default the plugin never touches the network: it diffs against the base ref as the
clone last fetched it. A base that is behind can only widen the check, never narrow it:
files from commits that `HEAD` has and the local ref lacks are checked too, and none of
the branch's own files are dropped. `--fetch` (it also implies `--changed`) fetches the
base's branch first, with
`git fetch --no-tags --quiet <remote> +refs/heads/<branch>:refs/remotes/<remote>/<branch>`,
so the merge base is current.

- The base must be a remote-tracking ref, such as `origin/main` or the branch `origin/HEAD`
  points at. A local branch, a tag or a commit is a usage error (exit `2`).
- If the fetch fails (offline, no access, another fetch holding the ref's lock), the run
  says so and checks against the local ref, on the wider set.
- In CI, fetch the base before the check, or pass `--fetch`.

### Exit codes

| Code | `rush oxfmt` | `rush oxfmt-check` |
|---|---|---|
| `0` | done | every file in scope is formatted |
| `1` | — | at least one file is not formatted (the files are listed) |
| `2` | usage or configuration error: conflicting flags, no scope flag while `defaultScope` is `"none"`, an invalid options file, no base ref, a `--fetch` base that is not a remote-tracking ref, no merge base, oxfmt not installed, not a git repository | same |
| `3` | oxfmt could not process a file (syntax error) or load its configuration | same |

`3` takes precedence over `1`: if oxfmt could not read a file, the check cannot vouch
for the files it did read.

### Pre-commit hook

```sh
# common/git-hooks/pre-commit
#!/bin/sh
node common/scripts/install-run-rush.js oxfmt --staged || exit $?
```

To reject unformatted commits without rewriting them, use `oxfmt-check --staged`.

The hook works with `git commit -a` and `git commit <paths>`: in those cases git hands
the hook a temporary index through `GIT_INDEX_FILE`, and the plugin reads and writes that
index.

### CI

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0 # --changed needs the merge base
- run: node common/scripts/install-run-rush.js install
- run: node common/scripts/install-run-rush.js oxfmt-check --changed --base origin/main
```

Once the repository is fully formatted, switch CI to `rush oxfmt-check` and the whole
repository stays formatted.

## Configure

`common/config/rush-plugins/rush-oxfmt-plugin.json`, optional, or
`rush-oxfmt-plugin-alternate-names.json` beside it for the
[alternate entry](#when-the-repo-already-has-an-oxfmt-command). Every option is optional too:

| Option | Default | Meaning |
|---|---|---|
| `baseRef` | the branch `origin/HEAD` points at | Base for `--changed` when `--base` is absent, for example `"origin/main"` |
| `excludeRushManaged` | `true` | Skip `common/changes/**`, `common/config/**`, `common/scripts/**`, `common/temp/**`, `**/pnpm-lock.yaml` and each autoinstaller's plugin store, `common/autoinstallers/*/rush-plugins/**`, which `rush update` rewrites from the plugin packages |
| `exclude` | `[]` | Extra repo-relative globs to skip: `*` within a segment, `**` across segments, `?` one character |
| `config` | oxfmt's own discovery | Path to an oxfmt config file, relative to `rush.json`, passed as `--config` |
| `defaultScope` | `"all"` | The scope of a run that names none: `"all"`, `"staged"`, `"changed"`, or `"none"` to refuse it (exit `2`). `--all` always covers the whole repo |

The `exclude` globs add to oxfmt's own ignore rules. Put formatting policy in oxfmt's
config, where editors and other tools see it too. Use `exclude` for paths that only this
gate should skip.

The plugin checks the file when a command runs. An unknown option or a value of the wrong
type is a configuration error: the command lists every problem and exits 2 without running
oxfmt. A file that is not valid JSON fails earlier, in Rush, which reports it and exits 1.

The manifest declares no `optionsSchema`. With one, Rush would refuse both commands until
the file existed, even though `{}` is every default, and would reject a wrong value itself
with exit 1 rather than the configuration exit code 2.

## How it selects files

- **Whole repo:** `git ls-files` (tracked regular files, plus untracked regular files that
  are not ignored), minus tracked paths `git diff-files --diff-filter=DT` reports as deleted
  or replaced in the working tree. Symlinks and submodules are skipped.
- **Staged:** `git diff --cached`, additions and modifications, with renames counted as
  additions. A file whose working tree matches the index is formatted on disk by a single
  `oxfmt --write`, and re-staged if that changed it. A partially staged file is formatted
  from its index blob and written back to the index only. To tell the two apart, git
  compares only the staged files with the working tree, so a commit's cost follows what it
  stages, not the size of the tree.
- **Changed:** `git diff-index <merge-base>` against the working tree, additions and
  modifications to tracked files. Untracked files are not included; stage them first. A
  file whose stat data changed but whose content did not, as after a checkout or a build
  that rewrites files unchanged, is left out, as `git diff` leaves it out. The plugin
  decides that by hashing the working-tree copy, so it reads no blob at the merge base: a
  partial clone fetches nothing, and git before 2.53.0 does not crash fetching it. The
  check does not write the index.
- Paths are relative to the folder holding `rush.json`, which may sit below the git root.
  Files outside it are not touched.
- oxfmt decides which file types it supports and which files its ignore rules exclude.
  The plugin keeps no extension list of its own.

## Programmatic API

The package also exports what the plugin uses, for tools that want the same behaviour
without Rush:

```ts
import { runOxfmt } from '@butshouldwe/rush-oxfmt-plugin';

const exitCode = runOxfmt({
  repoRoot: process.cwd(),
  mode: 'check', // or 'write'
  scope: 'staged', // or 'all' | 'changed'
  io: { out: console.log, err: console.error },
});
```

`runOxfmt` never calls `process.exit` and returns the exit codes listed above.

## Known limits

- A partially staged file goes through `oxfmt --stdin-filepath`. Before formatting one, the
  plugin makes sure oxfmt can load its configuration (a `--write` that succeeded in the same
  run shows that), so an exit 1 from that mode can only mean "no parser for this file type",
  and such a file is left as it is.
- If oxfmt fails on a batch in `rush oxfmt --staged` (a file it cannot parse, say), the
  files it formatted in that batch stay formatted on disk but unstaged, and the plugin
  lists them. The commit stops either way; fix the file and commit again.
- CI runs on Linux. The code is written for macOS, Linux and Windows (no POSIX path
  assumptions, `node` launches oxfmt's bin, batches sized for the Windows command line), and the suite passes
  on macOS locally. There is no Windows CI lane yet; see the 1.0 path.

## Road to 1.0

0.x releases may change commands, options and exit codes. 1.0 freezes them. Before 1.0:

1. **Adoption.** At least two external Rush repositories run it in a pre-commit hook and
   in CI, and their feedback has landed.
2. **Windows and macOS CI lanes** for the unit suite and the end-to-end suite.
3. **oxfmt 1.0.** Widen the peer range once oxfmt ships 1.0, and keep a CI lane on
   oxfmt's latest release, so a breaking change in oxfmt shows up here before it reaches
   users.
4. **Rush version range.** Declare `rushVersionRange` in the manifest once the supported
   floor is Rush 5.179 or later. Older Rush rejects that manifest field.
5. **Upstream.** Propose a `setExitCode()` on Rush's `IGlobalCommand`. Today the plugin
   gets typed exit codes through Rush's `AlreadyReportedError` handling, which works but
   is indirect; a test pins it.
6. **Machine-readable output.** A `--json` report for CI annotations, if adopters ask for one.

## License

MIT. See [LICENSE](LICENSE).
