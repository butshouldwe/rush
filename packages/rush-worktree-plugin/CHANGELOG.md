# Change Log - @butshouldwe/rush-worktree-plugin

This log was last generated on Wed, 30 Dec 2026 22:51:35 GMT and should not be manually modified.

## 0.11.1
Wed, 30 Dec 2026 22:51:35 GMT

### Patches

- Print a JSON error on stdout when --json is set and no worktree report is available.

## 0.11.0
Tue, 22 Dec 2026 02:57:34 GMT

### Minor changes

- Hydrate `node_modules` directories via kernel `/bin/cp -cR` directory `clonefile` on macOS APFS and `cp --reflink=auto -a` on Linux with `Dirent`-based symlink rebasing and JS fallback (`WT-1`), accept per-OS `{ darwin, linux, win32 }` maps in `share.pnpmStore` and `share.buildCache` (`WT-2`), and memoize `treeInHistory` `git log` scans, bulk-read `git config --get-regexp`, and bound async concurrency in `listWorktreesAsync` (`WT-3`).

## 0.10.0
Fri, 18 Dec 2026 18:45:57 GMT

### Minor changes

- New option preCreate.command: a check create runs in the source checkout before it fetches or creates anything, so a create that cannot succeed (a registry token that has expired, a VPN that is down) stops with nothing left behind, instead of failing at the install after a branch and a worktree exist. It is an argument array run with no shell, like postCreate.command, and gets the branch and the worktree path as WORKTREE_RUSH_BRANCH and WORKTREE_RUSH_PATH. A detached create runs it too, before git worktree add --detach, with WORKTREE_RUSH_NAME and WORKTREE_RUSH_COMMIT in place of the branch. A non-zero exit or preCreate.timeoutSeconds (default 60) fails the create with the last lines of its log, written per branch to common/temp/rush-worktree-plugin/pre-create/ in the source checkout. A create that converges checks the worktree again after the check, so a remove that ran meanwhile is reported rather than converged on. --no-pre-create skips it for one create.
- share-store-and-cache can link new worktrees, and the template, to a pnpm store or build cache kept outside every checkout: name it as share.pnpmStore or share.buildCache in the options file, as an absolute path, one relative to the main checkout, or one starting with ~/ for the home folder of whoever runs it. Without the setting, worktrees link to the main checkout's folders as before. The stage detail names each target the options file set, and the --json report lists every shared folder with its target and what happened. A worktree whose folder already links somewhere else is left as is and reported as linked elsewhere, with advice to relink it only when a share setting names that folder. A template made before the setting changed keeps its links, because its install was made against that store; its refresh and the hydration skip say to rebuild it.

## 0.9.0
Fri, 18 Dec 2026 17:43:33 GMT

### Minor changes

- worktree-create --detach <commit> --name <name> checks out an exact commit with no branch (git worktree add --detach), for review, bisect or a benchmark, and installs it like any other worktree. The commit is resolved locally, in the checkout the command runs in, before anything is created, and a name whose path would be inside another worktree is refused (as is a branch whose path would be inside a detached one); no base is recorded, and the result carries detached (name, commit, oid, baseRecorded: false) instead of branch and base. A re-run at the same commit converges; at another commit it fails and leaves HEAD where it is. worktree-remove --name <name> removes a detached worktree when it is clean and every commit its HEAD, its HEAD reflog and its per-worktree refs reach is on a local or remote-tracking branch (new removal proof: reachable), or with --force. worktree-list names the --name that removes a detached worktree. --detach excludes --branch, --start-point and --base; --name excludes --branch and --merged-into. --branch is no longer required by the Rush command definition, and CreateOptions.branch, CreateResult.branch, RemoveOptions.branch and RemoveResult.branch are now optional.
- A failed rush install names two more causes: store, when pnpm could not link a package out of its store (ERR_PNPM_ENOTEMPTY or ERR_PNPM_LINKING_FAILED), and trust, when pnpm's trust policy refused a lockfile entry (ERR_PNPM_TRUST_DOWNGRADE), naming the package to inspect. After a store fault the install runs once more, unchanged and within the same install.timeoutSeconds when at least a quarter of it is left, before the create gives up, and the stage detail and the --json report (install.retry) say so. A second run's failure, like that of any later install of the same create, is named from its own output. store and trust are also install.hints keys.

## 0.8.0
Thu, 17 Dec 2026 13:33:59 GMT

### Minor changes

- rush-install looks for two more Rush engines before install-run-rush.js installs one with npm: the install-run engine of the checkout the command ran from, when that is a linked worktree (only the main checkout was looked in before), and the first rush on PATH when it is the @microsoft/rush version selector and starts the worktree's Rush version without installing anything (that version is its own, or already installed for this Node in Rush's global folder). The worktree-rush bin, which runs no Rush launcher of its own, gains the most. A reused PATH selector is reported as engine kind global-rush.

## 0.7.0
Mon, 14 Dec 2026 22:21:23 GMT

### Minor changes

