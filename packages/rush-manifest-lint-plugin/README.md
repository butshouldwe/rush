# `@butshouldwe/rush-manifest-lint-plugin`

In-process Rush plugin for declarative workspace `package.json` validation (`rush manifest-lint`) and canonical `package.json` sorting (`rush manifest-format`).

- **Zero runtime dependencies**: self-contained tarball (`dist/plugin.cjs` + `dist/index.mjs` + `schemas/rush-manifest-lint-plugin.schema.json`).
- **Single-pass manifest reads**: each targeted `package.json` is read at most once by an RFC 8259 character-code AST parser that preserves exact source key order and detects duplicate JSON keys at any depth simultaneously.
- **Sub-millisecond `--staged` / `--changed` fast exit**: when neither `rush.json` nor `common/config/rush-plugins/rush-manifest-lint-plugin.json` changed and zero workspace `package.json` files were touched, the plugin exits `0` immediately without triggering Rush's lazy project `package.json` loader.
- **Partially staged `package.json` safety**: `rush manifest-lint --staged` validates the staged index blob (`git cat-file blob`), and `rush manifest-format --staged` rewrites partially staged manifests in the git index only (`git hash-object -w` + `git update-index --cacheinfo`), leaving unstaged working-tree edits untouched (or refusing them with exit `3` when `"partiallyStaged": "refuse"`).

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

The configuration file is optional (`{}` defaults enable `workspaceProtocol`, `noDuplicateKeys`, and `packageNaming.verifyRushJsonMatch`). Point `$schema` at `./node_modules/@butshouldwe/rush-manifest-lint-plugin/schema.json` (or the repository schema path) for editor validation:

```json
{
  "$schema": "./node_modules/@butshouldwe/rush-manifest-lint-plugin/schema.json",
  "baseRef": "origin/main",
  "defaultScope": "all",
  "partiallyStaged": "index",
  "exclude": ["common/_graveyard/**"],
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
          "field": "config.sonarqube",
          "reason": "Configure SonarQube in config/sonar.json instead"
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
          "projectFolders": ["react-apps/*", "node-apps/*"],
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
3. **`forbiddenFields`**: Rejects disallowed top-level keys, dot paths (`config.sonarqube`), RFC 6901 JSON pointers (`/scripts/prepare`), or lifecycle `scripts` (`prepare`, `preinstall`, `postinstall`), with glob-capable `allowPackages` exemptions.
4. **`bannedDependencies`**: Rejects banned dependency names or globs (including `npm:` aliases targeting a banned package), reporting `reason` and optional `replacement`.
5. **`dependencyVersions`**: Enforces `minVersion`, `exactVersion`, `pinExact`, and cross-section `requireMatchingIn` (`present` | `compatible` | `same`) constraints while gracefully handling `workspace:*`, `catalog:`, `npm:`, `patch:`, `file:`, and `link:` specifiers.
6. **`packageNaming` & `requiredScripts`**: Enforces `package.json#name === rush.json#packageName`, folder/category/publishability scope policies (`requiredScope`, `forbiddenScopes`, `matchFolderBasename`, `pattern`), and required `_phase:*` scripts.
7. **`sortOrder`**: Enforces canonical `package.json` top-level key ordering and alphabetical (`UTF-16` code-unit `compareOrdinal`) sorting of `dependencies`, `devDependencies`, `peerDependencies`, `peerDependenciesMeta`, `optionalDependencies`, `overrides`, and `resolutions`, while preserving conditional `exports` key order (`types` before `import`/`default`).

## Performance

Measured by automated benchmark harness on Linux `6.12.120+` (`x64`, 8-core Intel Xeon, Node.js `v22.24.0`, 2026-12-21) across a 400-project Rush workspace (~2,200 internal `workspace:*` dependency edges) via `vitest bench --run --config vitest.bench.config.ts` (`src/manifestLint.bench.ts`, in-process with fake git stdout) and a 50-iteration warmed real-git / real-disk harness:

| Workload | In-Process (`vitest bench` mean) | Real `git` / Disk (`p50` / `mean`) |
|---|---:|---:|
| `manifest-lint --staged` (0 staged manifests fast-exit) | `0.0018 ms` (`540,883 ops/s`) | `5.63 ms` / `6.07 ms` (1 `git diff --cached` spawn, 0 file reads) |
| `manifest-lint --staged` (1 staged workspace `package.json`) | `0.3029 ms` (`3,301 ops/s`) | `8.80 ms` / `10.58 ms` |
| Single-pass AST + duplicate-key parse (400 manifests) | `4.1979 ms` (`238.21 ops/s`) | — |
| `manifest-format --all --check` (400 manifests) | `9.1546 ms` (`109.23 ops/s`) | `10.38 ms` / `11.23 ms` |
| `manifest-lint --all` (all 8 rules + `sortOrder`, 400 manifests) | `13.1155 ms` (`76.25 ops/s`) | `9.68 ms` / `10.13 ms` |

## License

MIT — see [`LICENSE`](LICENSE).
