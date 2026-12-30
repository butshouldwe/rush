# @butshouldwe/rush-worktree-plugin

Formerly `@butshouldwe/worktree-rush`. The `worktree-rush` binary and the `rush worktree-create` and `rush worktree-remove` commands keep their names.

A [Rush](https://rushjs.io) plugin for **fast, fully-inherited git
worktrees**. Adds the `rush worktree-create` and `rush worktree-remove`
custom commands: one step from "I need a branch" to "an agent (or human) can
start working with zero interactive prompts" — and one step back. A third,
`rush worktree-template`, keeps an installed template whose install state new
worktrees can copy instead of installing from nothing
([Template hydration](#template-hydration)). A fourth, `rush worktree-list`,
shows every worktree with its base and whether `worktree-remove` would take
it ([Listing worktrees](#listing-worktrees)).

## Why

`git worktree add` gives you the branch's files and nothing else. Everything
that actually gates a productive session — installed dependencies, a warm
build cache, trust/permission/MCP state keyed by absolute path — starts from
zero, because a worktree is a new absolute path. This plugin makes the
worktree inherit it at creation time (agent approvals only where the repo
opts in), and reports
per-stage timings so "fast" stays measured rather than asserted.

The full inheritance contract (what travels, how, and what deliberately
doesn't) is [WORKTREE-INHERITANCE.md](./WORKTREE-INHERITANCE.md).

## Install

Add the package to an autoinstaller and register the plugin. Any
autoinstaller name works; this example uses `rush-plugins`:

```jsonc
// common/autoinstallers/rush-plugins/package.json
{
  "name": "rush-plugins",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "@butshouldwe/rush-worktree-plugin": "^0.11.0"
  }
}
```

```jsonc
// common/config/rush/rush-plugins.json
{
  "plugins": [
    {
      "packageName": "@butshouldwe/rush-worktree-plugin",
      "pluginName": "rush-worktree-plugin",
      "autoinstallerName": "rush-plugins"
    }
  ]
}
```

Then `rush update-autoinstaller --name rush-plugins` and one `rush update`
(plugin manifests load on the next update).

Do the same `rush update` whenever you move to a newer release, in the same
change. Rush defines the commands' parameters from the copy of
`command-line.json` it cached in
`common/autoinstallers/rush-plugins/rush-plugins/`, and only `rush update`
refreshes that copy. Until then a parameter added since your last update is
not available: Rush refuses it on the command line, and the command runs
without it and prints a line naming it.

The commands run inside the Rush process, through Rush's `globalPlugin`
command API. Rush loads the plugin's entry point, `dist/plugin.cjs`, only
when one of its commands runs, and hands the
parsed parameters to worktree-rush as an argument array: no shell and no
second Node process start in between. Other `rush` commands never load the
plugin.

## Configure

Optional. One plain-JSON file (no comments) at
`common/config/rush-plugins/rush-worktree-plugin.json`:

```json
{
  "layout": "in-repo",
  "base": { "ref": "origin/main", "fetchMaxAgeSeconds": 600 },
  "claude": {
    "seedKeys": ["hasTrustDialogAccepted", "enabledMcpjsonServers"],
    "copySettingsLocal": false
  },
  "hydrate": { "enabled": true, "refresh": "background" },
  "preCreate": { "command": ["node", "scripts/check-registry.mjs"] },
  "postCreate": { "command": ["node", "scripts/worktree-setup.mjs", "--quiet"] }
}
```

| Key | Values | Default |
| --- | --- | --- |
| `layout` | `sibling`: `<parent-of-repo>/.worktrees/<repo>/<branch>` · `in-repo`: `<repo>/.worktrees/<branch>` | `sibling` |
| `base.ref` | the base for new branches and the default removal target: a remote (`origin`, meaning its default branch), a remote-tracking ref (`origin/main`), `HEAD`, or any local ref | unset: the upstream remote's default branch |
| `base.fetch` | `true` / `false`: fetch a remote-tracking base before using it | `true` |
| `base.fetchMaxAgeSeconds` | skip the fetch when that exact branch tip was fetched this recently; `0` always fetches | `600` |
| `base.fetchTimeoutSeconds` | `1`–`600`: give up on a fetch and use the last-known ref, with a warning | `10` |
| `claude.seedKeys` | any of the five keys in [What gets copied](#what-gets-copied) | `[]`: nothing |
| `claude.copySettingsLocal` | `true` / `false` | `false` |
| `hydrate.enabled` | `true` / `false`: copy the template's install state into every new worktree ([Template hydration](#template-hydration)); `--hydrate` and `--no-hydrate` override it for one create | `false` |
| `hydrate.refresh` | `background`: a create that finds the template missing, built with another Rush, pnpm or Node, or on another lockfile refreshes it after its own install, detached · `manual`: only `rush worktree-template --refresh` does | `background` |
| `install.timeoutSeconds` | `1`–`86400`: stop `rush install`, with every process it started, after this long ([When the install fails](#when-the-install-fails)) | `1200` |
| `install.hints` | a sentence per failure class (`timeout`, `store-path`, `lockfile`, `registry-auth`, `trust`, `release-age`, `store`, `network`, `unknown`), at most 500 characters, added to that class's remedy: say how *this* repository renews a token or reaches its registry | `{}`: none |
| `preCreate.command` | the program, then each argument as its own string (1 to 64 strings), run in the source checkout before the create fetches or creates anything; a failure stops the create ([A check before create](#a-check-before-create)); `--no-pre-create` skips it for one create | unset: nothing runs |
| `preCreate.timeoutSeconds` | `1`–`86400`: stop the check, with every process it started, after this long | `60` |
| `postCreate.command` | the program, then each argument as its own string (1 to 64 strings), run in every worktree after the other stages ([A command after create](#a-command-after-create)); `--no-post-create` skips it for one create | unset: nothing runs |
| `postCreate.timeoutSeconds` | `1`–`86400`: stop the command, with every process it started, after this long | `600` |
| `share.pnpmStore` | the folder every worktree's `common/temp/pnpm-store` links to: an absolute path, one relative to the main checkout, one starting with `~/` (the home folder), or a per-OS map `{ "darwin"?: string, "linux"?: string, "win32"?: string }` ([Sharing folders outside the checkout](#sharing-folders-outside-the-checkout)) | unset: the main checkout's `common/temp/pnpm-store` |
| `share.buildCache` | the same, for `common/temp/build-cache` (including a `{ "darwin", "linux", "win32" }` map) | unset: the main checkout's `common/temp/build-cache` |

A missing file means the defaults. A file that exists but doesn't parse, or
holds an unknown key or value, stops the command with exit 2 before
anything changes, so a misspelled opt-in never quietly means "on" or "off".
`--layout <sibling|in-repo>` overrides the file for one run. `worktree-remove`
must use the layout the worktree was created with, which the file
guarantees and a one-off flag does not.

Rush reads the same file, in the checkout it runs in, when it loads the
plugin: it is Rush's place for plugin options. The plugin's own settings
come from the main checkout's copy (see [Where the command
runs](#use)), so in a linked worktree Rush checks one copy and create and
remove apply the other; the report names the one that applied. Rush accepts
comments in it, which worktree-rush then rejects with exit 2 as above. A file Rush cannot parse at
all stops `rush worktree-create` and `rush worktree-remove` with Rush's own
`Error reading` message and exit 1, before the plugin starts; the standalone
bin reports that file with exit 2.

**Choosing a layout.** `sibling` stays the default because it works in any
repository without setup and keeps the source checkout's `git status`
untouched. It is also where every worktree made by 0.2.x already lives, so
changing the default would strand them. Pick `in-repo` when something
depends on the worktree sitting one level below the checkout, for example
`node_modules` symlinks with relative targets, or a team convention that
already puts worktrees there. `in-repo` requires `.worktrees/` in the repo's
`.gitignore`. Without it every worktree shows in the source's `git status`,
and `git add -A` records it as an embedded repository, so `worktree-create`
refuses before it changes anything.

## Use

```bash
rush worktree-create --branch feat/my-feature              # based on the freshly fetched origin/main
rush worktree-create --branch feat/local --base HEAD       # based on the source checkout's HEAD (0.3 behaviour)
rush worktree-create --branch feat/plane --offline         # last-known origin/main, no network
rush worktree-create --branch feat/pinned --start-point <commit>
rush worktree-create --branch feat/big --to @my/app        # filtered install (repeatable; npm package names only, else exit 2)
rush worktree-create --branch fix/x --no-install           # git + state bootstrap only
rush worktree-create --branch feat/y --from /path/to/other-checkout
rush worktree-create --branch feat/ci --json-file out/create.json   # the result as a JSON file (new path only)
rush worktree-create --detach <commit> --name review/x     # an exact commit, no branch (review, bisect, benchmark)
worktree-rush create feat/my-feature                       # standalone form (positional)

rush worktree-remove --branch feat/my-feature              # proves against the fetched base, squash merges included
worktree-rush remove feat/my-feature --merged-into release/1.x
worktree-rush remove feat/my-feature --force               # proof/dirty bypass; identity stays bound
rush worktree-remove --name review/x                       # a detached worktree: clean, its HEAD on a branch

rush worktree-list                                         # every worktree: its base, and whether remove would take it
rush worktree-list --json                                  # the same report as JSON

rush worktree-template --refresh                           # build the template, or move it to the current base
rush worktree-create --branch feat/fast --hydrate          # copy the template's install state, then install the difference
rush worktree-template                                     # status: commit, versions, whether it can be copied
rush worktree-template --remove                            # delete it
```

**Where the command runs.** Without `--from`, the command starts from the
git repository around the folder it was typed in, so `rush worktree-create`
behaves the same from any folder of the repo. Under `rush`, a relative
`--from` resolves against the repo root (the folder holding `rush.json`)
wherever it was typed; the standalone bin resolves it against its working
directory.

From a linked worktree, create, remove and list act from the repository's
main checkout: new worktrees are laid out from it, and its options file
applies, not the linked worktree's. One options file then governs every
worktree, and the three commands always agree on the layout. The report's
second line names
the file that applied (`options: <file>`, or `options: defaults (no <file>)`
when there is none), and `--json` carries it as `options.file` and
`options.exists`. When the linked worktree holds an options file that the
main checkout's does not match, or that the main checkout lacks, as on a
branch that adopts the plugin, the report adds a `warning:` line naming both
files (`options.warning` in `--json`). Pass the setting as a flag for that
run (`--layout in-repo` on create, remove and list), or bring the main
checkout's file up to date.

**The base.** A new branch starts from the upstream remote's default branch,
fetched first: the current branch's upstream remote, else `origin`, else the
only remote, and that remote's `HEAD` (set it with `git remote set-head
origin --auto` if it is missing). A source checkout that lags its remote by
days therefore no longer seeds every worktree with stale code. The fetch
names one branch (`git fetch origin refs/heads/main`), never prompts for
credentials, is skipped when `FETCH_HEAD` shows that exact tip was fetched in
the last `base.fetchMaxAgeSeconds`, and gives up after
`base.fetchTimeoutSeconds`. At that deadline git is stopped together with
every process it started, such as its remote helper or `ssh`: SIGTERM first,
so git can release its lock files, then SIGKILL for whatever is left 2 s
later (on Windows, only git itself is stopped). A fetch that fails or times
out falls back to the last-known `origin/main` with a warning in the report,
never silently to the local `HEAD`. A repository with no remote uses its
`HEAD`, and the report says so. `--base <ref>` or `base.ref` picks another
base; `--base HEAD` restores the 0.3 behaviour; `--offline` never fetches.

The new branch is created from the resolved commit ID, so it does **not**
track the base, and pushing it never aims at the default branch. The base is
recorded in git config instead: see [The recorded base](#the-recorded-base).

`--start-point <ref>` resolves a commit from the existing local Git object
database and uses it only when creating a new local branch. It never fetches
and excludes `--base`. Both are creation-only: an existing branch or
same-branch worktree converges in place and is never reset, rebased, moved or
fetched for; the report says the flag was not reapplied. Invalid, ambiguous,
and non-commit refs fail with exit 2 before a branch or worktree directory is
created.

The worktree lands at the configured layout's path:
`<parent-of-repo>/.worktrees/<repo>/<branch>` by default, outside the repo,
or `<repo>/.worktrees/<branch>` with `layout: "in-repo"`. Stages, each
timed and reported:

0. **pre-create** — with `preCreate.command` only: runs that check in the
   source checkout before anything is fetched or created. A failure stops
   the create with nothing left behind
   ([A check before create](#a-check-before-create)).
1. **resolve-base** — new branches only: resolves the base to one commit,
   fetching first as described above. The detail names the ref, the commit
   and whether it was fetched, fresh, offline, or a warning fallback.
2. **git-worktree-add** — runs `git worktree add <path> -b <branch> <oid>`
   and records the base in git config (an existing
   branch is checked out instead of `-b`-created; `--detach` runs
   `git worktree add --detach <path> <oid>` and records nothing, see
   [A worktree at an exact commit](#a-worktree-at-an-exact-commit); transient git lock
   contention from parallel creates is retried). A worktree deleted by hand
   leaves a registration behind that blocks the add. Only the registrations
   that block *this* add are deleted: the one at the target path, and one
   elsewhere that still holds the branch. Each must be stale by git's own
   prune rule (its `.git` is gone) and unlocked. No repo-wide
   `git worktree prune` runs, so a worktree that is only unreachable for now,
   such as one on an unmounted volume, keeps its registration.
3. **claude-bootstrap** — copies only what the options file opts in to (see
   [What gets copied](#what-gets-copied)). With no opt-in it copies nothing
   and says so. `--no-warm-claude` skips the stage even when the file opts
   in. Runs *before* dependency work: a failed install never strands a
   worktree without agent state. A machine with no Claude state skips
   gracefully.
4. **share-store-and-cache** — symlinks the source checkout's pnpm store and
   Rush build cache into the worktree (`--no-share-store` opts out). Rush's
   build cache is content-keyed, so a fresh worktree on a new branch restores
   the source checkout's builds directly — measured on a 188-project
   monorepo: cold 9.5s → 0.7s all-from-cache. Sharing is an optimization,
   never a gate: if linking fails (see Windows notes) the install just runs
   cold, with a legible warning. `share.pnpmStore` and `share.buildCache`
   link the two folders somewhere else instead
   ([Sharing folders outside the checkout](#sharing-folders-outside-the-checkout)).
5. **hydrate** — with `--hydrate` or `hydrate.enabled` only: copies the
   template's install state into the worktree, re-rooted to its path
   ([Template hydration](#template-hydration)). It never fails the create:
   when it cannot copy, the detail says why and the install runs as before.
6. **rush-install** — dependency materialization with the repo's Rush, run
   with the same Node binary as worktree-rush (`--no-install` skips;
   `--to <project>` narrows the install to a project's dependency graph
   while the checkout stays full). `common/temp` is gitignored, so a new
   worktree has no Rush engine of its own, and `install-run-rush.js` would
   npm-install one into it on every create. An engine already installed for
   the worktree's `rushVersion` and this Node runs instead, read in place and
   never copied or linked. In order: the worktree's own (a converge, or a
   shared `RUSH_TEMP_FOLDER`); the Rush launcher running `rush worktree-create`;
   the install-run engine of the checkout the command ran from (a linked
   worktree has its own), then of its main checkout; the first `rush` on
   PATH, when it is the `@microsoft/rush` version selector and that version
   is its own or already installed in Rush's global folder (`~/.rush`, or
   `RUSH_GLOBAL_FOLDER`), so it starts without installing anything; and only
   then `install-run-rush.js`, which installs one. The detail and the JSON
   `engine` field say which ran. A worktree whose engine was reused has an
   empty `common/temp/install-run`, so the first
   `node common/scripts/install-run-rush.js` typed inside it still installs
   one. The global `rush` never needs it. An install that fails on a copied
   state deletes the copy and installs once more from nothing, so hydration
   never turns a create that would succeed into one that fails. The whole
   output goes to a log, and a failure is named: see
   [When the install fails](#when-the-install-fails).
7. **hydrate-check** — after a hydrated install only: links pnpm's hidden
   hoisting folder from the template when pnpm left it out on the same
   lockfile, then reads every file the install should have rewritten (bin
   shims, pnpm's workspace state, `.modules.yaml`, `.pnpm-sync.json`) for
   the template's path. A hit, or a hidden folder still missing, deletes the
   install state and installs from nothing, so a hydrated worktree is never
   one a fresh install would not produce.
8. **post-create** — with `postCreate.command` only, and only when every
   stage before it succeeded: runs that command in the worktree
   ([A command after create](#a-command-after-create)).

### Sharing folders outside the checkout

share-store-and-cache links a worktree's `common/temp/pnpm-store` and
`common/temp/build-cache` to the main checkout's folders of the same name.
A repository that keeps either one outside every checkout, such as a
per-user build cache that a setup script links each checkout to, can name
that folder instead:

```json
{ "share": { "buildCache": "~/.cache/rush-build-cache", "pnpmStore": "../pnpm-store" } }
```

- Each target is an absolute path, a path relative to the main checkout, or
  a path starting with `~/`, which means the home folder of whoever runs the
  command, so one committed options file serves every developer. Any other
  leading `~` (`~user/…`) stops the command with exit 2. A key left out keeps
  the main checkout's folder.
- A target that does not exist is created, as the main checkout's folders
  are without the setting.
- Without the setting, a worktree's link reaches the main checkout's folder.
  That is the same cache only when the main checkout's own folder is linked
  to the shared one too; otherwise each build warms one cache and not the
  other.
- Only worktrees and the template are linked. The main checkout's own
  folders are the repository's to set up.
- A template made after the setting links to the same targets, so a
  worktree made from it still shares its pnpm store
  ([Template hydration](#template-hydration)). A template made before the
  setting changed keeps its old links, because its install was made against
  the store they reach: its refresh says `linked elsewhere, left as is`, and
  until it is rebuilt (`rush worktree-template --remove`, then
  `rush worktree-template --refresh`) creates skip hydration and install in
  full.
- A worktree whose folder already links somewhere else, such as one made
  before the setting changed, is left as is: the detail says
  `linked elsewhere, left as is` and where the link leads. When a `share`
  setting names the folder, delete the link and run create again to relink
  it. Without one, a link elsewhere is reported with no advice: it is most
  likely the repository's own. Real content in the folder is never
  replaced either (`pre-existing content, NOT shared`).
- `--no-share-store` still links nothing.

The stage detail names each target the options file set
(`linked common/temp/pnpm-store → /home/me/pnpm-store, common/temp/build-cache → /home/me/.cache/rush-build-cache`,
when the main checkout is `/home/me/repo`).
With `--json`, and in the template's report, `share` lists both folders:
`folder`, `target` (absolute), `configured` (whether the options file named
it), and `action`: `linked`, `already-linked`, `linked-elsewhere` (with
`linkedTo`), `not-shared`, or `unavailable` (with `error`).

### The recorded base

Create records what a new branch was based on in the repository's own git
config (`git config --local`, shared by every worktree of the repository),
so `worktree-remove`, and your own rebase, preflight or listing scripts,
read one answer:

| Key | Value | Written when |
| --- | --- | --- |
| `branch.<branch>.worktreeBase` | the base's ref, as the report prints it after `based on`: a remote-tracking branch such as `origin/main`, a local branch such as `feat/parent`, or `HEAD` | create makes the branch from `HEAD` or a branch |
| `branch.<branch>.worktreeBaseOid` | the full ID of the commit the branch was created at | create makes the branch |

- **Only a base that moves is recorded as a ref.** A commit ID or an
  expression such as `main~3` names a fixed point that later merges never
  reach, so `--start-point <commit>` records `worktreeBaseOid` alone.
- **Written once.** A create that converges on an existing branch leaves
  both keys as they are. If git config cannot be written, the report warns
  and the create still succeeds.
- **Removed with the branch.** `worktree-remove` uses `worktreeBase` as its
  default target, and once it has deleted the branch it unsets these two
  keys and no other key of that branch.

These keys are a stable interface. Their names, their value forms, and when
they are written and removed change only in a breaking release, named in the
changelog. The names are exported as `BASE_CONFIG_KEY` and
`BASE_OID_CONFIG_KEY`. Read them with `git config --get`, which prints
nothing and exits 1 when no base is recorded (a fixed start point, or a
branch the plugin did not create). For example, a rebase script that must
not move a stacked branch onto `main`:

```sh
base=$(git config --get "branch.$(git branch --show-current).worktreeBase") || base=
case "$base" in
  '' | origin/main) git rebase origin/main ;;          # cut from main, or not recorded
  *) echo "stacked on $base: rebase onto it instead" ;;
esac
```

### What gets copied

Nothing, unless the repo's options file opts in. Before 0.3.0 the
claude-bootstrap stage copied all of the rows below without asking.

| Opt-in | Copied from the source checkout | Into the worktree |
| --- | --- | --- |
| `claude.copySettingsLocal: true` | `.claude/settings.local.json`, the untracked personal permission file (it can hold `permissions.allow` rules and MCP server settings) | the same path, as a copy. It is never overwritten if one exists, and never a symlink. |
| `"hasTrustDialogAccepted"` in `claude.seedKeys` | the source's `~/.claude.json` project entry: the folder-trust answer | the worktree's project entry in `~/.claude.json` |
| `"allowedTools"` | the tools approved for the source path | same |
| `"enabledMcpjsonServers"` | the `.mcp.json` servers approved for the source path | same |
| `"disabledMcpjsonServers"` | the `.mcp.json` servers rejected for the source path | same |
| `"hasClaudeMdExternalIncludesApproved"` | approval for CLAUDE.md imports from outside the repo | same |

No other key of the project entry is ever copied: history, caches and
counters start fresh. `worktree-remove` prunes the worktree's project entry.
Seeding trust or approvals into a worktree means a session there starts
without the prompt you answered in the source checkout. Opt in to the keys
whose prompt you'd answer the same way for every branch.

### Cursor

Cursor gets what git carries: tracked `AGENTS.md`, `.cursor/rules/`,
`.cursor/mcp.json` and anything else committed arrive with the checkout.
worktree-rush reads and writes no Cursor state, so whatever Cursor records
per folder (approvals and the like) starts fresh in each new worktree, and
the first Cursor session there may prompt. That's a known gap, not a choice.
The `claude.*` opt-ins have no Cursor equivalent yet. The SessionStart hook
below is Claude Code only.

### Converge, don't refuse

Re-running `worktree-create` against an existing same-branch worktree
**converges** it: skips the git add, re-links anything missing, re-runs the
install, re-seeds agent state. A create that died mid-flight (network blip,
killed process) is recovered by simply running the same command again. A
path holding a *different* branch, or a directory that isn't a worktree,
still fails hard and legibly.

`worktree-remove` is converge-flavored too: removing an already-absent
worktree or branch is success. Before changing anything, it refuses a locked
worktree, a dirty one, or one checked out on a different branch, binds the worktree's actual
`HEAD` to the removal, and proves the requested branch is contained in the
merge target. The target is `--merged-into <ref>`, else the base recorded at
create, else `base.ref`, else the upstream remote's default branch; a
remote-tracking target is fetched first, under the same policy as create
(`--offline` never fetches). A detached worktree `HEAD` must also be
contained in that target. The proof is a ladder, cheapest rung first:

1. **ancestry**: the branch tip is an ancestor of the target.
2. **tree-equivalent**: the branch tip's exact tree is the target's, or that
   of a commit in the target's last 1,000 first-parent commits. This is an
   up-to-date branch squash-merged, then buried under later work.
3. **merge-tree-noop**: `git merge-tree --write-tree <target> <branch>`
   merges cleanly into exactly the target's tree, so merging the branch would
   change nothing. This catches a squash merge of a branch that was behind
   when it merged. The merge writes its objects to a scratch object
   directory that is deleted afterwards, so proofs leave nothing in the
   repository.

Anything else is unproven, and removal refuses with the reason; nothing
changes. Every rung shows the target's content already holds the branch's,
not that it still does after later reverts, so an unproven branch is the
conservative answer. `--force` bypasses merge proof, detached-HEAD
containment, and dirty-tree protection with an explicit warning, but not
git's lock, the different-branch refusal or the stage-time `HEAD` identity
recheck; it is
mutually exclusive with `--merged-into`. Branch deletion is compare-and-delete
(`update-ref -d <ref> <expected-old-oid>`) and refuses a branch checked out in
any linked worktree; if a checkout appears between that guard and the deletion,
the ref is restored at the exact OID via compare-and-create
(never overwriting a branch recreated by another actor) and the removal
refuses. Successful
removal deletes the
worktree and branch, and prunes the seeded `~/.claude.json` entry and the
recorded base. It deletes only that worktree's registration, never runs a
repo-wide `git worktree prune`, and clears the registration a worktree
deleted by hand leaves behind, so its branch can still be deleted.

Removal returns without waiting for the files to go. Unless forced, the
tree is checked clean once more; then `git worktree move` renames it into
`<source>/.git/rush-worktree-recycler/`, its registration is deleted through
its authenticated `gitdir` backlink, and a detached Node process deletes the
files. A rename takes milliseconds whatever the tree holds; deleting an
installed tree takes seconds. Inside `.git` the entry is invisible to
`git status`. Anything git will not move (a worktree with submodules, a
recycler on another volume) and a tree found dirty at that
moment go to `git worktree remove` in place instead, which applies git's own
refusals. A delete that was stopped is finished by the next create or
remove, once the entry is ten minutes old; only entry names this plugin
writes are ever deleted. JSON reports `recycled` (the entry) when the tree
went to the recycler, and `removalProof`
(`ancestry`, `tree-equivalent`, `merge-tree-noop`, `reachable` for a
detached worktree, `forced`, or `not-needed`), `mergeTarget` (ref, commit, fetch outcome and where the target
came from) and the resolved target OID when applicable.

### A worktree at an exact commit

Reviewing a pull request, bisecting, or benchmarking two commits wants a
worktree checked out at one exact commit, with no branch to name, push or
clean up afterwards. `--detach <commit> --name <name>` makes one:

```bash
# Review: a branch at the commit it is at now, with no local branch made for it.
git fetch origin feat/parser                 # updates origin/feat/parser
rush worktree-create --detach origin/feat/parser --name review/parser

# Bisect in a worktree of its own; the main checkout is left alone.
rush worktree-create --detach main --name bisect/slow-build
#   then, in that worktree:
git bisect start HEAD v1.4.0
git bisect run ./scripts/check.sh
git bisect reset                             # back at the commit it was created at

rush worktree-remove --name review/parser
rush worktree-remove --name bisect/slow-build
```

- **Create.** The commit is resolved locally (`git rev-parse --verify
  <commit>^{commit}`), never fetched, before anything is created: one that
  does not resolve to a single commit is a usage error, exit 2. It is
  resolved in the checkout the command runs in, so `--detach HEAD` from a
  linked worktree snapshots that worktree's `HEAD`. A name whose path would
  be inside another worktree is refused, as is a branch whose path would be
  inside a detached one. Then
  `git worktree add --detach <path> <oid>` checks it out; no branch is made,
  and every later stage (agent state, store sharing, hydrate, install,
  post-create) runs as for a branch. There is no resolve-base stage.
- **The name** takes a branch name's place in the layout path
  (`<parent-of-repo>/.worktrees/<repo>/review/parser`), under the same
  naming rules. `--detach` needs it; `--name` is valid on create only with
  `--detach`.
- **No base is recorded.** The base lives in git config under the branch,
  and there is none. The report says so, and `--json` carries
  `detached` (`name`, `commit` as given, `oid`, `baseRecorded: false`) where
  a branch create carries `branch` and `base`.
- **Converge.** Running the same create again, at the same commit however
  it is named, converges. A worktree at that path detached at another
  commit, or on a branch, fails and is left as it is: create never moves a
  `HEAD`.
- **Remove** by the same name. A detached worktree has no branch to prove
  merged, so the rule is that removing it loses nothing: the tree is clean,
  and every commit reachable from its `HEAD`, from its `HEAD` reflog and from
  its per-worktree refs (`refs/worktree`, `refs/rewritten`, `refs/bisect`) is
  on a local or remote-tracking branch (`git rev-list --count <head> <tips…>
  --not --branches --remotes` is 0). The reflog and those refs live in the
  worktree's own admin folder, so removing it would drop them: a commit made
  there and then left by a checkout counts. Tags and stashes do not count as
  branches. Commits made in the worktree keep it until a branch holds them,
  or `--force` removes it anyway (dirty or not, with a warning). git's lock is refused as for any worktree,
  a worktree on a branch is refused with the `--branch` that removes it, and
  a name with no worktree is already removed.
- **Exclusions.** `--detach` excludes `--branch`, `--start-point` and
  `--base`; `--name` excludes `--branch`, and on remove `--merged-into`.
  Each is a usage error before anything is read.

`worktree-list` lists a detached worktree as kept, with the `--name` that
removes it; it does not run the `--name` preflight.

### When the install fails

Rush ends a failed install with `ERROR: Process exited with code 1`, and the
cause is a dozen lines higher. So the install's complete output goes to
`common/temp/rush-worktree-plugin/install.log` in the worktree, as it is
written, and the stage detail names what went wrong, quotes the one line
that proves it, says what to do, and gives the log's path:

```text
✗ rush-install  registry-auth: [ERR_PNPM_FETCH_403] GET https://registry.example.com/picocolors: Forbidden - 403 · the registry refused the credentials pnpm sent (HTTP 401 or 403) … renew the token for that registry, then run the create again, which converges. · log: …/common/temp/rush-worktree-plugin/install.log
```

| Class | Recognised by | What the detail says to do |
| --- | --- | --- |
| `timeout` | the install was still running after `install.timeoutSeconds` | raise the limit if the install is only slow; the log ends where it stalled |
| `store-path` | Rush's `Current PNPM store path does not match the last one used` | run the create again with `RUSH_PNPM_STORE_PATH` set to the recorded store (Rush prints it as `Old Path:`), or move to the new store with `rush install --purge` |
| `lockfile` | Rush's `… is out of date. You need to run "rush update"`, or pnpm's `ERR_PNPM_OUTDATED_LOCKFILE` | run `rush update`, or base the worktree on a commit whose lockfile is current |
| `registry-auth` | pnpm's `ERR_PNPM_FETCH_401` / `ERR_PNPM_FETCH_403`, or npm's `E401` / `E403` | renew the registry token, then run the create again |
| `trust` | pnpm's `ERR_PNPM_TRUST_DOWNGRADE`, or its `High-risk trust downgrade for "<package>"` in a lockfile report that lists several reasons | pnpm compared the named version's trust evidence with the versions published before it and refused it: inspect the package and the lockfile change that brought it in; the create fails the same way until then |
| `release-age` | pnpm's `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` or `ERR_PNPM_NO_MATURE_MATCHING_VERSION` | wait until the named version is older than the policy's cutoff; an exclusion is the repository's decision |
| `store` | pnpm's `ERR_PNPM_ENOTEMPTY` or `ERR_PNPM_LINKING_FAILED`: it could not link a package out of its store | the install runs once more by itself (below); when that fails the same way, run `rush install` in the worktree |
| `network` | pnpm's `ERR_PNPM_META_FETCH_FAIL` or `ERR_PNPM_FETCH_TIMEOUT`, or a connection error such as `ECONNREFUSED` or `ENOTFOUND` | check the network, VPN or proxy, then run the create again |
| `unknown` | none of the above | the last error lines are quoted; the log has the rest |

Codes are matched as pnpm 10 and 11 print them, ` ERR_PNPM_FETCH_403 ` and
`[ERR_PNPM_FETCH_403]`. pnpm 11 checks the lockfile against the registry
even when every package is already in the store, so a fresh worktree on a
warm store can still fail `registry-auth` or `network`. When one log
carries several signatures, the class listed first wins.

A `store` failure is the one class the install retries. pnpm's importer
already handles a target folder that is not empty (pnpm 11.29.0 swaps the
folder in on `ENOTEMPTY`), so one that escapes as an error most likely means
another writer filled it in between: a fault of that run, not of the
repository. The same command runs once more,
with the same settings, so the worktree ends up installed the way the
repository configures it, whether or not it turns on pnpm's global virtual
store. Both runs share `install.timeoutSeconds`, counted from the start of
the first: the retry never makes an install wait longer, and a second run
cut off there is a `timeout`. The second run starts only when at least a
quarter of the limit is left; otherwise the failure stays `store` and the
detail says how much was left. The second run's failure is named from its
own output, and the detail says it was a second run. If the fault comes
back and the repository uses the global virtual store, one `rush install`
with it off is worth a try (`pnpm_config_virtual_store_type=project` for
pnpm 11, `npm_config_enable_global_virtual_store=false` for pnpm 10).

Each class has one fixed remedy, and `install.hints` adds your repository's
own sentence to it, for example the command that renews its registry token.
A stopped install is stopped together with every process it started
(on Windows, only the process itself), so nothing keeps talking to a
registry after the create has returned.

The log is created with mode `0600`: after a 401 or 403, pnpm lists the
auth settings it found, with the first characters of each token. Only the
matched line is quoted in the detail, never the lines after it. A create
that installs twice (a hydrated copy dropped and installed again, or a
`store` retry) keeps both installs' output, and names each failure from its
own install's output; the next create starts it over.

With `--json`, the report carries `install.log`, and after a failure
`install.failure` with `class`, `evidence` and `remedy`, so a caller can
branch on the class instead of parsing text. After a `store` retry,
`install.retry` carries the first run's failure as `after` and whether the
second run completed as `ok`; `install.failure` is then the second run's.
`rush worktree-template --refresh` reports its own install the same way.

### A check before create

`preCreate.command` names a check for create to run before it fetches or
creates anything, so a create that cannot succeed stops while nothing
exists yet: a registry token that has expired, a VPN that is down, a tool
missing from `PATH`. Without one, such a create fetches, makes the branch
and the worktree, and only then fails, at the install.

```json
{ "preCreate": { "command": ["node", "scripts/check-registry.mjs"], "timeoutSeconds": 30 } }
```

```js
// scripts/check-registry.mjs: exit non-zero when the registry turns the token away.
const registry = 'https://npm.example.com/';
const token = process.env.NPM_TOKEN;
if (!token) {
  console.error('NPM_TOKEN is not set: sign in to the registry, then create again');
  process.exit(1);
}
// The request `npm whoami` makes.
const response = await fetch(`${registry.replace(/\/?$/, '')}/-/whoami`, {
  headers: { authorization: `Bearer ${token}` },
  signal: AbortSignal.timeout(10_000),
});
if (!response.ok) {
  console.error(`${registry} answered ${response.status}: renew the token, then create again`);
  process.exit(1);
}
```

It is the first stage, and it runs in the source checkout, since the
worktree does not exist yet. It comes after the checks that only read (the
branch name, `--start-point`, an `in-repo` path the repository does not
ignore, a path that holds something other than this branch's worktree), so
a create refused for those never runs it. It comes before `resolve-base`,
whose fetch writes refs, and before every stage that writes. `--base` is
resolved after it, because resolving it can fetch: a `--base` that does not
exist is reported once the check has passed. A converge runs the check too:
it installs and runs `postCreate.command` again, which is what the check
guards. A detached create runs it as well, after `--detach` resolves and the
same path checks pass, and before `git worktree add --detach`.

The command starts as `postCreate.command` does: from its argument array,
with no shell. A relative program path resolves against the source
checkout; a bare name is looked up on `PATH`. On top of the environment
create runs in, it gets:

| Variable | Value |
| --- | --- |
| `WORKTREE_RUSH_BRANCH` | the branch the create is for; set only for a branch |
| `WORKTREE_RUSH_NAME` | a detached worktree's `--name`; set only for a detached create |
| `WORKTREE_RUSH_COMMIT` | the full object id a detached worktree checks out; set with `WORKTREE_RUSH_NAME` |
| `WORKTREE_RUSH_PATH` | the worktree's path, which a new create has not made yet |

Neither starts with `RUSH_`: Rush stops with an error when it finds a
`RUSH_` variable it does not know, so a check that runs `rush` would fail
on them.

The output goes to `common/temp/rush-worktree-plugin/pre-create/<branch>.log`
in the source checkout, with each `/` of the branch written as `~`
(`feat/x` logs to `feat~x.log`; no branch name holds a `~`). A name over
200 bytes keeps its start and ends in a hash of the whole branch, so it
stays under the file-name limit and apart from every other branch's. The
log is
mode `0600` and started over on every run. There is one per branch, so
creates of different branches running at once never write to the same
file; two creates of the *same* branch at once share it. A detached
create's log is `pre-create/detached/<name>.log`, apart from the branches',
whose names share the layout path with it. Rush repositories
ignore `common/temp`. In another repository, ignore it too, or the log
shows up in `git status`.

A check that exits non-zero, cannot start, or is still running after
`preCreate.timeoutSeconds` (default `60`; stopped together with every
process it started) fails the stage: the create exits 1 with nothing
fetched or created, and the detail quotes the last lines of output and the
log's path. `--no-pre-create` skips the check for one create. With
`--json`, the report carries `preCreate.command`, `preCreate.status` (the
exit status) and `preCreate.log`.

### A command after create

`postCreate.command` names a command for every worktree to run once it
exists, its agent state is in place and its dependencies are installed: a
setup script, a codegen step, a warm-up build. It runs last, in the
worktree, and only when every stage before it succeeded.

```json
{ "postCreate": { "command": ["node", "scripts/worktree-setup.mjs", "--quiet"] } }
```

The first string is the program and each later one is an argument, passed
to it exactly as given: no shell starts the command. Give each argument as
its own string, and run a script through its interpreter, as above. A program
given as a relative path (`./scripts/setup`) resolves against the worktree;
a bare name (`node`, `make`) is looked up on `PATH`. For more than one
step, point the command at a script that runs them.

The output goes to `common/temp/rush-worktree-plugin/post-create.log` in
the worktree (mode `0600`, started over on every run). A command that exits
non-zero, cannot start, or is still running after
`postCreate.timeoutSeconds` (stopped together with every process it
started) fails the stage: the create exits 1, the detail quotes the last
lines of output and the log's path, and the worktree is kept. Fix the
command and run the create again; it converges and runs the command again.
So does every converge re-run, so write it to be safe to repeat.
`--no-post-create` skips it for one create. With `--json`, the report
carries `postCreate.command`, `postCreate.status` (the exit status) and
`postCreate.log`.

### Listing worktrees

`rush worktree-list` (standalone: `worktree-rush list`) shows the worktrees
under the layout root, each with its branch, the base recorded at create,
and the verdict `worktree-remove --branch <branch>` would reach now:

```text
4 worktrees under /work/.worktrees/repo (layout sibling)
  options: /work/repo/common/config/rush-plugins/rush-worktree-plugin.json
✓ feat/merged  /work/.worktrees/repo/feat/merged
    base      origin/main @ 8f1d5dc2b9dfb9c83d0e3fdc8be007f1c1938052
    removable proof ancestry (ancestor of the target) · target origin/main @ 8f1d5dc2b9dfb9c83d0e3fdc8be007f1c1938052
· feat/parser  /work/.worktrees/repo/feat/parser
    base      origin/main @ 8f1d5dc2b9dfb9c83d0e3fdc8be007f1c1938052
    kept      branch is unproven against origin/main @ 8f1d5dc2b9dfb9c83d0e3fdc8be007f1c1938052: not an ancestor; …
✓ feat/parser-tests  /work/.worktrees/repo/feat/parser-tests
    base      feat/parser @ 153e1cfe5b7282817dc603bc581bc4fb8de8f0ff
    removable proof ancestry (ancestor of the target) · target feat/parser @ 153e1cfe5b7282817dc603bc581bc4fb8de8f0ff
· feat/wip  /work/.worktrees/repo/feat/wip
    base      origin/main @ 8f1d5dc2b9dfb9c83d0e3fdc8be007f1c1938052
    kept      worktree is dirty; commit or stash changes, or re-run with --force
```

The verdict comes from remove's own preflight, run as a dry run: git's lock,
the dirty check, and the merge proof against the same target remove would
pick (the recorded base, else `base.ref`, else the default branch). A
remote-tracking target is fetched first, under the same policy as remove, so
a list of worktrees on one base fetches once; `--offline` never fetches. The
list removes, deletes and sweeps nothing. A fetch it runs updates the
remote-tracking branch, as any fetch does.

- **Which worktrees.** Those under the layout root (`--layout`, else the
  options file). The source checkout, the template and the recycler under
  `.git`, and worktrees added anywhere else are left out.
- **Kept, and why.** A detached worktree, or one that is not at the layout
  path for its branch, is listed as kept: `worktree-remove` finds a
  worktree by its branch at that path. A locked worktree shows git's reason.
  A worktree whose directory was deleted by hand is flagged `directory gone`
  and is still removable: remove clears its registration.
- **`--json`** prints `{ source, layout, root, ok, worktrees }` (and
  `detail` when `ok` is false), where each worktree has `path`, `branch`,
  `head`, `base` (`ref`, `oid`), `locked`, `prunable` and `removal`
  (`removable`, `proof`, `target`, `detail`). A field with nothing to say is
  left out.
- **Exit codes.** 0 whatever the verdicts, 1 when git cannot list the
  worktrees, 2 for a usage error.

### Exit codes and machine consumption

Exit codes: 0 ok · 1 a stage failed · 2 usage error, from the standalone bin
and through `rush` alike. `--json` emits the stage report as JSON on stdout.
If the command fails before it has a report, stdout instead contains
`{ "error": "<message>" }`. This includes command-line errors handled by
worktree-rush. The diagnostic still goes to stderr. Exit codes stay the
same: 1 for a runtime failure, 2 for a usage error.
Rush prints no banner of its own when `--json` is on its command line, so
`rush worktree-create --json` stdout is the report alone. The installed bin
gives the same report:
`common/autoinstallers/<autoinstaller>/node_modules/.bin/worktree-rush create
<branch> --json`.

`--json-file <file>` writes the same result to a file instead, for a caller
that reads it from there rather than from stdout. Every command that takes
`--json` takes it, through `rush` and the bin alike:

```text
$ worktree-rush create dogfood/json-file --offline --no-install --json-file out/create.json
✓ worktree dogfood/json-file → /work/.worktrees/rushstack/dogfood/json-file
  options: defaults (no /work/rushstack/common/config/rush-plugins/rush-worktree-plugin.json)
  ✓ resolve-base                  94ms  origin/main @ d36c36bcdb… (offline: last-known ref, not fetched)
  ✓ git-worktree-add            1372ms  …
  ✓ claude-bootstrap               0ms  not opted in, nothing copied (…)
  total 1466ms
Result: /work/out/create.json

$ cat out/create.json      # trimmed
{
  "status": "success",
  "exitCode": 0,
  "data": {
    "worktreePath": "/work/.worktrees/rushstack/dogfood/json-file",
    "branch": "dogfood/json-file",
    "stages": [ { "name": "resolve-base", "ms": 93.85, "detail": "…", "ok": true }, … ],
    "ok": true,
    "converged": false,
    "options": { "file": "/work/rushstack/common/config/rush-plugins/rush-worktree-plugin.json", "exists": false },
    …
  }
}
```

- `data` is what `--json` prints for the same run. `status` is `success` for
  exit 0 and `failure` otherwise.
- The file must not exist: an existing path, or one whose folder is missing,
  is refused (exit 2) before the command does anything, and the file is never
  overwritten. It is written whole, to a temporary file beside it that is
  flushed and then linked into place, so a reader sees all of it or no file.
  Its mode is what the umask gives a new file (0644 under the usual 022).
- A relative path is from the folder the command was typed in. (Through
  `rush`, a relative `--from` is from the repo root instead, as Rush resolved
  it for shell commands.)
- After the report, the command prints `Result: <file>`. With `--json` as
  well, it prints nothing more, so stdout stays one JSON document.
- An error in the command line itself (an unknown option, a missing branch
  name, a refused path) writes no file. Every run past that writes one:
  exit 0, exit 1, and exit 2 for a usage error found while running, with
  `data: { "error": "…" }` when there is no report.
- If the file cannot be written, the command says so on stderr and exits 1
  (or keeps its own non-zero code).

### Non-Rush repositories

Plain git repositories are first-class: the standalone bin creates the
worktree and bootstraps agent state, skipping the Rush-specific stages with
a legible message. Only the git toplevel can be worktree'd — a nested Rush
workspace inside a bigger git repo resolves to the *outer* repo.

## Template hydration

A worktree is a new absolute path, so `rush install` in it starts from
nothing even when the store is warm: 111 s, the median of five, on the
188-project monorepo above, which has since grown to 353 projects. With pnpm's
[global virtual store](https://pnpm.io/settings#enableglobalvirtualstore),
package files live in the store and a checkout holds only links into it and
a few small manifests: 23 MB on that monorepo. That is small enough to copy.

`rush worktree-template --refresh` keeps one **template** per source
checkout: a linked worktree, installed at the base. A create with
`--hydrate` (or `hydrate.enabled`) then:

1. registers as a reader of the template, so no refresh changes it
   mid-copy, and reads its stamp. Rush, pnpm and Node must match exactly:
   those are what Rush's own `common/temp/last-install.flag` records, and a
   copy made under other versions is one Rush would throw away.
2. copies `common/temp/node_modules`, each project's `node_modules` and the
   flag. Files are cloned where the filesystem can (APFS, Btrfs, XFS) and
   copied elsewhere (Node's `COPYFILE_FICLONE`). A link into the template is
   re-pointed into the worktree, and `.modules.yaml`'s relative
   `virtualStoreDir` is recomputed for the worktree's depth. pnpm's hidden
   hoisting folder, `node_modules/.pnpm/node_modules`, stays behind, and so
   does its record in `.modules.yaml`: pnpm 10.30.3 relinks a copied folder
   and fails, racing itself (`ENOENT` on unlink, exit 254).
3. re-roots the flag to the worktree and dates it before the copy, so Rush
   does not take the copy on trust. It runs `pnpm install` with the frozen
   lockfile, which finds every package linked, rewrites only what names a
   path (bin shims, pnpm's workspace state), and registers the worktree with
   the store. A lockfile that differs from the template's installs just the
   difference, except under pnpm 11.11.0: it leaves the hidden hoisting
   folder out there too, the copy cannot stand in for a different lockfile,
   and the check installs from nothing, so that create costs what it would
   without a template, plus the copy. When the difference came from the base
   moving, the background refresh brings the template up to it.
4. after the install (the **hydrate-check** stage), links the hidden
   hoisting folder as the template has it if pnpm left it out and both
   installed the same lockfile: bin shims put that folder on `NODE_PATH`, so
   a worktree without it resolves less than a fresh install would. pnpm
   10.30.3 and 11.11.0 both left it out on every hydrated install measured.
   Then it checks that no file still names the template and that the folder
   exists. Measured on the large monorepo against a fresh install of the
   same commit, the hydrated worktree has the same files and the same hidden
   folder; 23 of the 5,000 hoisting choices name another peer variant of the
   same package, and the template differs from that fresh install by the
   same 23, so that is pnpm's own variation between runs.

**Why pnpm still runs.** Rush would accept a touched flag and skip pnpm
entirely: 9.5 s for the install on that monorepo. But 4,183 files in that
worktree still named the template, among them bin shims whose `NODE_PATH`
resolves into the other checkout, and the store had no record of the
worktree. A fast install with a wrong build is the one outcome this feature
must not have, so it pays for pnpm's pass.

**When it copies nothing.** Each case skips with its reason in the stage
detail, and the create installs as it would without `--hydrate`:

- pnpm without the global virtual store, or with a `nodeLinker` other than
  `isolated`. Without the global store the package files sit in the
  checkout, and copying them costs what installing them does. Turn it on in
  `common/config/rush/pnpm-config.json`. pnpm 10 reads settings from
  `npm_config_*` variables and pnpm 11 from `pnpm_config_*`, so set both:

  ```json
  {
    "environmentVariables": {
      "npm_config_enable_global_virtual_store": { "value": "true", "override": true },
      "pnpm_config_enable_global_virtual_store": { "value": "true", "override": true }
    }
  }
  ```

  pnpm 10 also reads `enable-global-virtual-store=true` from
  `common/config/rush/.npmrc`; pnpm 11 reads no settings from `.npmrc`.
- pnpm 10 under CI. pnpm 10 turns the global virtual store off whenever it
  detects CI, whatever is set, so hydration in CI needs pnpm 11 or later, or
  `npm_config_ci=false`.
- a store the worktree would not share: it must live outside the checkout,
  or be Rush's default `common/temp/pnpm-store` linked by
  share-store-and-cache (so not with `--no-share-store`).
- subspaces, and hotlinked packages (`rush link-package`,
  `rush bridge-package`), whose links point outside the lockfile.
- `--to`: a filtered install adds its selected projects to the state the
  flag must match, so the template's full install never matches and Rush
  would discard the copy.
- an install state already in the worktree (a converge), no template or no
  stamp, other Rush, pnpm or Node versions, and Windows, where pnpm writes
  an absolute `virtualStoreDir` and links are junctions (not tested).

**Where the template lives.** `<source>/.git/rush-worktree-template/` holds
`template/` (the worktree), `stamp.json`, `refresh.lock/`, `readers/` and
`refresh.log`. Inside `.git` it is invisible to `git status`,
`git clean -fdx`, file watchers and both layouts' `.worktrees/` folders, and
it moves with the repository. It is detached, so it holds no branch, and
locked (`git worktree lock`), so `git worktree prune` keeps it.
`rush worktree-remove` never touches it; `rush worktree-template --remove`
unlocks it and deletes it through the recycler.

**Refresh and concurrency.** A refresh resolves the base as a create does,
checks the template out at it in place, and runs `rush install` there,
incrementally after the first time. One refresh at a time holds
`refresh.lock`, which is taken over when its owner has died or after six
hours. Creates register in `readers/` while they copy, and again while the
check reads the template after the install. They do not stay registered
through the install, so a refresh never waits on one. A refresh waits up to
two minutes for registered creates, deletes the stamp before it changes a
file, and writes the stamp again only after a successful install. So no
create copies from or checks against a half-refreshed template; a create
whose check finds a refresh running installs from scratch. With `hydrate.refresh: "background"`, a create that
found the template missing, built with other versions, or on another
lockfile starts a refresh after its own install, detached, logging to
`refresh.log`. It starts none within ten minutes of the last one (the log's
age), so a refresh that keeps failing does not run on every create.

**Disk.** One template per source checkout: a checkout of the base plus its
install state, 566 MB and 23 MB on that monorepo. A refresh changes it in
place, so there is nothing to evict.

**Measured** with `packages/rush-testbed/harness/worktree-benchmark.mjs`.
Each round creates a worktree with `rush install` and removes it, and the
arms alternate. The hydrating arm refreshes its template once, before the
rounds. Medians, with p90 in brackets, in seconds. macOS, APFS, 18 CPUs,
Node 24.22.2, with other work on the machine.

| repo (projects, Rush, pnpm) | n | create | create, `--hydrate` | ratio, paired by round |
|---|---|---|---|---|
| that monorepo (353, 5.182.1, 10.30.3) | 5 | 117.76 [134.38] | **36.25** [42.82] | 0.31 |
| a synthetic repo (40, 5.181.0, 12.6.0) | 7 | 1.37 [1.52] | 1.36 [1.57] | 1.06 |
| the testbed fixture (7, 5.177.2, 11.11.0) | 9 | 1.19 [1.46] | 1.09 [1.27] | 0.90 |

On the monorepo the copy takes 4.18 s and the check 1.50 s, and the
`rush-install` stage drops from 110.56 s to 22.60 s. On a small repo the
global virtual store already brings a fresh install down to about a second,
so the copy saves nothing measurable.

## The safety-net hook

Worktrees created by hand with `git worktree add` skip the bootstrap. The
package ships a `SessionStart` hook (`dist/hook.mjs`) that detects an
unbootstrapped `.worktrees/**` session, under either layout, and self-heals
by copying from the source checkout. It copies only what the source repo's
options file opts in to, the same as `worktree-create`, and stays silent
when nothing is opted in. Before copying anything it verifies the session's
directory really is a linked worktree of that source repo (its `.git` gitdir
pointer must resolve into the source's `.git/worktrees/` and be registered
back) — a directory merely *shaped* like a worktree never receives trust.

Per-repo wiring (tracked `.claude/settings.json`), guarded so a missing file
is a no-op. A fresh hand-rolled worktree has no `dist/` output of its own,
so the command falls back to the source checkout's installed copy. The source
checkout is the one git reports for the session (`git rev-parse
--git-common-dir`), never a folder derived from the session's path, so a
directory beside or above the repository is never used. The path `p` assumes the
`rush-plugins` autoinstaller from [Install](#install); change it to match
yours:

```jsonc
// .claude/settings.json
{
  "hooks": {
    "SessionStart": [{
      "hooks": [{
        "type": "command",
        "command": "d=\"$CLAUDE_PROJECT_DIR\"; s=\"$(git -C \"$d\" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)\"; s=\"${s%/.git}\"; p=common/autoinstallers/rush-plugins/node_modules/@butshouldwe/rush-worktree-plugin/dist/hook.mjs; for r in \"$d\" \"$s\"; do f=\"$r/$p\"; if [ -n \"$r\" ] && [ -f \"$f\" ]; then node \"$f\"; break; fi; done; true"
      }]
    }]
  }
}
```

With the package installed globally (`npm i -g @butshouldwe/rush-worktree-plugin`),
a single **user-level** hook in `~/.claude/settings.json` can cover every
repo on the machine instead — point the command at the global install's
absolute `dist/hook.mjs` path. **Only ever reference an absolute path you
control (the global install) in user-level settings** — a repo-relative path
there would hand any untrusted repo code execution at SessionStart. On
Windows (no POSIX `sh` in hooks) use the import-guard form:
`node -e "import('file:///C:/path/to/hook.mjs').catch(()=>{})"`.

The hook is the fallback, not the path: it fires after a session already
started, so the first session may still see one prompt. `rush worktree-create`
bootstraps *eagerly* — that's what actually delivers zero prompts.

## Windows notes

Best-effort, honestly labeled:

- Store/cache sharing tries a directory **junction** when symlinks are
  unavailable (symlinks need Developer Mode or elevation); if both fail,
  creation proceeds and installs run cold — a warning, never a failure.
- Every process starts from an argument array, with no shell, so each value
  reaches it exactly as given. Node will not start a `.cmd` file that way, so
  the PATH fallback for `rush` (used only when a checkout has no
  `install-run-rush.js`) reads the PATH folders in order: a `rush.com` or
  `rush.exe` starts as it is, and npm's `rush.cmd` is resolved to its node
  entry point, the launcher installed beside it
  (`node_modules/@microsoft/rush/bin/rush`), started with the running Node.
  A `rush.cmd` or `rush.bat` with no launcher beside it stops the install
  with a message saying so. The Windows CI job runs these cases
  (`src/windowsSpawn.test.ts`) natively.
- The recycler's rename and its detached delete are not exercised on native
  Windows by the tests. A file held open in the worktree makes the rename
  fail; removal then falls back to `git worktree remove`, which meets the
  same lock.
- Branch names that are valid git refnames but unrepresentable as Windows
  paths (`<>|"`, reserved device names like `con`, `nul`) are rejected up
  front on every platform.
- Hook wiring needs the `node -e` import-guard form (above) — the POSIX `sh`
  snippet does not run under cmd.exe.
- `preCreate.command` and `postCreate.command` start the same way, from an
  argument array: name an `.exe` (or a script's interpreter, such as
  `node`) as the program, not a `.cmd` or `.bat` file.

## Requirements

Rush 5.172.0 or later. On older Rush every `rush` command in the repo fails
with `commandKind must be equal to one of the allowed values`, so upgrade
Rush before the plugin.

Node ≥ 22 · git ≥ 2.30 (older may work). Template hydration needs macOS or
Linux and pnpm's global virtual store; elsewhere a create installs as it
always has. The merge-tree-noop proof needs a
git whose `merge-tree` supports `--write-tree`; without it, proofs fall back
to ancestry and tree equality, and the refusal says so. Works in
any git repository — Rush-specific stages activate when `rush.json` is at
the git toplevel. Claude-state copying happens only when the options file
opts in and `~/.claude.json` exists. Every agent, Cursor included, gets
classes 1 and 4 of the contract regardless.

## License

MIT
