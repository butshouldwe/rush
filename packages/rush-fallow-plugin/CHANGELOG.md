# Change Log - @butshouldwe/rush-fallow-plugin

This log was last generated on Wed, 09 Dec 2026 02:35:44 GMT and should not be manually modified.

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

