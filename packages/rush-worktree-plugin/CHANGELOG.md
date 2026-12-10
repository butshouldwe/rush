# Change Log - @butshouldwe/rush-worktree-plugin

This log was last generated on Thu, 10 Dec 2026 20:58:09 GMT and should not be manually modified.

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

