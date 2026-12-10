# Change Log - @butshouldwe/sbom-rush

This log was last generated on Thu, 10 Dec 2026 04:43:09 GMT and should not be manually modified.

## 0.2.0
Thu, 10 Dec 2026 04:43:09 GMT

### Minor changes

- Scoped packages work end to end: one package identity (CycloneDX `group` plus `name`) is used throughout, and purls encode the scope as `%40scope` the way pnpm does, so `@scope/app` deployments no longer fail rung 2. Breaking: purls and bom-refs of scoped packages change. The deploy inventory now comes from package roots: those in `extractor-metadata.json` `files` plus those found on disk without following links. A `package.json` that is another package's content (test fixtures, docs) no longer counts, while bundled dependencies and everything in the pnpm store still do; deploy output without a `files` list is refused, so re-run `rush deploy`. The pnpm gate checks the pnpm that runs instead of `pnpmVersion` in rush.json: a Rush repo on pnpm 9 or 10 with a v9 lockfile works when pnpm 11.8 or a later 11.x is on PATH, older pnpm is refused with the reason, and a pnpm that exits 0 with no SBOM documents (pnpm 12.6.0 does) now fails with that cause. Output order no longer depends on the locale.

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

