# Plugin family conventions

This is the register for behaviour shared across the four Rush plugins
(`config-rush`, `sbom-rush`, `fallow-rush`, `worktree-rush`): what is copied,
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
| JSONC reading | `sbom-rush` `src/jsonc.ts` (source of truth); `fallow-rush` inline copy in `src/rushRepo.ts` | `fallow-rush` `src/jsoncParity.test.ts` evaluates the sibling source text and compares accept/reject and parsed values | `config-rush` parses through the `jsonc-parser` dependency and reports a `DUPLICATE_KEY` diagnostic; it is stricter on purpose and does not join the pair |
| Windows argument quoting | `sbom-rush` `windowsQuote` (`src/generate.ts`); `worktree-rush` copy (`src/stages.ts`) | `sbom-rush` `src/windowsQuoteParity.test.ts` evaluates the sibling source text | none |
| Output file-name sanitizers | `sbom-rush` `scenarioFileBase` (`src/run.ts`); `fallow-rush` `projectFileBase` (`src/report.ts`) | `fallow-rush` `src/report.test.ts` holds a frozen snapshot of the sibling logic; it does not read the sibling, so drift in the real function passes (source-text conversion is a follow-up) | `fallow-rush` additionally refuses overwrites across scopes (`ScopeConflictError`) |
| `rush.json` discovery | `sbom-rush` and `fallow-rush` walk up, parse and validate; `config-rush` walks up and checks existence only; `worktree-rush` starts from the git toplevel | documented here; no shared pin yet | intended: each plugin needs different facts from the repo |

Discovery notes: `sbom-rush`, `fallow-rush` and `config-rush` return the
nearest ancestor that contains `rush.json`. `worktree-rush` asks git for the
toplevel first and returns that root even when it holds no `rush.json`
(`isRushWorkspace=false`), because it needs only a location. `sbom-rush`
validates projects plus package-manager fields; `fallow-rush` validates
projects; `config-rush` defers validation to its own schema layer.

## Advisory locks (register, not shared code)

Four lock recipes exist. Pick per use, or copy one of these:

| Where | Recipe |
| --- | --- |
| `sbom-rush` manifest | exclusive-create lockfile with a writer token; reclaimed only when the recorded owner is verifiably gone |
| `fallow-rush` reports | staging file published by hard link; reclaimed when the recorded process is verifiably gone, or when the record never initialized and is older than a grace window |
| `worktree-rush` `~/.claude.json` | lock directory with an owner record; a recorded owner is reclaimed only when its PID is verifiably dead |
| `config-rush` authoring | exclusive-create owned file; a busy lock refuses with `WRITER_BUSY` and is cleared only through explicit reconciliation (`edit status`); release is identity-bound |

Shared rules, all learned in review:

- an active holder is never preempted by age;
- reclaim requires evidence: a verifiably dead recorded owner, or a record
  that never initialized and passed its grace window;
- release only what is verifiably yours; compare identity or token before unlink;
- a lock coordinates cooperating runs of the same tool. It is not a security boundary.

## Atomic publish (register)

Every writer publishes by temp plus rename, never in place: `sbom-rush`
`writeFileAtomic`, `fallow-rush`'s copy of it, and `worktree-rush`
`writeClaudeJson`. Two refinements:

- overwriting user state preserves the previous file mode (`writeClaudeJson`);
- published result files that must not be clobbered use link plus fsync
  instead (`config-rush` `publish()`).

The `sbom-rush` manifest binds each artifact's hash after reading it back.

## Process runner seam

Plugins that launch external processes keep the runner behind an injectable
seam (`fallow-rush` `ProcessRunner`, `sbom-rush`'s injected runner, the
`worktree-rush` stage runner), so tests drive the orchestration without real
processes. Windows quoting is part of that seam.

## New-plugin checklist

1. Read this file and `CONTRIBUTING.md`; start from the closest existing plugin.
2. Keep the zero-workspace-imports contract, in source and in tests.
3. If you read `rush.json`: mirror the `sbom-rush` parser policy. If you must
   diverge (stricter validation, different discovery), record it here in the
   same pull request.
4. If you write files named after user input: reuse the sanitizer policy
   (flatten `/` and `\` to `__`, then reject empty names, `.`, names still
   containing `..`, and absolute paths; the `sbom-rush` variant also digests
   names containing a literal `__`).
5. If you write shared state: pick a lock recipe and a publish recipe from the
   registers; state which and why in the pull request.
6. If you spawn processes: keep an injectable runner seam, and quote Windows
   arguments by the pinned policy.
7. CLI contract: `2` is the usage and configuration exit code across the
   family, `0` is success. Other codes are per package and belong in the
   README. `-h` and `--help` print a help block and exit `0`.
8. Add a change file and run the gates listed in `CONTRIBUTING.md`.

## How pins work

Two shapes:

- Source-text evaluation: read the sibling file, evaluate it, and compare
  outcomes. `jsoncParity` strips TypeScript (`node:module`
  `stripTypeScriptTypes`) before evaluating; `windowsQuoteParity` extracts
  the function body with a regex and wraps it in `new Function` instead. It
  fails when the sibling's shape or behaviour changes, which is the point.
- Frozen snapshot: copy the sibling's logic into the test and assert the
  local implementation still matches the copy. This detects drift only
  between the local implementation and the frozen copy; a change to the real
  sibling passes silently. The `report.test.ts` sanitizer block uses this
  shape; converting it to source-text evaluation is a follow-up.

Name the failure the pin prevents in the test header (the family test
doctrine: identify the failure class, avoid duplicate assertions).

A pin reads the sibling package's tracked source, so neither skip path may
serve the reading package's test phase: Rush cannot hash cross-package
sources (`dependsOnAdditionalFiles` is refused for workspace-owned files),
and both the build-cache restore and the unchanged-input skip would
silently pass a drifted sibling. Set
`"disableBuildCacheForOperation": true` on the `_phase:test` operation in
the reading package's `config/rush-project.json` (fallow-rush and sbom-rush
both do) and keep the `test` command non-incremental in
`common/config/rush/command-line.json`; with both closed, every pin re-runs
on every `rush test`.

## When to add a pin

Add a pin when a listed behaviour drifts once, or when a third copy of a
listed behaviour appears. A pin lives in the package whose suite would break
first if the two copies diverge. Register the pin here in the same pull
request.
