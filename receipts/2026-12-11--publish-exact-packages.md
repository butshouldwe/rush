---
slice: publish-exact-packages
pr: 72
created: "2026-12-11"
kind: fix
files:
  - .github/workflows/publish.yml
  - receipts/2026-12-11--publish-exact-packages.md
  - receipts/publish-exact-packages/base.txt
  - receipts/publish-exact-packages/head.txt
  - receipts/publish-exact-packages/probe.txt
  - receipts/publish-exact-packages/red.txt
  - receipts/publish-exact-packages/dispatch-selection.py
depends_on: []
supersedes: []
gate_config:
  - .github/workflows/publish.yml
control:
  run: 'mkdir -p receipts/publish-exact-packages && git show ab7ebc524bdc42570005fd9dc016016a565c21b1:receipts/publish-exact-packages/dispatch-selection.py > receipts/publish-exact-packages/dispatch-selection.py && python3 receipts/publish-exact-packages/dispatch-selection.py'
  base: dacbbc318df310f40268ed9453b531cd766acdad
  head: ab7ebc524bdc42570005fd9dc016016a565c21b1
  base_transcript: receipts/publish-exact-packages/base.txt
  head_transcript: receipts/publish-exact-packages/head.txt
probes:
  - name: dispatch-selection
    run: "python3 receipts/publish-exact-packages/dispatch-selection.py"
    transcript: receipts/publish-exact-packages/probe.txt
---

# publish.yml: a dispatch packs only the package directories it names

## Interpretation

Target repository: `butshouldwe/rush`. Card `t_4606d760` fixes one pre-existing
Lyra rule-6 P1, tracked as `t_c28bca69`: `.github/workflows/publish.yml` at
`ac7a9d4600fa`, "A wildcard dispatch selection packs packages the operator did
not name." The card scopes the diff to that one file and says to run no real
publish. The gate card `t_62d3ae29` (pr-contract 0.12.1, `probe.red-control`)
is merged, so this branch is built under it. No second receipt covers this file.

The branch is cut from `dacbbc31`, the fleet mirror's `main`. GitHub's `main`
has advanced to `6a9d8b65` since, and `publish.yml` is byte-identical at both
(`git diff dacbbc31 6a9d8b65 -- .github/workflows/publish.yml` is empty), so
the analysis holds at either base. The cited code also moved after `ac7a9d4`:
the selection is now the `plan` job's `Select packages` step and the packing is
`build`'s `Pack and record exact release bytes` step. The defect moved with it
rather than going away: the plan step word-splits with `set -f` and validates
nothing, so `packages/rush-*` reaches the pack step as typed, and the pack step
splits `$RELEASE_PACKAGES` with globbing on. The pattern expands before the
existence check runs, and every matching directory is packed.

The quoted trigger string `packages/*-rush` matches nothing on `main`, because
the plugin directories were renamed from `config-rush` to `rush-config-plugin`.
The class is unchanged, so the probe writes the same operator mistake against
today's tree: `packages/rush-*`, which matches seven directories (six plugins
plus the private `rush-testbed`).

## Decision

Refuse non-literal selections in the plan step, and stop globbing in the pack
step.

- The plan step rejects any token that is not `packages/<name>` where `<name>`
  holds only `A-Z a-z 0-9 . _ -`. That refuses `*`, `?`, `[`, `{`, `..` and a
  nested path, and the refusal names wildcards. `set -f` stays first, so the
  token reaches the check as the operator typed it.
- The plan step also requires `packages/<name>/package.json` to exist. At
  `ac7a9d4` that check existed only in the pack step.
- The pack step sets `set -f` and runs the same exact-name check, so a list
  that bypasses the plan step fails instead of expanding.
  `for p in $RELEASE_PACKAGES` keeps word splitting and loses only pathname
  expansion.

Alternatives rejected: quoting the expansion (`"$RELEASE_PACKAGES"`) would
pass one argument with spaces to the packer; relying on the existence check
alone would accept a wildcard that happens to name a real directory; moving
selection into `scripts/release-npm.mjs` is a cleaner home for the rule but
that file is outside this card's file list.

