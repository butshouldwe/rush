# Plugin family conventions

This is the register for behaviour shared across the Rush plugins
(`rush-config-plugin`, `rush-sbom-plugin`, `rush-fallow-plugin`, `rush-worktree-plugin`,
`rush-oxfmt-plugin`, `rush-operation-priority-plugin`, `rush-cache-key-plugin`, `rush-manifest-lint-plugin`, `rush-impact-plugin`, `rush-hook-runner-plugin`): what is copied,
what is pinned by tests, where divergence is deliberate, and what a new plugin
must do. Update it in the same pull request that changes a registered
behaviour.

Process lives in `CONTRIBUTING.md`; each package's behaviour lives in its
README.

## The contract

- Every plugin ships as a self-contained tarball: no imports between workspace
  packages, in source or in tests (the zero-workspace-imports contract).
- Shared behaviour is policy-identical, not code-shared. A shared runtime
  package stays deferred; keeping each tarball dependency-free is a
  supply-chain property the plugins exist to support.
- Where two packages must agree at a boundary another program reads (an output
  file name, the escaping of an argument, an accepted input), that agreement
  is a contract, and contracts carry a parity pin: a test that fails when
  either copy drifts.

## Behaviour register

| Behaviour | Implementations | Kept in sync by | Deliberate divergence |
| --- | --- | --- | --- |
| JSONC reading | `rush-sbom-plugin` `src/jsonc.ts` (source of truth); `rush-fallow-plugin` inline copy in `src/rushRepo.ts`; `rush-operation-priority-plugin` copy in `src/jsonc.ts`; `rush-impact-plugin` `src/jsonc.ts`; `rush-hook-runner-plugin` `src/jsonc.ts` | `rush-fallow-plugin` `src/jsoncParity.test.ts` and `rush-operation-priority-plugin` `src/jsoncParity.test.ts` and `rush-impact-plugin` `src/jsoncParity.test.ts` and `rush-hook-runner-plugin` `src/jsoncParity.test.ts` evaluate the sibling source text and compare accept/reject and parsed values | `rush-config-plugin` parses through the `jsonc-parser` dependency and reports a `DUPLICATE_KEY` diagnostic; it is stricter on purpose and does not join the pair |
| Windows argument quoting | `rush-sbom-plugin` `windowsQuote` (`src/generate.ts`); `rush-worktree-plugin` copy (`src/stages.ts`) | `rush-sbom-plugin` `src/windowsQuoteParity.test.ts` evaluates the sibling source text | none |
| Output file-name sanitizers | `rush-sbom-plugin` `scenarioFileBase` (`src/run.ts`); `rush-fallow-plugin` `projectFileBase` (`src/report.ts`) | `rush-fallow-plugin` `src/report.test.ts` evaluates the sibling `rush-sbom-plugin` `src/run.ts` source text and compares accept/reject and output file bases | `rush-fallow-plugin` additionally refuses overwrites across scopes (`ScopeConflictError`) |
| Typed exit codes from a `globalPlugin` command | `src/alreadyReportedError.ts`, copied verbatim into `rush-config-plugin`, `rush-sbom-plugin`, `rush-fallow-plugin`, `rush-worktree-plugin`, `rush-oxfmt-plugin` and `rush-operation-priority-plugin`, `rush-manifest-lint-plugin`, `rush-impact-plugin`, `rush-hook-runner-plugin`: an `AlreadyReportedError` that registers the type UUID of the one in `@rushstack/node-core-library` | each package's plugin test throws through a command and checks the error against the real class, imported from `@rushstack/node-core-library` as a devDependency (a reader check, below); the testbed checks the codes through `rush` for `rush-config-plugin`, `rush-fallow-plugin` and `rush-oxfmt-plugin` and `rush-manifest-lint-plugin` | none; no plugin depends on `@rushstack/node-core-library` at runtime |
| Parameters into the command | `rush-config-plugin`, `rush-sbom-plugin`, `rush-fallow-plugin` and `rush-worktree-plugin` rebuild an argument array with `appendToArgList` and pass it, with `repoRoot` and `invokedFolder`, to the same `run` their bin uses | each package's plugin test | `rush-oxfmt-plugin` and `rush-operation-priority-plugin`, `rush-manifest-lint-plugin`, `rush-impact-plugin`, `rush-hook-runner-plugin` have no bin to share a parser with, so they read Rush's parsed values and pass them to their runners as typed fields |
| `rush.json` discovery | `rush-sbom-plugin` and `rush-fallow-plugin` walk up, parse and validate; `rush-config-plugin` walks up and checks existence only; `rush-worktree-plugin` starts from the git toplevel | documented here; no shared pin yet | intended: each plugin needs different facts from the repo. `rush-operation-priority-plugin` and `rush-cache-key-plugin`, `rush-manifest-lint-plugin`, `rush-impact-plugin`, `rush-hook-runner-plugin` take the parsed `rushConfiguration` from Rush at runtime (`rush-operation-priority-plugin`'s `rush operation-priority` command reads `command-line.json` through `parseJsonc`, falling back to `rush.json` only when tests omit `projects`); their contract tests read `rushVersion`, by pattern, to find the installed rush-lib |
| Ordinal string order | `compareOrdinal` in `src/order.ts` of `rush-config-plugin` (source of truth), `rush-fallow-plugin`, `rush-sbom-plugin` and `rush-operation-priority-plugin` (operations that tie on priority, in its `Longest first` log line), `rush-manifest-lint-plugin`, `rush-impact-plugin`, `rush-hook-runner-plugin` | `scripts/family-conventions.test.mjs`: the copies are byte-identical; no shipped source calls `localeCompare` or `Intl.Collator`; and in a child process under `LC_ALL=cs_CZ.UTF-8` every copy orders a corpus by code unit (the test fails by name if Czech collation did not take effect) | `rush-worktree-plugin`, `rush-oxfmt-plugin` and `rush-cache-key-plugin` sort no strings into their output, so they carry no copy; the ban still covers them |
| Temp directories in tests | `realTmpDir(prefix)` in `rush-config-plugin` `tests/realTmpDir.ts` (source of truth), `rush-config-plugin` `src/testing/realTmpDir.ts`, `src/testing/realTmpDir.ts` in the other plugins, and `rush-testbed` `harness/realTmpDir.ts` | `scripts/family-conventions.test.mjs`: the copies are byte-identical, and no code in any package (tests, setup files, test helpers) calls `mkdtemp` on the OS temp folder directly | exempt by name in the test, each with its reason: `rush-worktree-plugin` `src/proof.ts` (a throwaway git object store whose path is never compared), three standalone scripts (`rush-fallow-plugin` `src/defaultReportDir.property.mjs`, `rush-testbed` `harness/benchmark.mjs` and `harness/worktree-benchmark.mjs`) and every `bench/` script |
| Synthetic monorepo benchmark topology | `buildSyntheticMonorepo` in `rush-config-plugin` `src/testing/syntheticMonorepo.ts` (source of truth), copied to `src/testing/syntheticMonorepo.ts` in `rush-operation-priority-plugin`, `rush-cache-key-plugin`, `rush-fallow-plugin`, `rush-sbom-plugin` and `rush-worktree-plugin` | `scripts/family-conventions.test.mjs`: the copies are byte-identical | `rush-oxfmt-plugin` and standalone CLI plugins benchmark their own fixtures |
| Test budget | `testTimeout: 30_000`, with `hookTimeout: 30_000` on the line below it, in every plugin's vitest config, under the same comment giving the reason; `rush-config-plugin` `vitest.config.mjs` is the source of truth | `scripts/family-conventions.test.mjs`: each published plugin has one vitest config, and its `testTimeout` and `hookTimeout` lines, with the comment lines above them, match the source of truth | `rush-testbed` runs Rush end to end and keeps its own larger budget. A test or hook that needs more than 30 s passes its own larger timeout (the `rush-fallow-plugin` parity tests do); none passes a smaller one |

Ordering and temp directories have one rule each. Anything that reaches
output, a plan or a hash is sorted with `compareOrdinal` (UTF-16 code units),
because `localeCompare` follows the process locale. A test takes its temp
directories from `realTmpDir()`, which returns the physical path: on macOS the
temp folder is reached through `/var` -> `/private/var`, and code that resolves
paths reports the physical spelling.

Discovery notes: `rush-sbom-plugin`, `rush-fallow-plugin` and `rush-config-plugin` return the
nearest ancestor that contains `rush.json`. `rush-worktree-plugin` asks git for the
toplevel first and returns that root even when it holds no `rush.json`
(`isRushWorkspace=false`), because it needs only a location. `rush-sbom-plugin`
validates projects plus package-manager fields; `rush-fallow-plugin` validates
projects; `rush-config-plugin` defers validation to its own schema layer.

## Advisory locks (register, not shared code)

Four lock recipes exist. Pick per use, or copy one of these:

| Where | Recipe |
| --- | --- |
| `rush-sbom-plugin` manifest | exclusive-create lockfile with a writer token; reclaimed only when the recorded owner is verifiably gone |
| `rush-fallow-plugin` reports | staging file published by hard link; reclaimed when the recorded process is verifiably gone, or when the record never initialized and is older than a grace window |
| `rush-worktree-plugin` `~/.claude.json` | lock directory with an owner record; a recorded owner is reclaimed only when its PID is verifiably dead |
| `rush-config-plugin` authoring | exclusive-create owned file; a busy lock refuses with `WRITER_BUSY` and is cleared only through explicit reconciliation (`edit status`); release is identity-bound |

Shared rules, all learned in review:

- an active holder is never preempted by age;
- reclaim requires evidence: a verifiably dead recorded owner, or a record
  that never initialized and passed its grace window;
- release only what is verifiably yours; compare identity or token before unlink;
- a lock coordinates cooperating runs of the same tool. It is not a security boundary.

## Atomic publish (register)

Every writer publishes by temp plus rename, never in place: `rush-sbom-plugin`
`writeFileAtomic`, `rush-fallow-plugin`'s copy of it, and `rush-worktree-plugin`
`writeClaudeJson`. Two refinements:

- overwriting user state preserves the previous file mode (`writeClaudeJson`);
- published result files that must not be clobbered use link plus fsync
  instead (`rush-config-plugin` `publish()`).

The `rush-sbom-plugin` manifest binds each artifact's hash after reading it back.

## Process runner seam

Plugins that launch external processes keep the runner behind an injectable
seam (`rush-fallow-plugin` `ProcessRunner`, `rush-sbom-plugin`'s injected runner, the
`rush-worktree-plugin` stage runner), so tests drive the orchestration without real
processes. Windows quoting is part of that seam.

## New-plugin checklist

1. Read this file and `CONTRIBUTING.md`; start from the closest existing plugin.
2. Keep the zero-workspace-imports contract, in source and in tests.
3. If you read `rush.json`: mirror the `rush-sbom-plugin` parser policy. If you must
   diverge (stricter validation, different discovery), record it here in the
   same pull request.
4. If you write files named after user input: reuse the sanitizer policy
   (flatten `/` and `\` to `__`, then reject empty names, `.`, names still
   containing `..`, and absolute paths; the `rush-sbom-plugin` variant also digests
   names containing a literal `__`).
5. If you write shared state: pick a lock recipe and a publish recipe from the
   registers; state which and why in the pull request.
6. If you spawn processes: keep an injectable runner seam, and quote Windows
   arguments by the pinned policy.
7. If you sort strings for output, copy `rush-config-plugin/src/order.ts` to
   your `src/order.ts`. If your tests need temp directories, copy
   `rush-config-plugin/tests/realTmpDir.ts` beside them. Copy the files
   whole; the family test compares bytes. Copy the `testTimeout` and
   `hookTimeout` lines of `rush-config-plugin/vitest.config.mjs`, with their
   comment, into your vitest config; the family test compares those too.
8. CLI contract: `2` is the usage and configuration exit code across the
   family, `0` is success. Other codes are per package and belong in the
   README. `-h` and `--help` print a help block and exit `0`.
9. If you contribute a `globalPlugin` command: Rush resets the exit code to
   `0` when the hook returns, so report a nonzero code by setting
   `process.exitCode` and throwing `AlreadyReportedError` from a verbatim copy
   of `src/alreadyReportedError.ts`. Check it in the plugin test against the
   real class from `@rushstack/node-core-library` as a devDependency, never a
   runtime one.
10. Declare no `optionsSchema` in the manifest. With one, Rush refuses the
   plugin's commands until the options file exists, and a plugin without
   `associatedCommands` breaks every Rush command; Rush also rejects a wrong
   value itself with exit `1`. Make the file optional, check it in the plugin,
   and report problems as a configuration error (`2`).
11. Add no manifest or `command-line.json` field that the floor Rush does not
   know. Rush validates both files on every command, so one unknown field
   breaks every `rush` command in a consumer repository (`rushVersionRange`
   does this on 5.172.0). `scripts/rush-host-manifests.test.mjs` loads every
   published plugin's files with the floor's and the latest Rush's own code,
   in the `checks` job; a new plugin is covered without registering it.
12. Add a change file and run the gates listed in `CONTRIBUTING.md`.

## How pins work

Three shapes:

- Reader check: test each copy against the program that reads it, not
  against a sibling. Every `alreadyReportedError.ts` copy is checked against
  the real `AlreadyReportedError`, whose `instanceof` is the check Rush runs,
  so a drifted copy fails its own package's suite. It reads no sibling
  source, so the skip-path rule below does not apply to it.
- Source-text evaluation: read the sibling file, evaluate it, and compare
  outcomes. `jsoncParity` strips TypeScript (`node:module`
  `stripTypeScriptTypes`) before evaluating; `windowsQuoteParity` extracts
  the function body with a regex and wraps it in `new Function` instead. It
  fails when the sibling's shape or behaviour changes, which is the point.
- Frozen snapshot: copy the sibling's logic into the test and assert the
  local implementation still matches the copy. This detects drift only
  between the local implementation and the frozen copy; a change to the real
  sibling passes silently, so prefer source-text evaluation instead (`report.test.ts`
  was converted from this shape to source-text evaluation).
- Byte-identical copy: `scripts/family-conventions.test.mjs`, outside every
  workspace package, reads each copy of a small helper as text and compares
  its bytes with the source of truth. It imports nothing. Use it for helpers
  short enough to copy whole: change the source of truth, then copy it over.
  CI runs it in every `unit` leg and before every release pack.

Name the failure the pin prevents in the test header (the family test
doctrine: identify the failure class, avoid duplicate assertions).

A pin reads the sibling package's tracked source, so neither skip path may
serve the reading package's test phase: Rush cannot hash cross-package
sources (`dependsOnAdditionalFiles` is refused for workspace-owned files),
and both the build-cache restore and the unchanged-input skip would
silently pass a drifted sibling. Set
`"disableBuildCacheForOperation": true` on the `_phase:test` operation in
the reading package's `config/rush-project.json` (rush-fallow-plugin and rush-sbom-plugin
both do) and keep the `test` command non-incremental in
`common/config/rush/command-line.json`; with both closed, every pin re-runs
on every `rush test`.

## When to add a pin

Add a pin when a listed behaviour drifts once, or when a third copy of a
listed behaviour appears. A pin lives in the package whose suite would break
first if the two copies diverge. Register the pin here in the same pull
request.
