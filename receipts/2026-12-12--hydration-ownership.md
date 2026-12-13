---
slice: hydration-ownership
repository: butshouldwe/rush
pr: 79
created: "2026-12-12"
kind: fix
files:
  - common/changes/@butshouldwe/rush-worktree-plugin/chief-astra-r3-e451f7_2026-12-12-16-28-47.json
  - packages/rush-worktree-plugin/src/hydrate.test.ts
  - packages/rush-worktree-plugin/src/hydrate.ts
  - packages/rush-worktree-plugin/src/jsonFile.test.ts
  - packages/rush-worktree-plugin/src/jsonFile.ts
  - receipts/2026-12-12--hydration-ownership.md
  - receipts/evidence/hydration-ownership/atomic-base.txt
  - receipts/evidence/hydration-ownership/atomic-head.txt
  - receipts/evidence/hydration-ownership/base.txt
  - receipts/evidence/hydration-ownership/head.txt
depends_on: []
supersedes: []
gate_config: []
control:
  run: '( mkdir -p common/temp && cp -RP "$INSTALLED_TREE/common/temp/node_modules" common/temp/ && cp -RP "$INSTALLED_TREE/packages/rush-worktree-plugin/node_modules" packages/rush-worktree-plugin/ && git restore --source=39ff71dcd32b8483e8f3b9096546a9a6334a1e35 -- packages/rush-worktree-plugin/src/hydrate.test.ts packages/rush-worktree-plugin/src/jsonFile.test.ts ) && ( set -o pipefail; cd packages/rush-worktree-plugin && node_modules/.bin/vitest run src/hydrate.test.ts src/jsonFile.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er ''[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'' )'
  base: 9f8840237ab30972f69ac8badc48955b1b4ed610
  head: 39ff71dcd32b8483e8f3b9096546a9a6334a1e35
  base_transcript: receipts/evidence/hydration-ownership/atomic-base.txt
  head_transcript: receipts/evidence/hydration-ownership/atomic-head.txt
probes:
  - name: head
    run: '( mkdir -p common/temp && cp -RP "$INSTALLED_TREE/common/temp/node_modules" common/temp/ && cp -RP "$INSTALLED_TREE/packages/rush-worktree-plugin/node_modules" packages/rush-worktree-plugin/ && git restore --source=39ff71dcd32b8483e8f3b9096546a9a6334a1e35 -- packages/rush-worktree-plugin/src/hydrate.test.ts packages/rush-worktree-plugin/src/jsonFile.test.ts ) && ( set -o pipefail; cd packages/rush-worktree-plugin && node_modules/.bin/vitest run src/hydrate.test.ts src/jsonFile.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er ''[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'' )'
    transcript: receipts/evidence/hydration-ownership/atomic-head.txt
---

## Interpretation

In `butshouldwe/rush`, hydration recorded destinations before creating them.
On failure, cleanup could delete another writer's install directory or marker.

## Decision

Record each root after exclusive creation but before copying its children.
Opening the final marker exclusively still exposed a fresh timestamp before
backdating. Write, backdate, flush and close an exclusively created sibling
before linking it into place. Record ownership only after the link succeeds.

## Invariants

Run the probe offline from the installed candidate root. For red, set
`DISPOSABLE_BASE` to a disposable copy of the recorded base with the candidate
`hydrate.test.ts` and `jsonFile.test.ts` overlaid in `packages/rush-worktree-plugin/src`.
The operator supplies
`INSTALLED_TREE` as the absolute path to an installed checkout. The test copies
used `cp -RP` for common and plugin dependencies. Never run the frontmatter
setup in a real checkout.

- Failed hydration preserves competing common and project directories and existing markers while removing its own interrupted copies and marker writes.
  probe: `set -o pipefail; cd packages/rush-worktree-plugin && node_modules/.bin/vitest run src/hydrate.test.ts src/jsonFile.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er '[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'`
  red: `set -o pipefail; cd "${DISPOSABLE_BASE:?disposable base required}/packages/rush-worktree-plugin" && node_modules/.bin/vitest run src/hydrate.test.ts src/jsonFile.test.ts --maxWorkers=1 --no-cache --retry=0 --reporter=json | jq -er '[.numTotalTests,.numPassedTests,.numFailedTests],(.testResults[].assertionResults[]|select(.status=="failed")|.fullName)'`
  expect: "copyInstallState keeps the complete marker hidden until backdating succeeds"

## Verification

The PR author ran the first hydration suite at b762640e on Linux x86_64 with Node 26.12.1
on 2026-12-12. The transcripts report total, passed and failed tests.

- `receipts/evidence/hydration-ownership/base.txt`: 27 tests, 23 passed, 4 failed, exit 1. Both directory races and both marker preservation cases failed.
- `receipts/evidence/hydration-ownership/head.txt`: 27 tests, 27 passed, 0 failed, exit 0.

On 2026-12-13 UTC the PR author ran both Vitest suites on Linux x86_64
with Node 26.12.1. The standalone probe also passed all 43 tests.

- `receipts/evidence/hydration-ownership/atomic-base.txt`: 43 tests, 36 passed, 7 failed, exit 1.
- `receipts/evidence/hydration-ownership/atomic-head.txt`: 43 tests, 43 passed, 0 failed, exit 0.

The new tests exposed three failures at cd3dee59: early visibility, a
competing marker and cleanup of a temporary file the publisher did not create.

## Accepted risks

- Owner: plugin maintainers. Coverage in `packages/rush-worktree-plugin/src/hydrate.test.ts` includes competing creation, interrupted copies and writes, a project root symlink and an invalid template marker. The tests inject specific races, not replacement of an owned path before cleanup.
- In `packages/rush-worktree-plugin/src/jsonFile.test.ts` and `packages/rush-worktree-plugin/src/hydrate.test.ts`, the changed lines containing `expect` add `vi` to the Vitest imports. No assertion was removed. The publisher test checks that a competing temporary file survives with its contents intact.

## Confidence

The two suites cover ownership and interruption before publication. They do
not simulate a power failure or prove durability of the directory entry.
The interrupted copy tests also check that cleanup still removes partial installs.

## Reviewer Guidance

Check when each root joins the cleanup list and when the final marker becomes visible.
Cleanup tracks paths, so exclusive creation proves ownership only at creation time.