Boundaries kept: no dispatch input is interpolated into a `run:` script, no
action, credential or permission changes, and no job is added or renamed.

## Invariants

- A dispatch selection that is not one existing package directory is refused
  before the packer is called, and the refusal names wildcards.
  probe: `python3 receipts/publish-exact-packages/dispatch-selection.py`
- A wildcard selection fails on the broken state, and names the packages the
  operator did not ask for.
  red: `PACKAGE_SELECTION_WORKFLOW=rev:dacbbc318df310f40268ed9453b531cd766acdad:.github/workflows/publish.yml python3 receipts/publish-exact-packages/dispatch-selection.py`
  expect: "the wildcard dispatch packed packages the operator did not name"
- One exact package name reaches the packer alone, and a wildcard list that
  reaches the pack step itself packs nothing and names wildcards.
  probe: `python3 receipts/publish-exact-packages/dispatch-selection.py`
- A wildcard list handed straight to the pack step also fails on the broken
  state, and names the packages the operator did not ask for.
  red: `PACKAGE_SELECTION_WORKFLOW=rev:dacbbc318df310f40268ed9453b531cd766acdad:.github/workflows/publish.yml python3 receipts/publish-exact-packages/dispatch-selection.py`
  expect: "the wildcard dispatch packed packages the operator did not name"

Not claimed: that a real dispatch behaves this way on GitHub's runner. The two
`run:` scripts run here through `/bin/bash` exactly as the file holds them, with
`node` replaced by a recorder and the step environment values written
literally.

## Verification

Evidence root: `receipts/publish-exact-packages/`. The probe reads the workflow
with PyYAML, takes the `run:` scripts of the two steps named above, and runs
each through `/bin/bash` from the repo root, with a recording `node` first on
`PATH`. One run reports both sides: subject is the workflow in this tree,
control is the same file at `dacbbc31`.

- `receipts/publish-exact-packages/base.txt` is the red at the branch point
  dacbbc31, captured by `probe-control.sh` in a disposable copy of that commit.
  It lists a `FAIL subject:` line whose claim is the marked wildcard claim,
  `exit=0` and seven directories packed; then a `FAILED: subject:` line naming
  the same claim and `# exit: 1`.
- `receipts/publish-exact-packages/head.txt` is green at the tested head
  ab7ebc52. It holds three `PASS subject:` lines, two `FAIL control:` lines
  that show the old behaviour on the same inputs, then
  `PASS control fails first on the marked claim` and `# exit: 0`.
- `receipts/publish-exact-packages/probe.txt` is `probe-run.sh`'s transcript of
  the probe at this head: the same seven lines and exit 0. It is the transcript
  the frontmatter `probes:` entry names.
- `receipts/publish-exact-packages/red.txt` is the red command run at this
  head: exit 1 with
  `FAILED: subject: the wildcard dispatch packed packages the operator did not name`,
  so a reviewer can re-run the red after merge.
- `receipts/publish-exact-packages/dispatch-selection.py` extracts both step
  scripts, and each passes `shellcheck -s bash` 0.11.0 with no finding. The
  probe exits 2, never 0, when it cannot test: `python3 -S` (no PyYAML) prints
  `CANNOT: PyYAML is not importable` and exits 2, and an empty workflow copy
  prints `CANNOT: workflow has no jobs.plan.steps` and exits 2.
- `scripts/release-npm.test.mjs` is the repo's own publish suite, which reads
  this workflow as text. `node --test scripts/release-npm.test.mjs` reports
  tests 87, pass 87, fail 0 at the tested head. It pins the step names, the
  selection loop, the invalid package path text and the pack invocation, so the
  added lines displaced no pin.
- `scripts/public-export-check.sh` passes over the exported final head:
  410 files, gitleaks clean. It exports the commit, so this line was measured
  at the final head, not the tested commit.

Guard breaks, each applied alone to a copy of the workflow that the probe then
read by path:

- `receipts/publish-exact-packages/dispatch-selection.py` with the plan step
  `set -f` removed: the wildcard claim fails with exit 0 and seven directories
  packed.
