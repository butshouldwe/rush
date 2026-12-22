# Change Log - @butshouldwe/rush-fallow-plugin

This log was last generated on Tue, 22 Dec 2026 12:11:06 GMT and should not be manually modified.

## 0.7.1
Tue, 22 Dec 2026 12:11:06 GMT

### Patches

- Multiplex pooled stall watches onto one shared asynchronous process-table monitor (`FA-1`), index project prefixes by longest path match and scope `realpathSync` and `package.json` reads to scanned projects (`FA-2`), and sync `projectFileBase` with `rush-sbom-plugin`'s `scenarioFileBase` `--<sha256-16>` disambiguation pinned by source-text evaluation (`FA-3`).

## 0.7.0
Mon, 21 Dec 2026 18:42:52 GMT

### Minor changes

- A run narrowed with --project now asks the root pass for dead code only (`fallow --only dead-code`), as --base already did: duplication and health are monorepo-wide and attributed to no project, so a narrowed report left them unattributed, and health's git-history sections were most of a cold narrowed run's time. The root pass still covers the whole repo, so exports and cycles are judged against every importer. A narrowed report now has no duplication or health sections and says so; run without --project for them.
- Add --timings to rush fallow-report: on stderr, how long each step of the scan took (git scope, engine check, config, root pass, project passes with the slowest by name, file list, rollup, report write), also when the scan fails. The --help test now checks every option the CLI parses, read from its own option table.

### Patches

- Declare --stall-timeout for rush fallow-report. The CLI has taken it since 0.6.0, but command-line.json did not declare it, so Rush refused `rush fallow-report --stall-timeout <s>` before the plugin ran and only the fallow-rush bin accepted it. A test now holds the options the CLI parses equal to the parameters command-line.json declares.
- Refuse a scoped run (--project, --changed-since or --base) onto a report folder recorded for a different project scope before the scan, not after it. The refusal used to come only when the reports were written, so the whole scan ran first and its result was thrown away; the check still runs again under the report lock before anything is written.
- Turn the root pass's test-files plugin on with one plain glob (`fileExists **/*`) instead of its brace-set entry patterns. On a large monorepo, fallow 3.57.0 spent most of the root pass evaluating those patterns as detection conditions; with the plain glob the root pass is about six times faster warm, with the same entry points and findings. `--base`, `--project` and `--changed-since` all run that root pass, so all of them get faster.
- A scoped run (--base or --project) runs its project passes, and --base's listing of the changed files, while the root pass runs instead of after it; none of them needs the root pass's result. A full or --changed-since run keeps the old order, so its root pass and pool never hold memory at once. The reports are unchanged. --timings prints its steps in the scan's order and marks the ones that ran alongside the root pass, and --base's listing is its own step, "changed files".

## 0.6.2
Thu, 17 Dec 2026 13:33:59 GMT

### Patches

