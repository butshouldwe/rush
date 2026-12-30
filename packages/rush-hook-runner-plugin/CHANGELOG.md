# Change Log - @butshouldwe/rush-hook-runner-plugin

This log was last generated on Wed, 30 Dec 2026 22:51:35 GMT and should not be manually modified.

## 0.1.1
Wed, 30 Dec 2026 22:51:35 GMT

### Patches

- Use the parameters declared for each sibling command when dispatching multiple commands from one plugin.

## 0.1.0
Tue, 22 Dec 2026 12:11:06 GMT

### Minor changes

- First release: add `@butshouldwe/rush-hook-runner-plugin` (`rush pre-commit`, `rush pre-push`, `rush hook-run --hook <name>`), executing declarative hook pipelines from `common/config/rush-plugins/rush-hook-runner-plugin.json` inside a single booted Rush Node process instead of spawning Rush multiple times per git hook. Supports shared memoized staged/changed git file lists, per-step `whenStagedGlobs` / `whenChangedGlobs` / `skipEnv` predicates, in-process sibling `globalPlugin` and `module` dispatch, bounded shell-free child commands with `{stagedFiles}` / `{changedFiles}` argv splicing, parallel step groups, `fail-fast` vs `collect-all` reporting, per-step timings, `--dry-run`, `--json`, and non-clobbering `--json-file` envelopes.

