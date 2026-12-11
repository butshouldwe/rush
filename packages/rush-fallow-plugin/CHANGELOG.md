# Change Log - @butshouldwe/rush-fallow-plugin

This log was last generated on Fri, 11 Dec 2026 16:09:00 GMT and should not be manually modified.

## 0.4.1
Fri, 11 Dec 2026 16:09:00 GMT

### Patches

- Kill a pass that runs past --pass-timeout, or past the output cap, together with the processes it started. Before, only fallow died, so a stalled `git worktree add` building a --base snapshot kept running after the scan reported FALLOW_RUSH_TIMEOUT.

## 0.4.0
Fri, 11 Dec 2026 04:25:30 GMT

### Minor changes

- Add `--base <ref>`: report, and with `--fail-on-findings` gate on, only the findings a change introduces since the merge base of `<ref>` and HEAD, through `fallow audit`. Findings the merge base already has are counted as `inherited` in `monorepo.accounting` and not listed. A `--base` with no merge base, or an audit that skipped its base snapshot, exits 2 and writes no report. Findings and projects are now sorted in code-unit order, so report order no longer depends on the locale.

### Patches

- `@rushstack/node-core-library` is no longer a runtime dependency. A failing command throws the plugin's own `AlreadyReportedError`, which Rush recognizes by the same type UUID, so exit codes are unchanged.
- Pin fallow 3.55.0. A --base run could stop with "could not create a temporary worktree" when two project passes registered their base snapshots at the same moment; 3.55.0 registers one snapshot at a time per repository. The plugin now reads the dead-code report at schema_version 12.

## 0.3.0
Thu, 10 Dec 2026 20:58:09 GMT

### Minor changes

- Fail closed instead of reporting zero findings, and account for every finding Fallow counts. Breaking: a run whose Fallow config is invalid, or whose Fallow output is an error, the wrong kind of report, a report at a schema version this build does not read, or comes with an exit code other than 0 or 1, now exits 1 with FALLOW_RUSH_ENGINE_ERROR (it used to exit 0 with 0 findings). A --changed-since ref that Fallow could not apply (unknown ref, shallow clone) now exits 2 with FALLOW_RUSH_REF_NOT_APPLIED and writes no report (it used to label a whole-repository scan with the ref). Unused devDependencies and optionalDependencies are now reported (unused-dev-dependency, unused-optional-dependency), so totals can grow. Each pass must account for Fallow's own total_issues (mapped, unsupported, or excluded, recorded in the new monorepo.accounting); a mismatch exits 1 with FALLOW_RUSH_ACCOUNTING_MISMATCH. The category list now comes from the pinned Fallow's issue-registry.json. The per-project pass is restricted to dependency categories and keeps only findings the root config would see: the project's own package.json, and import sites in files the root pass discovers, so root ignorePatterns now apply and nested fixture manifests no longer produce findings. Unlisted dependencies are attributed to their first import site instead of the project folder.
- Pooled scan: verify Fallow's native binary once per scan with Fallow's own verifier (a binary that fails is never run), then run the per-project passes in a bounded pool (--concurrency, parsed like Rush's --parallelism; default RUSH_PARALLELISM, else the core count) with one thread and no incremental cache each, so projects no longer get a .fallow/ directory. Every Fallow run has a deadline (--pass-timeout, default 600 s); a run past it is killed and the scan fails with FALLOW_RUSH_TIMEOUT (exit 1). Reports are byte-identical to the serial path, which stays available as the library's scan(); the CLI runs the new scanPooled().
- Commands now run in-process through Rush's `globalPlugin` API, which needs Rush 5.172.0 or later. Parameter values are passed to the plugin as an argument array and never through a shell. The plugin no longer has to live in an autoinstaller named `rush-plugins`.
- Renamed from `@butshouldwe/fallow-rush` to `@butshouldwe/rush-fallow-plugin`, following Rush's `rush-*-plugin` naming. The plugin name is now `rush-fallow-plugin`.

### Patches

- Security: update zod from 4.4.3 to 4.6.7. zod 4.4.3 is affected by GHSA-mrhx-c7xc-m3w5 (high): validating an oversized constrained collection can exhaust memory. Fixed in 4.6.6.

## 0.2.0
Wed, 09 Dec 2026 02:35:44 GMT

### Minor changes

- Rename the scan command from `rush fallow` to `rush fallow-report`, so the plugin loads in repos that already define a `fallow` command (Rush refuses duplicate command names). `rush fallow-mcp` keeps its name. Breaking: update any script or CI step that runs `rush fallow`. The README now explains how the pinned Fallow 3.6.0 relates to projects that pin Fallow 2.x, and records that 3.6.0 drops plugin entry points in large monorepos.
- Pin Fallow 3.54.0 (was 3.6.0). 3.6.0 drops plugin entry points in repos with about 200 or more workspaces and then reports reachable files as unused, with no warning; 3.54.0 does not. Finding categories that Fallow reports and the plugin does not map are now read from Fallow's own summary, so categories added after the plugin was written (3.54.0 has nine, such as package_cycles and unlisted_binaries) appear under monorepo.unsupported instead of disappearing. A `--fail-on-findings` gate can now fail on them. Fallow 3.34.0 and later read a single `*` in a config glob as one path segment, so check root config globs that need to reach subfolders (use `**`).

## 0.1.2
Sun, 22 Nov 2026 18:27:27 GMT

### Patches

- Publish from GitHub Actions through npm trusted publishing, with provenance. No code changes.

## 0.1.1
Sat, 21 Nov 2026 00:13:23 GMT

### Patches

- Prepare public npm metadata and configurable registry routing.
- Refuse symlink components in the default fallow report directory before scanning or writing, and use the validated normalized path for every write; preserve explicitly selected output paths.
- Render repository text literally in Markdown reports. Preserve exact code text when table syntax permits it.
- Harden report integrity with safe writes, ownership and containment guards, serialized output, safe rendering, collision checks, and complete Fallow findings gating.