- New option postCreate.command: a command create runs in every worktree it makes or converges on, last, and only when every earlier stage succeeded. It is the program and then each argument as its own string, passed as given with no shell; the output goes to common/temp/rush-worktree-plugin/post-create.log. postCreate.timeoutSeconds (default 600) stops it with every process it started. --no-post-create skips it for one create. Run rush update after upgrading so Rush's cached command-line.json gains the flag; until then the Rush commands run without any parameter that copy lacks and print a line saying so, instead of failing.

### Patches

- create retries git worktree add when another registration's commondir is empty (an add that died mid-write), after deleting that registration if git's own prune would; a locked one is kept and named. A retry after a failed attempt that already made the branch checks that branch out instead of failing on -b. The report now says when the add was retried. A re-run that checks out an existing branch, or converges on an existing worktree, records the base when none is recorded, at the commit where the branch forked from it, without fetching.
- worktree-list names the options file it read and warns, as create and remove do, when it runs from a linked worktree whose own options file the main checkout's does not match or lacks. --json carries it as options.

## 0.6.1
Sun, 13 Dec 2026 06:16:12 GMT

### Patches

- If worktree hydration fails, remove only the install directories that this attempt created. Keep existing directories and markers intact.

## 0.6.0
Sat, 12 Dec 2026 03:56:22 GMT

### Minor changes

- A failed install says why: the stage detail names the failure (registry-auth, release-age, store-path, lockfile, network, timeout or unknown), quotes the line that proves it and says what to do, and the full output is kept in common/temp/rush-worktree-plugin/install.log (mode 0600). New options install.timeoutSeconds (default 1200), which stops a stalled install with every process it started, and install.hints, a repository's own sentence per failure class.
- Add `--json-file <file>` to every command that takes `--json`: it writes the result as one JSON document, `{ status, exitCode, data }`, to a new file (never overwritten; an existing path is refused with exit 2 before anything runs) and prints `Result: <file>`. `--json` is unchanged.
- Add `rush worktree-list` (standalone `worktree-rush list`, `--json`, `--json-file`): every worktree under the layout root with its branch, the base recorded at create, and the verdict `worktree-remove` would reach now, from remove's own preflight run as a dry run (`RemoveOptions.dryRun`). `worktree-remove` now refuses a locked worktree in its preflight, with git's reason and the unlock command, even with --force; before, it passed the preflight and failed at `git worktree remove`.
- Create and remove name the options file that applied: the report's second line is `options: <file>`, or `options: defaults (no <file>)`, and `--json` carries `options.file` and `options.exists`. Run from a linked worktree, they read the main checkout's file, as before; when the linked worktree holds an options file the main checkout's does not match, or the main checkout lacks, the report adds a `warning:` line naming both files (`options.warning`).
- Spawn with an argument array on Windows: when a checkout has no install-run-rush.js, resolve npm's `rush.cmd` on PATH to its node entry point (`node_modules/@microsoft/rush/bin/rush`, installed beside it) and start it with the running Node and an argument array, no shell; a `rush.com` or `rush.exe` starts as it is. A `rush.cmd` or `rush.bat` with no launcher beside it now stops the install with a message.

### Patches

- Document the recorded base (branch.<name>.worktreeBase and branch.<name>.worktreeBaseOid) as a stable interface: what each key holds, when create writes it and worktree-remove unsets it, and how to read it from a rebase or preflight script. `rush worktree-remove --help` no longer says it runs `git worktree prune`, which it has not done since 0.5.0.

## 0.5.1
Fri, 11 Dec 2026 16:09:00 GMT

### Patches

- Validate the branch part of a base as a branch name before fetching it, and fetch into an explicit remote-tracking destination.
- Document a SessionStart hook command that only ever runs the hook from the session folder or from the source checkout git reports.
- Stop a fetch that runs past base.fetchTimeoutSeconds together with the processes it started, SIGTERM first and SIGKILL 2 s later. Before, only git got the signal, and with most git versions its remote helper or ssh kept running after the report named the timeout.

## 0.5.0
Fri, 11 Dec 2026 04:25:30 GMT

### Minor changes

- Template hydration. `rush worktree-template --refresh` keeps one installed template per source checkout, a locked, detached worktree under `.git/rush-worktree-template/`, and `rush worktree-template` reports its status (`--remove` deletes it). `worktree-create --hydrate`, or `hydrate.enabled` in the options file, copies the template's install state into the new worktree, re-rooted to its path, before `rush install`, which then only rewrites paths and installs lockfile differences. It needs pnpm's global virtual store and macOS or Linux; anywhere else, and whenever the copy cannot be trusted, the create installs as before and the `hydrate` stage says why. A `hydrate-check` stage then links pnpm's hidden hoisting folder as the template has it, when both installed the same lockfile, and confirms no file names the template; when it cannot, or an install fails on the copy, the create installs from nothing. `hydrate.refresh` (`background` by default, or `manual`) decides whether a create starts a template refresh when it found the template missing or out of date. JSON create reports gain `hydration`.
- `worktree-create` runs `rush install` with a Rush engine already installed for the worktree's `rushVersion` and Node (the Rush running the command, else the source checkout's install-run engine) instead of installing one into every new worktree with npm. `worktree-remove` renames the worktree into `.git/rush-worktree-recycler/` and deletes its files in a detached process, so it returns without waiting for the delete; a worktree git will not move, or one found dirty, is removed in place as before. Neither command runs a repo-wide `git worktree prune` any more: only the registrations that block the add, or that belong to the removed worktree, are deleted, and removing a worktree that was deleted by hand now deletes its branch as well. JSON reports gain `engine` (create) and `recycled` (remove).

