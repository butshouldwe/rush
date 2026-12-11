# Change Log - @butshouldwe/rush-sbom-plugin

This log was last generated on Fri, 11 Dec 2026 16:09:00 GMT and should not be manually modified.

## 0.2.2
Fri, 11 Dec 2026 16:09:00 GMT

### Patches

- Refuse deployed package roots whose manifest has no name and version, or whose declared identity does not match their path or pnpm store folder.

## 0.2.1
Fri, 11 Dec 2026 04:25:30 GMT

### Patches

- `@rushstack/node-core-library` is no longer a runtime dependency. A failing command throws the plugin's own `AlreadyReportedError`, which Rush recognizes by the same type UUID, so exit codes are unchanged.

## 0.2.0
Thu, 10 Dec 2026 20:58:09 GMT

### Minor changes

- Commands now run in-process through Rush's `globalPlugin` API, which needs Rush 5.172.0 or later. Parameter values are passed to the plugin as an argument array and never through a shell. The plugin no longer has to live in an autoinstaller named `rush-plugins`, and `runSbom` takes the invoked folder as `cwd` (plus an optional `repoRoot`) instead of reading `RUSH_INVOKED_FOLDER`.
- Renamed from `@butshouldwe/sbom-rush` to `@butshouldwe/rush-sbom-plugin`, following Rush's `rush-*-plugin` naming. The plugin name is now `rush-sbom-plugin`.
- Scoped packages work end to end: one package identity (CycloneDX `group` plus `name`) is used throughout, and purls encode the scope as `%40scope` the way pnpm does, so `@scope/app` deployments no longer fail rung 2. Breaking: purls and bom-refs of scoped packages change. The deploy inventory now comes from package roots: those in `extractor-metadata.json` `files` plus those found on disk without following links. A `package.json` that is another package's content (test fixtures, docs) no longer counts, while bundled dependencies and everything in the pnpm store still do; deploy output without a `files` list is refused, so re-run `rush deploy`. The pnpm gate checks the pnpm that runs instead of `pnpmVersion` in rush.json: a Rush repo on pnpm 9 or 10 with a v9 lockfile works when pnpm 11.8 or a later 11.x is on PATH, older pnpm is refused with the reason, and a pnpm that exits 0 with no SBOM documents (pnpm 12.6.0 does) now fails with that cause. Output order no longer depends on the locale.
- The SBOM is now built from Rush's v9 workspace lockfile (`common/temp/pnpm-lock.yaml`) directly, with no pnpm process, so it works the same on repos installed with pnpm 10, 11 or 12 and needs no pnpm on PATH. Registry components carry `hashes` from the lockfile integrity, the dependency graph keeps every edge the lockfile records, and an optional package the deploy folder does not hold is left out with a note. Breaking: the fallback ladder is gone, along with the deploy-folder `pnpm sbom` and cdxgen attempts; the `sbom-rush:ladder-rung` property is removed and `sbom-rush:generator` is now `lockfile-v9`; `manifest.json` records `generator` instead of `rung`; pnpm no longer appears in `metadata.tools`; registry components no longer carry a `distribution` external reference unless the lockfile records a tarball URL. A lockfile other than v9, or a repo with subspaces enabled, is refused with the reason.

### Patches

- Security: update zod from 4.4.3 to 4.6.7. zod 4.4.3 is affected by GHSA-mrhx-c7xc-m3w5 (high): validating an oversized constrained collection can exhaust memory. Fixed in 4.6.6.

## 0.1.3
Wed, 09 Dec 2026 02:57:00 GMT

### Patches

- Exclude the sbom-rush test phase from build-cache restore: its Windows-quoting parity pin reads worktree-rush's tracked source, which Rush's cache cannot see. No package changes.
- Split the manifest publication cluster (atomic write, output ownership, merge, publication lock) out of run.ts into manifest.ts; the public surface is unchanged.

## 0.1.2
Sun, 22 Nov 2026 18:27:27 GMT

### Patches

- Publish from GitHub Actions through npm trusted publishing, with provenance. No code changes.

## 0.1.1
Sat, 21 Nov 2026 00:13:23 GMT

### Patches

- Prepare public npm metadata and configurable registry routing.
- Refuse symlink components of the implicit SBOM output directory before generation or publication; preserve explicitly selected output paths.
- Include the Apache-2.0 licence and JSF attribution with the vendored schemas.
- Bind workspace-fallback dependency versions and shipped-project splits to the selected deployment.
- Harden sbom-rush execution trust and deployment containment
- Validate NTIA completeness across nested components, reject empty supplier and author identities, and report malformed JSON document shapes without aborting.
- Bind generated SBOMs to complete deployed inventories and make lock, hash, scenario, and output publication collision-safe.

