# `@butshouldwe/rush-impact-plugin`

Rush plugin (`commandKind: "globalPlugin"`) that adds `rush impact`: in-process change and blast-radius analysis directly over Rush's loaded `RushConfiguration` and a single `git` diff.

## Why

Custom CI change-detection scripts typically spawn `rush list --json` (scraping stdout past Rush banners and alerts) or reload `RushConfiguration.loadFromDefaultLocation()` multiple times per step, misattribute nested project folders, miss `<project>/config/rig.json` inheritance edges when a rig is omitted or decoupled from `package.json`, and blow up repo-wide builds when a single `common/config/rush/deploy-<app>.json` file changes.

`rush impact` runs inside the already-booted Rush Node process with zero runtime dependencies:

- **Longest-prefix segment trie** over `projectRelativeFolder` — handles nested Rush projects (`apps/portal` + `apps/portal/packages/widget`) in $O(\text{depth})$ without confusing `apps/portal` and `apps/portal-admin`.
- **Rig inheritance edges** — reads `<projectFolder>/config/rig.json` (`parseJsonc`) and wires `consumer -> rigPackageName` into the workspace graph alongside Rush's `dependencyProjects` / `consumingProjects`.
- **Configurable repo-wide root triggers** — defaults to `rush.json`, `pnpm-lock.yaml`, `.npmrc`, `common/config/rush/**`, and `common/config/subspaces/**`, while keeping `common/config/rush/deploy.json` and `deploy-*.json` scoped to their own deploy scenarios.
- **Partial-clone-safe diffs** — uses `git diff-index --raw -z` + `git hash-object` on stat-dirty regular files so blobless clones never fetch historical blobs or crash older git versions, while accurately attributing file deletions and cross-project renames.
- **Zero-scraping CI outputs** — writes non-clobbering `--json-file` envelopes (`{ status, exitCode, data }`) and appends clean single-line JSON arrays and matrices directly to `--github-output "$GITHUB_OUTPUT"`.

## Install

Add `@butshouldwe/rush-impact-plugin` to your `rush-plugins` autoinstaller and register it in `common/config/rush/rush-plugins.json`:

```json
{
  "plugins": [
    {
      "packageName": "@butshouldwe/rush-impact-plugin",
      "pluginName": "rush-impact-plugin",
      "autoinstallerName": "rush-plugins"
    }
  ]
}
```

Then run `rush update`. Requires Rush `5.172.0` or newer (`commandKind: "globalPlugin"`).

## Usage

```bash
# Working-tree + staged + untracked changes against default base ref (dependents closure)
rush impact

# Fetch origin/main first, filter to testable packages, and emit GitHub Actions outputs
rush impact --base origin/main --fetch --filter-script _phase:test --deploy-scenarios --github-output "$GITHUB_OUTPUT"

# Staged index changes only (for pre-commit hooks)
rush impact --staged --closure direct --json

# Write a non-clobbering result envelope to disk
rush impact --base origin/main --committed-only --json-file common/temp/impact.json
```

### Flags

| Flag | Description |
|---|---|
| `--staged` | Diff staged index changes (`git diff --cached`). Mutually exclusive with `--base`, `--fetch`, and `--committed-only`. |
| `--base <REF>` | Base ref for `git merge-base HEAD <REF>`. Falls back to `baseRef` in plugin options, the branch `origin/HEAD` points to, then Rush's `repositoryDefaultFullyQualifiedRemoteBranch` if it resolves locally. |
| `--fetch` | Fetch the remote-tracking `--base` ref before computing `merge-base` (warns and falls back to the local ref when offline). |
| `--committed-only` | Compare `HEAD` against `merge-base` (`git diff <merge-base> HEAD`) without working-tree or untracked files. |
| `--closure <MODE>` | `direct`, `dependents` (default), `dependencies`, or `both`. |
| `--filter-script <SCRIPT>` | Repeatable. Keep only impacted projects whose `package.json#scripts` defines a non-empty script for at least one listed name. |
| `--filter-tag <TAG>` | Repeatable. Keep only impacted projects whose `rush.json` `tags` include at least one listed tag. |
| `--filter-category <PREFIX>` | Repeatable. Keep only impacted projects whose `projectRelativeFolder` equals or sits under at least one listed folder prefix. |
| `--deploy-scenarios` | Evaluate `common/config/rush/deploy.json` and `deploy-*.json` and report impacted deploy scenarios. |
| `--github-output <FILE>` | Append `projects`, `project_folders`, `project_count`, `has_impact`, `root_triggered`, `matrix`, and (with `--deploy-scenarios`) `deploy_scenarios`, `deploy_matrix`, `has_deploy_impact` to `<FILE>`. |
| `--json` | Print the structured `ImpactReport` JSON to stdout. |
| `--json-file <FILE>` | Atomically write `{ status, exitCode, data }` to a new `<FILE>` (never overwrites an existing path). |

### Options file (`common/config/rush-plugins/rush-impact-plugin.json`)

Optional. Validated by the plugin (exit `2` on invalid configuration):

```json
{
  "baseRef": "origin/main",
  "defaultClosure": "dependents",
  "rootTriggers": [
    "rush.json",
    "pnpm-lock.yaml",
    ".npmrc",
    "common/config/rush/**",
    "common/config/subspaces/**"
  ],
  "ignoreGlobs": [
    "common/changes/**",
    "docs/**"
  ]
}
```

### Exit codes

- `0` — success
- `1` — git runtime error or output write failure
- `2` — usage or configuration error

## License

MIT
