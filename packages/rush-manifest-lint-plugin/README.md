# `@butshouldwe/rush-manifest-lint-plugin`

In-process Rush plugin for declarative workspace `package.json` validation (`rush manifest-lint`) and canonical `package.json` sorting (`rush manifest-format`).

- **Zero runtime dependencies**: self-contained tarball (`dist/plugin.cjs` + `dist/index.mjs` + `schemas/rush-manifest-lint-plugin.schema.json`).
- **Single-pass manifest reads**: each targeted `package.json` is read at most once by an RFC 8259 character-code AST parser that preserves exact source key order and detects duplicate JSON keys at any depth simultaneously.
- **`--staged` / `--changed` fast exit**: when neither `rush.json` nor `common/config/rush-plugins/rush-manifest-lint-plugin.json` changed and zero workspace `package.json` files were touched, the plugin exits `0` without triggering Rush's lazy project `package.json` loader.
- **Index-only inputs with `--staged`**: `rush manifest-lint --staged` reads the Git index, even when a configuration change selects all tracked manifests. `rush manifest-format --staged` stages only the formatted index content, skips untracked manifests, and leaves files with unstaged edits untouched (or refuses to format their index entries with exit `3` when `"partiallyStaged": "refuse"`).

## Install

Add `@butshouldwe/rush-manifest-lint-plugin` to your `rush-plugins` autoinstaller and register it in `common/config/rush/rush-plugins.json`:

```json
{
  "$schema": "https://developer.microsoft.com/json-schemas/rush/v5/rush-plugins.schema.json",
  "plugins": [
    {
      "packageName": "@butshouldwe/rush-manifest-lint-plugin",
      "pluginName": "rush-manifest-lint-plugin",
      "autoinstallerName": "rush-plugins"
    }
  ]
}
```

Run `rush update` to refresh Rush's cached `command-line.json` and `rush-plugin-manifest.json`. Requires Rush `>=5.172.0` (`commandKind: "globalPlugin"`).

## Commands

```bash
# Validate workspace package.json manifests
rush manifest-lint --all
rush manifest-lint --staged
rush manifest-lint --changed [--base origin/main] [--fetch]
rush manifest-lint --project @scope/pkg-a --project @scope/pkg-b
rush manifest-lint --staged --json
rush manifest-lint --changed --json-file common/temp/manifest-lint.json

# Canonically sort top-level keys and dependency blocks
rush manifest-format --all
rush manifest-format --all --check
rush manifest-format --staged
rush manifest-format --changed [--base origin/main] [--fetch] [--check]
rush manifest-format --project @scope/pkg-a
```

### Exit codes

| Code | Meaning |
|---:|---|
| `0` | Clean (`manifest-lint`), or all targeted manifests formatted / already canonical (`manifest-format`). |
| `1` | Lint violations found (`manifest-lint`), unformatted manifests found (`manifest-format --check`), or `--json-file` publication failed after an otherwise clean run. |
| `2` | Usage or configuration error: conflicting flags, invalid `rush-manifest-lint-plugin.json`, unknown `--project` name, missing `--base` / merge-base, not inside a git working tree, or an existing `--json-file` path. |
| `3` | Invalid JSON syntax in a targeted manifest, duplicate JSON keys encountered during `manifest-format` (refused so duplicate entries are never silently dropped), or a partially staged manifest when `"partiallyStaged": "refuse"`. |

### `--json` and `--json-file`

- `--json` writes the structured `LintReport` or `FormatReport` JSON document directly to `stdout`.
- `--json-file <file>` resolves `<file>` against the current working directory and writes `{ "status": "success" | "failure", "exitCode": <number>, "data": <report> }` atomically via exclusive temporary file creation + `fsync` + `link`. An existing target path is refused before execution with exit `2` and never overwritten.

## Configuration (`common/config/rush-plugins/rush-manifest-lint-plugin.json`)

The configuration file is optional (`{}` defaults enable `workspaceProtocol`, `noDuplicateKeys`, and `packageNaming.verifyRushJsonMatch`). Point `$schema` at `../../autoinstallers/rush-plugins/node_modules/@butshouldwe/rush-manifest-lint-plugin/schemas/rush-manifest-lint-plugin.schema.json` (or the repository schema path) for editor validation:

