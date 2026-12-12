---
slice: hydration-ownership
repository: butshouldwe/rush
pr: 0
created: "2026-12-12"
kind: fix
files:
  - common/changes/@butshouldwe/rush-worktree-plugin/chief-astra-r3-e451f7_2026-12-12-16-28-47.json
  - packages/rush-worktree-plugin/src/hydrate.test.ts
  - packages/rush-worktree-plugin/src/hydrate.ts
  - receipts/2026-12-12--hydration-ownership.md
  - receipts/evidence/hydration-ownership/base.txt
  - receipts/evidence/hydration-ownership/head.txt
depends_on: []
supersedes: []
gate_config: []
control:
  run: '( mkdir -p common/temp && cp -RP "$INSTALLED_TREE/common/temp/node_modules" common/temp/ && cp -RP "$INSTALLED_TREE/packages/rush-worktree-plugin/node_modules" packages/rush-worktree-plugin/ && git show b762640e570d52282c8cc084d4ac947910d85c8c:packages/rush-worktree-plugin/src/hydrate.test.ts > packages/rush-worktree-plugin/src/hydrate.test.ts ) && ( set -o pipefail; cd packages/rush-worktree-plugin && node_modules/.bin/vitest run src/hydrate.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er ''[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'' )'
  base: 9f8840237ab30972f69ac8badc48955b1b4ed610
  head: b762640e570d52282c8cc084d4ac947910d85c8c
  base_transcript: receipts/evidence/hydration-ownership/base.txt
  head_transcript: receipts/evidence/hydration-ownership/head.txt
probes:
  - name: head
    run: '( mkdir -p common/temp && cp -RP "$INSTALLED_TREE/common/temp/node_modules" common/temp/ && cp -RP "$INSTALLED_TREE/packages/rush-worktree-plugin/node_modules" packages/rush-worktree-plugin/ && git show b762640e570d52282c8cc084d4ac947910d85c8c:packages/rush-worktree-plugin/src/hydrate.test.ts > packages/rush-worktree-plugin/src/hydrate.test.ts ) && ( set -o pipefail; cd packages/rush-worktree-plugin && node_modules/.bin/vitest run src/hydrate.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er ''[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'' )'
    transcript: receipts/evidence/hydration-ownership/head.txt
---

## Interpretation

In `butshouldwe/rush`, hydration recorded destinations before creating them.
On failure, cleanup could delete another writer's install directory or marker.

## Decision

Record each root after exclusive creation but before copying its children.
Open the marker exclusively and write through that descriptor. An earlier
absence check cannot prove ownership, and waiting for a complete copy would
leave partial installs behind.

## Invariants

Run the probe offline from the installed candidate root. For red, set
`DISPOSABLE_BASE` to a disposable copy of the recorded base with the candidate
`packages/rush-worktree-plugin/src/hydrate.test.ts` overlaid. The operator supplies
`INSTALLED_TREE` as the absolute path to an installed checkout. The test copies
used `cp -RP` for common and plugin dependencies. Never run the frontmatter
setup in a real checkout.

- Failed hydration preserves competing common and project directories and existing markers while removing its own interrupted copies and marker writes.
  probe: `set -o pipefail; cd packages/rush-worktree-plugin && node_modules/.bin/vitest run src/hydrate.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er '[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'`
- Repeat only in the prepared disposable base.
  red: `set -o pipefail; cd "${DISPOSABLE_BASE:?disposable base required}/packages/rush-worktree-plugin" && node_modules/.bin/vitest run src/hydrate.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er '[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'`
  expect: "copyInstallState keeps a common node_modules created just before mkdir"

## Verification

The PR author ran the Vitest comparison on Linux x86_64 with Node 26.12.1
on 2026-12-12. The transcripts report total, passed and failed tests.

- `receipts/evidence/hydration-ownership/base.txt`: 27 tests, 23 passed, 4 failed, exit 1. Both directory races and both marker preservation cases failed.
- `receipts/evidence/hydration-ownership/head.txt`: 27 tests, 27 passed, 0 failed, exit 0.

The standalone probe also reported 27 passed, 0 failed, exit 0.

## Accepted risks

- Owner: plugin maintainers. Coverage in `packages/rush-worktree-plugin/src/hydrate.test.ts` includes competing creation, interrupted copies and writes, a project root symlink and an invalid template marker. The tests inject specific races, not replacement of an owned path before cleanup.

## Confidence

The four failures on the base isolate cases where another writer's data must survive.
The interrupted copy tests also check that cleanup still removes partial installs.

## Reviewer Guidance

Check when each root joins the cleanup list and how the marker descriptor closes.
Cleanup tracks paths, so exclusive creation proves ownership only at creation time.
