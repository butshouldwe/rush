---
slice: formatter-termination
repository: butshouldwe/rush
pr: 0
created: "2026-12-12"
kind: fix
files:
  - common/changes/@butshouldwe/rush-oxfmt-plugin/chief-astra-r6-e451f7_2026-12-12-20-18-24.json
  - packages/rush-oxfmt-plugin/src/oxfmt.ts
  - packages/rush-oxfmt-plugin/src/run.test.ts
  - packages/rush-oxfmt-plugin/src/run.ts
  - packages/rush-oxfmt-plugin/src/units.test.ts
  - receipts/2026-12-12--formatter-termination.md
  - receipts/evidence/formatter-termination/base.txt
  - receipts/evidence/formatter-termination/head.txt
depends_on: []
supersedes: []
gate_config: []
control:
  run: '( mkdir -p common/temp && cp -RP "$INSTALLED_TREE/common/temp/node_modules" common/temp/ && cp -RP "$INSTALLED_TREE/packages/rush-oxfmt-plugin/node_modules" packages/rush-oxfmt-plugin/ && git show 44640ab240853f789ef9a1c036efe60992124ccb:packages/rush-oxfmt-plugin/src/run.test.ts > packages/rush-oxfmt-plugin/src/run.test.ts && git show 44640ab240853f789ef9a1c036efe60992124ccb:packages/rush-oxfmt-plugin/src/units.test.ts > packages/rush-oxfmt-plugin/src/units.test.ts ) && ( set -o pipefail; cd packages/rush-oxfmt-plugin && node_modules/.bin/vitest run src/run.test.ts src/units.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er ''[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'' )'
  base: 9f8840237ab30972f69ac8badc48955b1b4ed610
  head: 44640ab240853f789ef9a1c036efe60992124ccb
  base_transcript: receipts/evidence/formatter-termination/base.txt
  head_transcript: receipts/evidence/formatter-termination/head.txt
probes:
  - name: head
    run: '( mkdir -p common/temp && cp -RP "$INSTALLED_TREE/common/temp/node_modules" common/temp/ && cp -RP "$INSTALLED_TREE/packages/rush-oxfmt-plugin/node_modules" packages/rush-oxfmt-plugin/ && git show 44640ab240853f789ef9a1c036efe60992124ccb:packages/rush-oxfmt-plugin/src/run.test.ts > packages/rush-oxfmt-plugin/src/run.test.ts && git show 44640ab240853f789ef9a1c036efe60992124ccb:packages/rush-oxfmt-plugin/src/units.test.ts > packages/rush-oxfmt-plugin/src/units.test.ts ) && ( set -o pipefail; cd packages/rush-oxfmt-plugin && node_modules/.bin/vitest run src/run.test.ts src/units.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er ''[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'' )'
    transcript: receipts/evidence/formatter-termination/head.txt
---

## Interpretation

In `butshouldwe/rush`, an interrupted formatter could look like an unsupported
file or an ordinary formatting difference. Write mode could also restage paths
from a failed batch and report them as formatted.

## Decision

Keep a missing exit code distinct from exit 1. Discard interrupted stdin output
and report listed paths once. Restage only paths from successful write batches,
not every path that needed formatting. Keep successful index edits independent.

## Invariants

Run the probe offline from the installed candidate root. Keep the temporary root
outside any Git worktree. For red, set `DISPOSABLE_BASE` to a disposable copy of
the recorded base with both candidate test files listed below overlaid. The
operator supplies `INSTALLED_TREE` as the absolute path to an installed checkout.
The test copies used `cp -RP` for common and plugin dependencies. Never run the
frontmatter setup in a real checkout.

- Termination reports a formatter error, not a clean result. Only successful batches and index edits count as formatted, even when another operation fails.
  probe: `set -o pipefail; cd packages/rush-oxfmt-plugin && node_modules/.bin/vitest run src/run.test.ts src/units.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er '[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'`
- Repeat only in the prepared disposable base.
  red: `set -o pipefail; cd "${DISPOSABLE_BASE:?disposable base required}/packages/rush-oxfmt-plugin" && node_modules/.bin/vitest run src/run.test.ts src/units.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er '[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'`
  expect: "staged formatter results fails when oxfmt terminates without an exit code on a partially staged file"

## Verification

The PR author ran the Vitest comparison on Linux x86_64 with Node 26.12.1
on 2026-12-12. The transcripts report total, passed and failed tests.

- `receipts/evidence/formatter-termination/base.txt`: 97 tests, 86 passed, 11 failed, exit 1.
- `receipts/evidence/formatter-termination/head.txt`: 97 tests, 97 passed, 0 failed, exit 0.

The standalone probe also reported 97 passed, 0 failed, exit 0.

## Accepted risks

- Owner: plugin maintainers. Coverage in `packages/rush-oxfmt-plugin/src/run.test.ts` includes staged checks, diagnostics, failed writes and mixed index and worktree results. The termination cases simulate process results rather than sending signals.
- Owner: operators. `packages/rush-oxfmt-plugin/src/units.test.ts` checks original paths across a failed middle batch. A failed batch may leave local changes. Inspect those files before staging them manually.

## Confidence

The same two suites exposed 11 failures on the base and none on the candidate.
They establish which paths the plugin restages, not what an interrupted process wrote.

## Reviewer Guidance

Check how stdin termination differs from exit 1 and a launch error.
Trace the successful paths into both the staging call and the formatted count.