```json
{
  "$schema": "../../autoinstallers/rush-plugins/node_modules/@butshouldwe/rush-manifest-lint-plugin/schemas/rush-manifest-lint-plugin.schema.json",
  "baseRef": "origin/main",
  "defaultScope": "all",
  "partiallyStaged": "index",
  "exclude": ["common/archived-fixtures/**"],
  "rules": {
    "workspaceProtocol": {
      "enabled": true,
      "sections": ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"],
      "allowedForms": ["workspace:*", "workspace:^", "workspace:^version"],
      "exemptions": [
        {
          "package": "@scope/standalone-*",
          "dependency": "@scope/shared-types",
          "section": "peerDependencies",
          "reason": "Published externally with semver peer range"
        }
      ]
    },
    "noDuplicateKeys": true,
    "forbiddenFields": {
      "fields": [
        "packageManager",
        "workspaces",
        {
          "field": "config.qualityReport",
          "reason": "Set report options in config/quality.json instead"
        }
      ],
      "scripts": [
        "prepare",
        {
          "script": "postinstall",
          "reason": "Lifecycle scripts break frozen CI installs",
          "allowPackages": ["@scope/native-binding"]
        }
      ]
    },
    "bannedDependencies": {
      "packages": [
        {
          "name": "moment",
          "reason": "Large locale bundle footprint.",
          "replacement": "date-fns"
        }
      ]
    },
    "dependencyVersions": {
      "constraints": [
        {
          "dependency": "typescript",
          "sections": ["devDependencies"],
          "minVersion": "5.8.0"
        },
        {
          "dependency": "@rushstack/rush-sdk",
          "exactVersion": "5.182.1",
          "pinExact": true
        },
        {
          "dependency": "react",
          "sections": ["peerDependencies"],
          "requireMatchingIn": {
            "section": "devDependencies",
            "mode": "compatible"
          }
        }
      ]
    },
    "packageNaming": {
      "verifyRushJsonMatch": true,
      "policies": [
        {
          "projectFolders": ["web-demos/*", "worker-demos/*"],
          "forbiddenScopes": ["@scope"],
          "matchFolderBasename": true,
          "reason": "Deployable apps use unscoped names matching their folder"
        }
      ]
    },
    "requiredScripts": {
      "policies": [
        {
          "projectFolders": ["packages/*"],
          "shouldPublish": true,
          "scripts": ["_phase:build", "_phase:lint", "_phase:test"]
        }
      ]
    },
    "sortOrder": {
      "enabled": true
    }
  }
}
```

### Rule reference

1. **`workspaceProtocol`**: Enforces `workspace:*` or `workspace:^` (including `workspace:^<semver>` by default; configurable via `allowedForms`) whenever `dependencies`, `devDependencies`, `peerDependencies`, or `optionalDependencies` reference an internal Rush project in `rush.json` (including `npm:<internal>@...` aliases).
2. **`noDuplicateKeys`**: Single-pass raw JSON token/AST check catching duplicate object keys at any nesting depth with exact first-seen and duplicate `(line, column)` coordinates.
3. **`forbiddenFields`**: Rejects disallowed top-level keys, dot paths (`config.qualityReport`), RFC 6901 JSON pointers (`/scripts/prepare`), or lifecycle `scripts` (`prepare`, `preinstall`, `postinstall`), with glob-capable `allowPackages` exemptions.
4. **`bannedDependencies`**: Rejects banned dependency names or globs (including `npm:` aliases targeting a banned package), reporting `reason` and optional `replacement`.
5. **`dependencyVersions`**: Enforces `minVersion`, `exactVersion`, `pinExact`, and cross-section `requireMatchingIn` (`present` | `compatible` | `same`) constraints while gracefully handling `workspace:*`, `catalog:`, `npm:`, `patch:`, `file:`, and `link:` specifiers.
6. **`packageNaming` & `requiredScripts`**: Enforces `package.json#name === rush.json#packageName`, folder/category/publishability scope policies (`requiredScope`, `forbiddenScopes`, `matchFolderBasename`, `pattern`), and required `_phase:*` scripts.
7. **`sortOrder`**: Enforces canonical `package.json` top-level key ordering and alphabetical (`UTF-16` code-unit `compareOrdinal`) sorting of `dependencies`, `devDependencies`, `peerDependencies`, `peerDependenciesMeta`, `optionalDependencies`, `overrides`, and `resolutions`, while preserving conditional `exports` key order (`types` before `import`/`default`).

## Performance

Run `vitest bench --run --config vitest.bench.config.ts` from this package to measure staged lint, full-workspace lint and formatting, and JSON parsing. `src/manifestLint.bench.ts` uses a synthetic workspace and substitutes Git output for the staged cases.

## License

MIT — see [`LICENSE`](LICENSE).