- `receipts/publish-exact-packages/dispatch-selection.py` with the plan step
  exact-name `case` removed: the wildcard claim fails with exit 2, nothing
  packed, and stderr `missing package`, so the refusal no longer names
  wildcards.
- `receipts/publish-exact-packages/dispatch-selection.py` with the pack step
  `set -f` removed: the direct wildcard claim fails with exit 0 and seven
  directories packed.
- `receipts/publish-exact-packages/dispatch-selection.py` with the pack step
  exact-name `case` removed: the direct wildcard claim fails with exit 2,
  nothing packed, and stderr `missing package`.

The second and fourth rows are the interesting ones: with the exact-name `case`
gone the wildcard is still refused, but by the existence check, so the claim's
requirement that the refusal names wildcards is what catches those breaks.

Slop pass: the added shell is 19 lines in the plan step and 9 in the pack step.
The blocks are duplicated because one workflow step cannot share a function with
another; removing either leaves a single gate where the finding is about two, and
the pack step is the one that used to expand. Nothing else in the diff is
machinery: no CI step is added, and the probe runs only when a reviewer runs it.

## Accepted risks

- Owner kernel: the probe sits beside its receipt rather than under
  `receipts/evidence/`. The shared evidence-check lint requires a harness entry
  that hardcodes the skills-runtime absolute path, and this repo's public-export
  privacy scan refuses that byte string in any commit it publishes. The probe
  implements the same subject/control shape, exits 2 when it cannot test, and
  is private to the repo because `receipts/` is export-excluded.
- Owner kernel: the probe imports PyYAML to read the workflow. A `python3`
  without it prints `CANNOT: PyYAML is not importable` and exits 2, never a
  pass. On this host it resolves from the user site-packages of the `hermes`
  user, which is the account the gates run as.
- Owner kernel: the `unpublished` job still word-splits a repository-derived list
  (`for d in $UNPUBLISHED`). That value comes from the repo's own pending JSON,
  never from a dispatch input, and it only builds an error message; it feeds no
  pack. Left unchanged to keep this card to its one defect.
- Owner steve: no real dispatch ran, per the card. The first dispatch after
  merge is the live confirmation; the shell steps are proven here against their
  own bytes.
- Owner kernel: at the base commit a wildcard also selected the private
  `packages/rush-testbed`. `release-npm.mjs pack` refuses a private package, so
  the harm on `main` was a red run that had packed packages nobody named, not a
  publish of them. This PR closes the selection; the packer's private check is
  unchanged.
- Owner kernel: the branch-point control fails on the first unmet claim, so the
  red proves the wildcard claim against `dacbbc31` and does not isolate the
  exact-name claim. That claim is pinned by the head run's `PASS` line and by
  the guard breaks above.

## Confidence

The behaviour claim rests on running the two `run:` scripts this file contains,
at the tested head and at the branch point, in copies made by `probe-control.sh`
with a recording `node` first on PATH. It establishes which directories reach
the packer for a wildcard selection, for one exact name, and for a wildcard
handed straight to the pack step. It does not establish what GitHub's runner
does with its own expression contexts, which the probe replaces with literal
values, and it does not exercise `release-npm.mjs` itself.

## Reviewer Guidance

Please check:

1. The exact-name pattern: `packages/<name>` where `<name>` is
   `A-Z a-z 0-9 . _ -` and nothing else. Look for a directory name this repo
   would plausibly add that the pattern refuses.
2. Whether refusing in both steps is the right shape, or whether the plan step
   alone is enough. The pack step is the one that used to expand.
3. The probe's fidelity: it runs the file's own `run:` scripts, sets the step
   environment values literally, and records the packer's argv instead of
   packing. Its `control` is the same file at `dacbbc31`.
4. That `files:` equals the branch diff and that both control transcripts start
   with `control.run` and end with their own exit line.

Known weak spots: the packer is a recorder, so a real pack is not exercised, and
the `public-export-check.sh` numbers were read at the final head, one receipt
commit after the tested commit.
