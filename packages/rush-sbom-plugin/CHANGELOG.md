# Change Log - @butshouldwe/rush-sbom-plugin

This log was last generated on Wed, 30 Dec 2026 22:51:35 GMT and should not be manually modified.

## 0.4.2
Wed, 30 Dec 2026 22:51:35 GMT

### Patches

- Bump runtime dependencies (ajv 8.21.0, js-yaml 5.6.2).

## 0.4.1
Tue, 22 Dec 2026 02:57:34 GMT

### Patches

- Parse and Zod-validate each workspace `pnpm-lock.yaml` once per `runSbom` invocation instead of once per deploy scenario, sharing the `WorkspaceLockfile` and its memoized `dependencyPathsByKey` and snapshot edge graphs across scenarios; and replace `queue.shift()` and array-spread map inserts in `buildLockfileBom`, `unbound` and `generate` with cursor queues and in-place `.push()`.

## 0.4.0
Mon, 14 Dec 2026 19:40:54 GMT

### Minor changes

- Every component, the root included, now names its supplier, the NTIA minimum element no source recorded before: from the repo's settings in `common/config/rush-plugins/rush-sbom-plugin.json` (`workspaceSupplier`, and `suppliers` by exact name or `@scope/*`), else the deployed package.json `author`, else the owner of its `repository` on a known git host. A component none of these names is marked `sbom-rush:supplier-source` `unknown`, and every component records its source there. The root's supplier is also `metadata.supplier`. The NTIA report now checks the supplier on every component, as NTIA's data fields apply to each one, and counts those marked unknown.
- A registry package whose dependency pnpm resolved to a workspace project (a `link:` in its lockfile snapshot, as pnpm writes for a peer dependency) is now attested, with an edge to that project, instead of being refused as a local folder; a link on disk to a shipped project's folder is an edge to it. A scenario's `projectSettings` `dependenciesToExclude` (less any name `additionalDependenciesToInclude` puts back) now keeps the closure from following those dependencies of that project, as `rush deploy` does, and a `scenario:` note lists them, so a deploy whose scenario excludes a linked workspace project is attested instead of refused.

### Patches

- A deployed package whose own package.json gives its version with a leading `v` or `=` (such as `v30.4.4`) is now read as the version npm records for it (`30.4.4`), the way npm's normalize-package-data cleans it on publish, so it matches its store folder and lockfile entry instead of being refused. A refusal still names the version as the manifest declares it.

## 0.3.0
Sat, 12 Dec 2026 03:56:22 GMT

### Minor changes

- The SBOM now attests what the deploy output holds rather than the lockfile closure. Its components are the shipped projects and every package root in the deploy folder, each described from the lockfile (hashes, tarball URL, patch pedigree); a deployed package outside the closure, such as a version rush deploy copied from pnpm's hidden hoisting folder, is listed and marked with `sbom-rush:deploy-reach` (`hoist-replica`, `hoist-replica-dependency` or `outside-closure`), and a closure package the deploy does not hold is left out. Both are named, by class, in a `deploy:` note, so a deploy made with a default scenario is no longer refused for them. Dependency edges are the links the deploy has on disk, plus bundled packages and edges between shipped projects; a listed link that is not on disk gives no edge and is noted. Licences come from each deployed package.json and carry `acknowledgement: declared`. `metadata.lifecycles` is `post-build`. A deployed package the lockfile does not list is refused, naming each one. Breaking: `sbom-rush:generator` and the manifest `generator` are now `deploy-lockfile-v9`, and so is the exported `GENERATOR`; lockfile edges the deploy has no link for are no longer listed. `attestDeploy` and `DEPLOY_REACH_PROPERTY` are exported.
- A deploy scenario naming a project that rush.json does not list is reported as stale, instead of as missing deploy output. A bare `rush sbom` still fails for every scenario with no deploy output, and now ends by counting them and naming `rush sbom --scenario <name>` for a job that deploys one app. Those results carry `deployOutputMissing: true`, and the error is exported as `DeployOutputMissingError`.
- `rush sbom --json-file <file>` (and `sbom-rush validate --json-file <file>`) writes the run result to a new file as one JSON document, `{status, exitCode, data}`, where `data` is what `--json` prints, and prints `Result: <file>`. The file is published once and never replaces anything: an existing path is refused with exit 2 before the run starts, and a file that appears during the run is kept (exit 1). `--json` still prints the result on stdout.
- A package pnpm installs with a patch is described as patched: it keeps its purl, the registry tarball with its hashes moves to `pedigree.ancestors`, `pedigree.patches` records an `unofficial` patch, and `sbom-rush:pnpm-patch-hash` holds the lockfile patch hash. Before, a patched package carried the unpatched tarball hashes as its own. One name@version installed both patched and unpatched is refused.
- Repos with Rush subspaces are supported. Each deployment is described from the lockfile of the subspace its projects belong to (`common/temp/<subspace>/pnpm-lock.yaml`), and the SBOM records it as `sbom-rush:subspace`. A deployment that ships projects from more than one subspace, or a project whose `subspaceName` is not declared in `subspaces.json`, is refused with the reason. Before, any repo with subspaces enabled was refused.

### Patches

- A refused binding now says why each package is on one side only. Under the existing message, each unbound package is listed under its class with what changes it: an extension edge (a lockfile dependency the package's own package.json does not declare, as Rush's globalPackageExtensions adds; no deploy scenario setting changes it), a hoist replica (a version rush deploy copied from pnpm's hidden hoisting folder, or a dependency of one; "omitPnpmWorkaroundLinks": true in the scenario stops it and also changes what ships), or no known class. The note on optional packages left out names those that are optional peers declared only in peerDependenciesMeta. The README explains when a default deploy scenario is refused.
- The package now carries the notices Apache-2.0 asks of the vendored CycloneDX schemas. `schemas/NOTICE.md` repeats the source library's NOTICE, names the library release and commit the schemas came from, records each file's SHA-256, and says what changed; the JSF schema, whose comment no longer carries its author's contact address, now says so in the file. The README's License section names the Apache-2.0 files.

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