### Patches

- `@rushstack/node-core-library` is no longer a runtime dependency. A failing command throws the plugin's own `AlreadyReportedError`, which Rush recognizes by the same type UUID, so exit codes are unchanged.

## 0.4.0
Thu, 10 Dec 2026 20:58:09 GMT

### Minor changes

- Commands now run in-process through Rush's `globalPlugin` API, which needs Rush 5.172.0 or later. Parameter values are passed to the plugin as an argument array and never through a shell. The plugin may live in an autoinstaller of any name, and Rush now reads `common/config/rush-plugins/rush-worktree-plugin.json` itself when it loads the plugin, so a file Rush cannot parse stops `rush worktree-create` and `rush worktree-remove` with exit 1.
- Renamed from `@butshouldwe/worktree-rush` to `@butshouldwe/rush-worktree-plugin`, following Rush's `rush-*-plugin` naming. The plugin name is now `rush-worktree-plugin`, and its options file is `common/config/rush-plugins/rush-worktree-plugin.json`.
- Breaking: a new branch now starts from the upstream remote's default branch, fetched first (`git fetch <remote> refs/heads/<branch>`, no credential prompt, skipped when that exact tip was fetched within `base.fetchMaxAgeSeconds`, bounded by `base.fetchTimeoutSeconds`), instead of the source checkout's HEAD. A failed or timed-out fetch falls back to the last-known remote-tracking ref with a warning; a repository with no remote still uses HEAD. `--base <ref>` and `base.ref` in the options file pick another base, `--base HEAD` restores the 0.3 behaviour, and `--offline` never fetches. The new branch does not track its base; the base is recorded as `branch.<name>.worktreeBase` and `branch.<name>.worktreeBaseOid` in git config. The report gains a `resolve-base` stage.
- Breaking: remove proves a branch against a remote-aware merge target (`--merged-into`, else the recorded base, else `base.ref`, else the upstream remote's default branch, fetched first) with a three-rung ladder: ancestry, tree equality with the target or its last 1,000 first-parent commits, and a `git merge-tree --write-tree` merge that changes nothing. Squash-merged branches now prove without `--force`, and the merge writes its objects to a scratch directory, so proofs leave nothing in the repository. Without a recorded base or `--merged-into`, a repository with a remote proves against that remote's default branch rather than the local HEAD; pass `--merged-into HEAD` for a branch merged only locally. `removalProof` adds `merge-tree-noop`, and the result adds `mergeTarget`.

### Patches

- Fix: `.claude/settings.local.json` is written under a staging name and published with a no-clobber hard link, so a copy that fails mid-write no longer leaves a truncated file that every later converge reports as already present. Cleanup of a failed copy no longer depends on a descriptor-relative path, which never resolved on macOS. `install-run-rush.js` now runs under the same Node binary as worktree-rush instead of the first `node` on PATH.

## 0.3.0
Wed, 09 Dec 2026 02:35:44 GMT

### Minor changes

- Add a configurable worktree layout: `layout` in `common/config/rush-plugins/worktree-rush-plugin.json` or `--layout` on both commands. `sibling` (the default, unchanged) is `<parent-of-repo>/.worktrees/<repo>/<branch>`; `in-repo` is `<repo>/.worktrees/<branch>` and requires `.worktrees/` to be gitignored. The SessionStart hook recognizes both.
- Breaking: the claude-bootstrap stage and the SessionStart hook copy nothing unless the repo opts in. `claude.seedKeys` lists which `~/.claude.json` project-entry keys to copy (trust, allowed tools, MCP approvals), and `claude.copySettingsLocal` enables the `.claude/settings.local.json` copy. Previously all of it was copied without asking. `seedClaudeProjectEntry` takes the key allowlist as a fourth argument and copies nothing without it. `SEEDED_KEYS` is deprecated in favour of `SEEDABLE_KEYS`.

## 0.2.0
Sat, 21 Nov 2026 00:13:23 GMT

### Minor changes

- Safely recognize squash-merged branches during proof-bearing worktree removal.
- Add creation-only --start-point support with local commit validation.

### Patches

- Prepare public npm metadata and configurable registry routing.
- Require npm package names for filtered installs and double embedded quotes in the Windows shell fallback.
- Authenticate linked-worktree registrations and contain Claude settings copies against symlink redirection.
- Bind removal to the worktree's actual HEAD and delete branches atomically with an expected-old OID.
- Canonicalize removal paths, enforce owned Claude-state locking, and fail touched-file validation safely.