- Pin fallow 3.58.0. In a blobless partial clone (`filter: blob:none`) on git older than 2.45, fallow now fetches the history its health analysis reads in one request instead of one per commit (fallow-rs/fallow#6319), so a full scan there no longer runs for hours. fallow 3.58.0 also changes some findings and adds diagnostics; see its release notes.

## 0.6.1
Mon, 14 Dec 2026 22:21:23 GMT

### Patches

- Keep the root pass's config at one path from run to run: common/temp/fallow-rush-config-<hash>/fallow-rush.json, where the hash comes from the file's bytes, and keep it after the run. fallow keys the base snapshot it saves for audit --base on the config's path, so the new folder each run made every --base run analyse the base again. A second --base run with the same tree, base and config now reuses the snapshot. An existing file with the same bytes is used as it is; otherwise the file is written beside it and renamed into place.

## 0.6.0
Mon, 14 Dec 2026 19:40:54 GMT

### Minor changes

- Under --base, run a project pass only in a project that holds a file the change touches: the commits since the merge base, staged and unstaged edits, untracked files, and both paths of a rename. A project pass reports dependency hygiene only, and fallow's audit reports those findings only when the change touches a file in that project, so the skipped passes had nothing to report. A change only to repo-wide files, such as the root fallow config or a lockfile, runs no project pass. The root pass still runs over the whole repository. Changed files no Rush project holds are listed on the console and in monorepo.md, and monorepo.json gains base.scope. Under --base, a degraded analysis that only an untouched project's pass would report, such as its missing node_modules, is no longer reported; a run without --base still reports it.
- Add --stall-timeout (default 120 s): a pooled Fallow run whose whole process tree makes no progress for that long, with no CPU used, no process started or exited, and none running or waiting on a device, is killed with its tree and started once more, and stderr names it. A second stall fails the scan with FALLOW_RUSH_TIMEOUT. A run that is slow but alive, in Fallow or in its git child, is left alone. 0 turns the watch off; it does nothing on Windows. A mitigation for a Fallow --base pass that deadlocks on macOS and otherwise waits out --pass-timeout.

### Patches

- List degraded project passes before the root pass on stderr, and say in the first line how many places are in project passes and how many in the root pass. A large repository's root pass carries dozens of notes on its own config on every run, so a project whose own analysis was degraded fell past the ten lines shown and was reported only in monorepo.md. The report and monorepo.json keep their order.

## 0.5.0
Sat, 12 Dec 2026 03:56:22 GMT

### Minor changes

- Add --json-file <file> to rush fallow-report. It writes the run result to a new file as one JSON document, {status, exitCode, data}, where data is the rollup --json prints, and prints "Result: <file>". An existing path or a missing folder is refused with exit 2 before the scan runs, the file is never overwritten, and a result that cannot be written exits 1 with RESULT_PUBLICATION_FAILED. A relative path resolves from the folder the command was typed in. The README no longer says --json output carries Rush's banner: Rush treats --json as --quiet.
- Report a degraded analysis. When Fallow says a pass ran degraded (a workspace_diagnostics entry with degrades_analysis, such as a project with no node_modules or a package.json or tsconfig.json it could not parse), the scan now warns on stderr, adds a "Degraded analysis" section to monorepo.md, and lists the entries under monorepo.degraded in the rollup, with repo-relative paths. Before, these were ignored, so findings from an uninstalled checkout read as trustworthy. Left out: the Rush root, which never has a node_modules; projects that declare no dependencies, for which pnpm creates none; and a shallow clone, which leaves only churn and hotspots incomplete, neither of which the report carries. The field is absent when nothing is degraded, and the exit code is unchanged.
- Treat test files as entry points of the root pass, so code that only tests import is no longer reported as unused. Fallow turns on a test runner's plugin only where a workspace's own package.json declares the runner; through a rig or a build tool such as Heft none does. The root pass now runs with a config the plugin writes under common/temp and removes afterwards: it extends the repository's fallow config and adds files named *.test.*, *.spec.*, *.e2e.*, *.e2e-spec.* or *.bench.*, and files under __tests__/, as entry points. Unused-file and unused-export counts change; on rushstack, unused-file findings fell from 1,700 to 664.

### Patches

- Pin fallow 3.57.0. Under --base, a change that edits a project's package.json, a version bump included, no longer reports the project's existing unlisted binaries as introduced, so --base --fail-on-findings no longer fails on them; an unlisted binary the change adds is still reported. The plugin now reads the dead-code report at schema_version 13. README: under --base, categories the plugin does not map take Fallow's own introduced flag, and the shell builtin ":" (reported as an unlisted binary) goes in ignoreBinaries until fallow-rs/fallow#6251 is fixed.
- README: under --base, categories the plugin does not map are counted as introduced or inherited by Fallow's own flag. In Fallow 3.55.0 that flag marks a project's existing unlisted binaries as introduced whenever the change edits its package.json, so --base --fail-on-findings is not yet a safe gate for such a change. Also notes that Fallow 3.55.0 reports the shell builtin ":" as an unlisted binary.
- On Linux, use the musl build of Fallow when the host's glibc is too old for the gnu build and the musl build is installed beside it. Before, the plugin took the first installed build, as Fallow's launcher does, and the scan failed on its first pass with "fallow produced no JSON". Each installed build is now verified and must answer `fallow --version` with the pinned version before any pass runs; a build that fails verification still stops the scan. When no build can run, FALLOW_RUSH_ENGINE_ERROR names each build, the glibc version the loader asked for, the host's glibc, and the musl package to install. The README's new "Old glibc" section says how to install it in a Rush autoinstaller.
- Show repository text as code in the Markdown reports. Finding details, project names and table values from the scanned repository are now code spans in monorepo.md and projects/*.md, and only the plugin's own words are text. Before, the text was escaped character by character, which keeps it inert in Markdown parsers, but GitHub's file view still turned a bare URL or email address into a link. The JSON reports are unchanged.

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

