# @butshouldwe/rush-fallow-plugin

Formerly `@butshouldwe/fallow-rush`. The `fallow-rush` binary and the `rush fallow-report` and `rush fallow-mcp` commands keep their names.

A [Rush](https://rushjs.io) plugin that runs [Fallow](https://www.npmjs.com/package/fallow)
codebase intelligence across a Rush monorepo with **per-project attribution**.
Adds the `rush fallow-report` and `rush fallow-mcp` custom commands.

The plugin is integration, not analysis: Fallow is the engine (pinned as a
dependency, currently 4.1.0 - its bins are resolved from the plugin's own
node_modules, never PATH), Rush's `rush.json` is the source of truth for what
a "project" is, and the plugin's job is making findings land on the right
project.

## Install

Add the plugin to an autoinstaller (any name; the examples here use
`rush-plugins`), register it in `common/config/rush/rush-plugins.json`, then
run `rush update-autoinstaller --name rush-plugins` and one `rush update`:

```json
{
  "packageName": "@butshouldwe/rush-fallow-plugin",
  "pluginName": "rush-fallow-plugin",
  "autoinstallerName": "rush-plugins"
}
```

Both commands are Rush `globalPlugin` commands. Rush loads the plugin's entry
point (`dist/plugin.cjs`) only when `rush fallow-report` or `rush fallow-mcp`
runs, and the command runs inside the Rush process rather than in a shell
that Rush starts: Rush hands the parameter values to the plugin as an argument
array. Every other `rush` command leaves the plugin unloaded.

### Old glibc

On Linux, pnpm installs the one Fallow build that matches the host's C
library: `@fallow-cli/linux-<arch>-gnu` on a glibc host. A host whose glibc is
older than that build needs cannot load it. The
musl build is statically linked and runs on any glibc, so install it beside
the gnu build: in the autoinstaller's folder
(`common/autoinstallers/rush-plugins/`), add a `pnpm-workspace.yaml` with

```yaml
supportedArchitectures:
  libc:
    - current
    - musl
```

then run `rush update-autoinstaller --name rush-plugins`. Rush runs the
autoinstaller's `pnpm install` in that folder, so pnpm reads the setting
there ([pnpm: supportedArchitectures](https://pnpm.io/settings/dependency-resolution)).

Before every scan the plugin asks each installed build for `fallow --version`,
in the order Fallow's own launcher uses (gnu, then musl), and runs the first
that verifies and answers with the pinned version. When it passes one over it
says so on stderr (`fallow-rush: using @fallow-cli/linux-x64-musl: …`).
Fallow's launcher takes the first build installed, so what goes through it
still picks the gnu build: the `fallow` bin, `rush fallow-mcp` (Fallow's
`fallow-mcp` shim runs the same launcher) and the library's serial `scan()`. If
no installed build can run, the scan fails with `FALLOW_RUSH_ENGINE_ERROR`,
naming each build, the glibc version the loader asked for and the host's own.

## Use

```bash
rush fallow-report                          # full two-pass scan, reports written
rush fallow-report --project web-app        # narrow to named project(s)
rush fallow-report --changed-since main     # PR mode: only files changed since ref
rush fallow-report --fail-on-findings       # CI gate: exit 3 when findings exist
rush fallow-report --base origin/main --fail-on-findings  # CI gate on what the change introduces
rush fallow-report --json                   # rollup JSON on stdout
rush fallow-report --fail-on-findings --json-file fallow-result.json  # the result as data, in a new file
rush fallow-report --out reports/fallow     # override report dir (default common/temp/fallow-rush)
rush fallow-report --concurrency 50%        # project passes at once (default: RUSH_PARALLELISM, else all cores)
rush fallow-report --pass-timeout 120       # seconds per Fallow run before it is killed (default 600)
rush fallow-report --stall-timeout 60       # seconds a run may sit idle before it is killed and run again (default 120, 0 = off)
rush fallow-report --base origin/main --timings  # how long each step took, on stderr (also when the scan fails)
```

Run it from any folder in the repository: the scan, the default report
directory and a relative `--out` all resolve from the repository root that
Rush found, so a run from `projects/web-app` writes the same report to the
same place as a run from the root. A relative `--json-file` is the exception
(see below).

### The result file (`--json-file`)

`--json-file <file>` writes the run result to a new file as one JSON document:

```json
{ "status": "failure", "exitCode": 3, "data": { "monorepo": { "totalFindings": 5 }, "projects": [] } }
```

`status` is `success` for exit 0 and `failure` otherwise, `exitCode` uses the
codes below, and `data` is the rollup `--json` prints (the same document as
`<report-dir>/monorepo.json`). When the run stops before it has a rollup (a
usage error, a scan that fails with one of the codes below), `data` is `null`
and `error` says why, with the code first. The command prints
`Result: <file>`, except under `--json`, where stdout stays one JSON document.

Use it for a CI step that keeps the human summary in its log. Rush reads
`--json` as `--quiet`, so `rush fallow-report --json` prints the rollup alone;
without it, Rush prints its startup banner on stdout and the plugin prints its
summary there. The file holds the machine result on its own either way.

- A relative path resolves from the folder you ran the command in, as
  `rush sbom --json-file` does. `--out` resolves from the repository root
  instead.
- The file must be new. An existing path (a file, a folder, a link, even a
  dangling link) is refused with exit 2 before anything runs. A file that
  appears there while the scan works is kept, and the run exits 1 with
  `RESULT_PUBLICATION_FAILED`.
- It is written beside its final name, fsynced, and linked into place, so a
  reader sees all of it or none of it. Its mode follows your umask.

### Command names (why not `rush fallow`)

Until 0.2.0 the scan command was `rush fallow`. Rush refuses to load a repo
whose command-line definitions declare one name twice, and a repo that already
runs Fallow per project tends to have a phased command called `fallow` of its
own (the first adopter, a 350-project monorepo, does). The plugin can't win
that collision without making the consumer rename their command, so it takes
the descriptive name instead. `fallow-report` says what it does: it writes a
report and changes no code.

`rush fallow-mcp` keeps its name. It is only a Rush command name. It does not
put a `fallow-mcp` binary on anyone's `PATH`, so a consumer whose agent
configs already run `fallow-mcp` from `PATH` (often from a project-level
`fallow` devDependency) keeps running that binary. The two can be different
Fallow versions. To get the plugin's pinned server, exec the autoinstaller bin
as shown in [HERMES-WIRING.md](./HERMES-WIRING.md).

### Living beside a repo that pins another Fallow

The plugin's Fallow is resolved from the plugin's own `node_modules` in its
autoinstaller, never from `PATH` or from a project. A repo
whose projects pin `fallow@^2` keeps running 2.x in its own scripts, and
`rush fallow-report` runs the plugin's 4.1.0. Nothing is shared and neither
install changes the other. The two engines do read the same repository
config, and they don't read it the same way:

- **Fallow 4.x config validation.** Fallow 4.0+ rejects unknown or legacy 3.x
  rule and duplication-mode names in `.fallowrc.json` (for example plural
  `test-only-exports` instead of `test-only-export`, or `duplication.mode: "strict"`)
  with exit 2 instead of ignoring them; `rush fallow-report` surfaces that
  failure with Fallow's migration hint (`fallow migrate v4 --write`).
- **Counts aren't comparable.** Different engine versions report different
  totals on the same tree, so don't diff a 2.x baseline against a
  `fallow-report` rollup.
- **Globs.** From Fallow 3.34.0 a single `*` in a config glob stays within
  one path segment; before that (all of 2.x) it crosses `/`. A root
  `.fallowrc.json` written for 2.x can match fewer files under the plugin's
  pinned version: `scripts/*.mjs` no longer reaches `scripts/nested/run.mjs`. Writing
  `**` wherever a glob must reach a subfolder is correct under every version.
  Earlier releases of this plugin pinned 3.6.0, which still had the 2.x
  behavior.
- **Large monorepos: why the pin is 3.42.0 or later.** In a repo with 200 or more
  workspaces, Fallow before 3.42.0 can fail to compile its plugin entry globs
  (`error building NFA` on stderr) and then report test files, pages and
  config files as unused
  ([fallow-rs/fallow#4387](https://github.com/fallow-rs/fallow/pull/4387)).
  3.6.0, which earlier releases of this plugin pinned, was affected and said
  nothing. A consumer whose own projects pin an older Fallow still is.
  Measured (Steve Dalonzo / Apple-silicon Mac / 2026-12-07, 3.54.0 column
  2026-12-08 / a synthetic repo with six framework plugins per workspace and
  one plugin-only entry file per plugin, `fallow dead-code --format json`):

  | Workspaces | 3.6.0 unused files | 3.41.0 unused files | 3.54.0 unused files |
  | --- | --- | --- | --- |
  | 5 | 0 | 0 | 0 |
  | 150 | 750, no warning | 750, `error building NFA` | 0 |
  | 220 | 1,100, no warning | 1,100, `error building NFA` | 0 |

  Every file in the synthetic repo is reachable, so any nonzero count is
  false. The threshold depends on how many plugin globs each workspace adds,
  so it can sit below 200.
- **`--base` in parallel: why the pin is 3.55.0 or later.** Each project pass
  of an introduced-only run builds its base snapshot with `git worktree add`,
  and the passes run in parallel. Git registers a worktree in steps and reads the
  other registrations without a lock. In Fallow before 3.55.0, a pass that
  read another pass's registration halfway through failed with "could not
  create a temporary worktree", and the run stopped with no report. 3.55.0
  registers one snapshot at a time per repository
  ([fallow-rs/fallow#5902](https://github.com/fallow-rs/fallow/pull/5902)).
  The failure needs two registrations at the same moment, so it shows up as
  an occasional failure, most often on a slow or busy machine.

Reports: `monorepo.{json,md}` plus `projects/<name>.{json,md}` - findings
attributed to Rush projects, with Rush plumbing (`common/*`: generated
scripts, autoinstallers, the temp workspace) excluded from project rollups and
reported separately. Scoped names flatten to one path segment
(`@scope/pkg` → `projects/@scope__pkg.json`), and each run rebuilds
`projects/` from scratch so stale files never sit beside fresh ones - guarded
so it never happens silently (see below).

Semantics worth knowing:

- **Fail closed**: a run either reports what Fallow found or fails with a
  stable code; it never reports zero findings because Fallow could not run.
  Every Fallow response must be a JSON report of the expected kind, at the
  schema version this build reads, with exit code 0 or 1. Fallow's error
  document (an invalid `.fallowrc.json`, say) is
  `FALLOW_RUSH_ENGINE_ERROR`, exit 1, with Fallow's message. A
  `--changed-since` ref that Fallow could not apply (unknown ref, shallow
  clone) is `FALLOW_RUSH_REF_NOT_APPLIED`, exit 2: Fallow analysed the whole
  repository instead, so no report is written rather than one labelled with a
  scope it does not have. A `--base` ref with no merge base with HEAD, or
  an audit that skipped its base snapshot, is the same code and exit (see
  [Introduced-only gate](#introduced-only-gate---base)). Both hold with or
  without `--fail-on-findings`.
- **Accounting**: every finding Fallow counts in a pass's `total_findings` is
  mapped to a finding, listed under `monorepo.unsupported`, or excluded with a
  count; with `--base`, a finding the merge base already had is counted as
  inherited. `monorepo.accounting` records the numbers per pass
  (`mapped + unsupported + excluded + inherited = total`; `inherited` is 0
  without `--base`), and a pass whose categories do not add up to Fallow's
  total fails with
  `FALLOW_RUSH_ACCOUNTING_MISMATCH` (exit 1). The rule list comes from the
  pinned Fallow's own `rule-registry.json`, so an unmapped rule Fallow reports
  shows up as unsupported (for example `package-cycle` or `low-signal-test`).
  Unused `devDependencies` and `optionalDependencies` are mapped
  (`unused-dev-dependency`, `unused-optional-dependency`).
- **Degraded analysis**: when Fallow reports that a pass ran degraded (a
  `workspace_diagnostics` entry with `degrades_analysis: true`, such as a
  project with no `node_modules`, or a `package.json` or `tsconfig.json` it
  could not parse), the scan says so on stderr, before anything else it
  prints: how many places, split into project passes and the root pass, then
  the first ten with project passes first, then a count. The root pass's
  entries are usually notes on the repository's own config, which a large
  repository carries on every run, so a project whose analysis is degraded is
  never listed after them. The scan lists every one under `monorepo.degraded`
  and in `monorepo.md`, with
  Fallow's own message on what it leaves incomplete. Paths are repo-relative.
  Three cases are left out: the Rush root, which never has a `node_modules`; a
  project whose `package.json` declares no dependencies, for which pnpm creates
  none; and a shallow clone, which leaves only churn and hotspots incomplete,
  and the report has neither (on one commit, a full and a shallow clone give
  the same findings, duplication and health summary). The field is absent when
  nothing is degraded, and the exit code is unchanged.
- **Counting**: `monorepo.totalFindings`/`byType` count *distinct problems* -
  a cross-package cycle appears in every involved project's rollup but counts
  once at the monorepo level.
- **Repository text in the Markdown reports**: project names, export and
  package names, import specifiers and paths from the scanned code appear in
  the `.md` reports as code spans; only the plugin's own words are text.
  Escaping is not enough on its own: GitHub's file view turns a bare URL or
  email address in text into a link even when every character is escaped, and
  it leaves code spans alone. The JSON reports keep each value as Fallow gave
  it.
- **`--project` narrows** the project rollups, the aggregate counts, and the
  `--fail-on-findings` gate. The root pass still scans the whole repo, so
  exports and cycles are judged against every importer, but for dead code
  only: duplication and health are monorepo-wide and attributed to no project,
  so a narrowed run leaves them out (as `--base` does). Run without
  `--project` for those. The rollup records the narrowing in
  `projectsFilter`, so a partial view is always labeled.
- **Clobber guard (closes [issue #5](https://github.com/butshouldwe/rush/issues/5))**:
  a scoped run (`--project` and/or `--changed-since`) that would land on top
  of a report recorded for a *different* `--project` scope refuses (exit 2)
  instead of silently dropping the other scope's project files when
  `projects/` is rebuilt. Full (unscoped) runs always bypass this scope check -
  a full snapshot supersedes anything that was there before. Escape hatches:
  pass `--out <fresh-dir>` for this run, or delete the existing report
  directory if you mean to replace it. `writeReports` also refuses to delete a non-empty
  `projects/` directory unless the adjacent `monorepo.json` is a regular file
  with a valid fallow-rush ownership record - it will never recursively delete
  files this plugin didn't write.
- **`--out`** (default `common/temp/fallow-rush`; `--report` is a deprecated
  alias, kept for one release - passing both errors). All report files are
  written atomically through exclusive, unpredictable temp files (temp +
  rename), while a report-directory lock serializes writers; Rush also holds
  its repository lock for `rush fallow-report`.
- **Default path safety**: without `--out` or `--report`, a symlink at the
  Rush root, `common`, `common/temp`, or `common/temp/fallow-rush` refuses
  with exit 1 before scanning or writing. This includes dangling links and
  links inside the root. Explicit output paths remain caller-selected.
  `writeReports` applies the same check to a conventional default path unless
  `explicitOut` is true; other API destinations remain caller-selected.
  This protects against checkout content, not concurrent directory swaps.
- **Ordering**: projects, findings and unsupported categories are sorted by
  code unit (the default order of `Array.prototype.sort`), never by the
  process locale, so the same scan writes the same report on every machine.
- **Machine consumption**: `rush fallow-report --json` prints the rollup alone
  on stdout, because Rush reads `--json` as `--quiet` and leaves out its
  banner. `--json-file` (above) keeps the summary in the log and the result
  in a file; `<report-dir>/monorepo.json` holds the same rollup.
- **Scale**: Fallow's native binary is verified once per scan, with Fallow's
  own verifier (Ed25519, ML-DSA-65 and SHA-256, or a SHA-256 against its
  cached verdict), before any pass runs; a
  binary that fails is never run (`FALLOW_RUSH_ENGINE_ERROR`). It must then
  answer `fallow --version` with the pinned version; on Linux, a build that
  cannot load is passed over for the next installed one (see "Old glibc").
  In a full or `--changed-since` run the root pass
  then runs alone, and the per-project passes run after it in a bounded pool,
  so the two never hold memory at once. A scoped run (`--base` or
  `--project`) usually has few project passes, and none needs the root pass's result:
  they run while it does, and so does `--base`'s listing of the changed files
  (`--timings` marks those steps "alongside the root pass"). The pool is
  bounded by `--concurrency` (parsed like Rush's `--parallelism`: an integer,
  `50%`, or `max`; default `RUSH_PARALLELISM`, else the core count, less one
  on Windows), and each project pass runs with one thread and no incremental
  cache, so projects no
  longer get a `.fallow/` directory (the root pass still writes one at the
  repository root). Every Fallow run has a deadline (`--pass-timeout`,
  default 600 s); a run past it is killed together with the processes it
  started, such as the `git worktree add` that builds a `--base` snapshot,
  and the scan fails with `FALLOW_RUSH_TIMEOUT`. Reports are byte-identical to the serial path: the
  library's `scan()` is that serial reference, `scanPooled()` is what the CLI
  runs, and a test compares the two on real Fallow output.
  `bench/pooled-scan.mjs` reproduces the timing on a generated repo.
- **Stalled runs** are killed sooner and started once more. A Fallow run can
  deadlock: on macOS, Fallow 3.57.0 `--base` passes have been caught with
  every thread blocked, beside an idle `git cat-file --batch` child, using no
  CPU until the deadline. A run counts as stalled when, for all of
  `--stall-timeout` (default 120 s), no process in its tree (Fallow and every
  process it started) used CPU, started or exited, and none was running or
  waiting on a device. A pass that is slow but alive does one of these, in
  Fallow or in its `git` child. One idle wait is not a stall: Fallow opens
  `fallow-worktrees.lock`, in the repository's git directory, and waits to
  lock it each time it adds or removes a `--base` worktree, so a pass can
  queue behind the others. A pass with that file open is never judged
  stalled; `--pass-timeout` still bounds it. A stalled pass is killed with
  its tree and started again, and stderr says which; a second stall fails
  the scan with
  `FALLOW_RUSH_TIMEOUT`. This is a mitigation, not a fix: the deadlock is in
  Fallow. The watch reads the process table with `ps`, and open files from
  `/proc` on Linux and with `lsof` elsewhere, so it does nothing on Windows,
  or when either cannot be read; `--stall-timeout 0` turns it off. On
  Linux `ps` counts CPU time in whole seconds, so a run there must use less
  than a second of CPU across the window to count as stalled.

## Exit codes

Shared with `@butshouldwe/rush-sbom-plugin` - both tools use one family vocabulary:

| Exit | Meaning |
|---|---|
| `0` | ok |
| `1` | runtime failure: Fallow failed or returned no usable result, a pass ran past `--pass-timeout` or stalled twice, a pass's findings do not add up to Fallow's total, the scan or report write failed, or the `--json-file` result could not be written (`RESULT_PUBLICATION_FAILED`, whatever the run's own code was) |
| `2` | usage/config error (bad flags or `RUSH_PARALLELISM`, outside a Rush repo, `--out`+`--report` both given, `--base`+`--changed-since` both given, scope-clobber refusal, a `--json-file` path that exists or whose folder does not), or Fallow could not apply `--changed-since` or `--base` |
| `3` | gate tripped - `--fail-on-findings` found attributed findings (with `--base`: introduced ones) or nonempty unsupported categories |

Scan failures print a stable code before the message
(`fallow-rush: FALLOW_RUSH_ENGINE_ERROR: …`); library callers of `scan()` and `scanPooled()` get
a `FallowRushError` with `code` and `exitCode`:

| Code | Exit | Meaning | Next step |
|---|---|---|---|
| `FALLOW_RUSH_ENGINE_ERROR` | 1 | Fallow's binary is missing or failed verification, or Fallow failed, printed no JSON, exited with a code other than 0 or 1, or returned the wrong kind of report or an unknown schema version | Read Fallow's message; fix the config it names, or reinstall so the installed Fallow is the pinned, verified one |
| `FALLOW_RUSH_REF_NOT_APPLIED` | 2 | Fallow ignored `--changed-since`; or `--base` has no merge base with HEAD, or Fallow skipped its base snapshot | Fetch the ref (CI: full history), or drop the flag |
| `FALLOW_RUSH_ACCOUNTING_MISMATCH` | 1 | A pass's categories do not add up to Fallow's total | The installed Fallow does not match the pin; reinstall the autoinstaller |
| `FALLOW_RUSH_TIMEOUT` | 1 | A Fallow run took longer than `--pass-timeout`, or stalled twice under `--stall-timeout`, and was killed | Raise `--pass-timeout`, or `--stall-timeout`; the message names the run and directory |

## The two-pass model (why not just run fallow once?)

Verified against a real Rush fixture:

- **Root pass** (fallow at the repo root): the only pass that can judge
  reachability - unused exports ("does *anything in the monorepo* import
  this?"), unused files, cross-package import cycles. Fallow discovers Rush
  workspaces natively.
- **Per-project pass** (`fallow dead-code --only-rules
  unused-deps,misplaced-deps,unlisted-dependency,unlisted-binary --report-only`
  in each project): package.json dependency hygiene
  (unused, unlisted, dev-in-prod dependencies), which a root run doesn't
  compute when the root has no `package.json` (the Rush layout). It is
  restricted to those categories because a lone project can't see its
  consumers; reachability is the root pass's job.

**Test files are entry points of the root pass.** Fallow turns a plugin on
per workspace, from that workspace's own `package.json`. Where the test
runner comes through a rig or a build tool (Heft is the usual case in a Rush
repo), no workspace declares it, so fallow alone reads every test file as
unused, along with every helper only tests import. The root pass therefore
runs with a config the plugin writes to
`common/temp/fallow-rush-config-<hash>/fallow-rush.json`, where `<hash>` comes
from the file's bytes. The file is kept, so every run with the same config
uses the same path. That matters under `--base`: fallow keys the base snapshot
it saves on the config's path as well as its content, so a new path on each
run would make every run analyse the base again. It extends the repository's own fallow config, so that config's
settings and `framework` plugins still apply, and adds one inline plugin,
`rush-fallow-test-files`, whose entry points (role `test`) are the files
named `*.test.*`, `*.spec.*`, `*.e2e.*`, `*.e2e-spec.*` or `*.bench.*`, and
the files under `__tests__/`. Folders named `test/` or `tests/` are not entry
points, because they also hold fixtures and data that nothing imports. On a
shallow clone of rushstack (196 projects, Fallow 3.55.0, no install), the
plugin's unused-file findings fell from 1,700 to 664, and none of the 664
matches those patterns. The project passes are unchanged: with and without
the test entries they report the same findings in all 196 projects.

Fallow 4.1.0 resolves root `.fallowrc.json` `ignorePatterns` relative to the
config directory even when run from a project folder. The plugin additionally
keeps a project-pass finding only where the root pass would see it: declared in
the project's own `package.json` (not a nested one, such as a test fixture's),
or imported from a file the root pass discovers (`fallow project info --files`
at the root, run only when a project pass reports an import site). The rest is
excluded and counted in `monorepo.accounting.projectPasses.excluded`.

Recommended root config for a Rush repo (`.fallowrc.json`):

```jsonc
{
  "includeEntryExports": true,        // library entry exports are analyzable -
                                      // fallow sees their in-repo consumers
  "ignoreExports": [                  // app entries are your public surface
    { "file": "apps/*/src/index.*", "exports": ["*"] }
  ]
}
```

## PR feedback

`--changed-since <ref>` is passed straight through to Fallow's changed-mode
(v1). Fallow's own sticky-comment CI surface (`fallow ci post-pr-comment` and
friends) is configuration passthrough - nothing is reimplemented here;
platform specifics are your CI's concern. A Rush-native change-detection
adapter (Rush's changed-projects analysis feeding the scan set) is a
documented seam with a stub in `src/changeDetection.ts`, deliberately not
implemented against a synthetic fixture.

## Introduced-only gate (`--base`)

On a repository with a backlog of findings, `--fail-on-findings` is red on
every change, so it cannot gate one. `--base <ref>` reports, and gates on,
only the findings the change introduces:

```bash
rush fallow-report --base origin/main --fail-on-findings
```

- **Merge base, not the ref's tip.** The plugin runs
  `git merge-base <ref> HEAD` and compares with that commit, so a fix that
  lands on the base branch after this branch forked is not read as this
  change's regression. Every pass is then
  `fallow audit --base <merge-base> --gate new-only --only-analyses ... --report-only`:
  the root pass for dead code and architecture, each project pass for dead
  code, of which only the dependency rules are kept, as without `--base`.
- **The change** is everything between the merge base and the working tree,
  uncommitted and untracked files included.
- **Project passes run only where the change is.** A project pass reports
  dependency hygiene, and Fallow's audit reports those findings only when the
  change touches a file in that project: the manifest that declares a
  dependency, or a file that uses an unlisted one. So a project whose folder
  holds no changed file has nothing to report. The plugin lists the
  changed files with git (the commits since the merge base, the working tree
  against HEAD, untracked files, and both paths of a rename) and runs a
  project pass only in the projects that hold one. The root pass still runs
  over the whole repository, and reports the unused files and exports that a
  change elsewhere (the root Fallow config, say) can cause; a change only to
  repo-wide files runs no project pass. A changed file in no project's
  folder, Rush plumbing under `common/` included, is listed on the console and in
  `monorepo.md`, and the root pass checks it. `base.scope` in the rollup
  records the projects that had a pass and those files. An untouched
  project's degraded analysis (a missing `node_modules`, say) is not
  reported in this mode, because nothing in it is analysed; a run without
  `--base` reports it.
- **Inherited findings are counted, not listed**: per pass under
  `monorepo.accounting.*.inherited`, and on the summary line, which names the
  merge base. `--gate new-only` is passed explicitly, so a repository config
  that sets `audit.gate: "all"` cannot turn the gate back into "every
  finding".
- **Fail closed**: exit 2 (`FALLOW_RUSH_REF_NOT_APPLIED`), with no report
  written, when git finds no merge base (an unknown ref, or a shallow clone
  without the fork point: fetch full history) or Fallow skipped its base
  snapshot. Exit 1 when an audit compared against another commit, an entry
  has no `introduced` flag, or Fallow's own introduced and inherited counts
  disagree with its entries.
- **Limits**: a dependency finding is reported only for a project whose
  `package.json` the change touches, so a dependency that a source-only
  change leaves unused is caught when its manifest next changes, or by a full
  run. Duplication and health are not computed in this mode. `--base` cannot
  be combined with `--changed-since`.
- **Categories the plugin does not map take Fallow's own flag.** Each entry in
  `monorepo.unsupported` is counted as introduced or inherited by its
  `introduced` field, as Fallow sets it. That is one reason the pin is 3.57.0
  or later: before it, the field was wrong for unlisted binaries in a package
  below the repository root, which every Rush project is. A change that
  edited a project's `package.json`, a version bump included, then failed
  `--base --fail-on-findings` on unlisted binaries the project already had
  ([fallow-rs/fallow#6113](https://github.com/fallow-rs/fallow/issues/6113)).
  Fallow also reports the shell builtin `:` as an unlisted binary
  ([fallow-rs/fallow#6251](https://github.com/fallow-rs/fallow/issues/6251));
  until that is fixed, add it to `ignoreBinaries` in the Fallow config.

## MCP (agents get repo-truth nearly free)

`fallow-rush mcp` (and `rush fallow-mcp` for interactive smoke tests) is a
thin exec passthrough to Fallow's **bundled** MCP server - no wrapping, no
re-serving. `rush fallow-mcp` starts the server at the repository root from
any folder; the bin starts it in its own working directory. For agent
configs, exec the autoinstaller bin directly; Rush's stdout banner breaks MCP
framing through `rush fallow-mcp`. The verified
`mcpServers` snippet lives in [HERMES-WIRING.md](./HERMES-WIRING.md)
(paste-only; this plugin never writes to any agent's configuration).

## Deliberately not exposed

`fallow fix` / auto-remediation. This plugin reports; humans and their agents
decide what to delete.

## Requirements

Rush 5.172.0 or later. On older Rush every `rush` command in the repo fails
with `commandKind must be equal to one of the allowed values`, so upgrade Rush
before the plugin.

Node ≥ 22 · a Rush repository (any package manager - the scan doesn't touch
installs; git required for `--changed-since` and `--base`).

In a blobless partial clone (`filter: blob:none`, common in CI) on git older
than 2.45, Fallow before 3.58.0 fetched the history its health analysis reads
one commit at a time, so a full scan of a large repository could run for
hours. Fallow 3.58.0 fetches it in one request
([fallow-rs/fallow#6319](https://github.com/fallow-rs/fallow/issues/6319)).
That one fetch is the cost left, and a full clone avoids it. `--base` reads no
history.

## License

MIT
