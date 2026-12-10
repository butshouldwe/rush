# Change Log - @butshouldwe/rush-worktree-plugin

This log was last generated on Wed, 09 Dec 2026 02:35:44 GMT and should not be manually modified.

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

