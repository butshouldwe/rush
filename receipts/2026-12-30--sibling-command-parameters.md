---
slice: sibling-command-parameters
repository: butshouldwe/rush
branch: fix/sibling-command-parameters
pr: 0
created: "2026-12-30"
kind: fix
risk_surface:
  tier: execution-only
files:
  - common/changes/@butshouldwe/rush-hook-runner-plugin/fix-sibling-command-parameters_2026-12-30-00-04-52.json
  - packages/rush-hook-runner-plugin/src/run.test.ts
  - packages/rush-hook-runner-plugin/src/siblingPlugin.ts
  - receipts/2026-12-30--sibling-command-parameters.md
  - receipts/evidence/sibling-command-parameters/base.txt
  - receipts/evidence/sibling-command-parameters/head.txt
depends_on: []
supersedes: []
gate_config: []
control:
  run: '(set -eo pipefail; d=$(mktemp -d); trap ''rm -rf -- "$d"'' EXIT; p=packages/rush-hook-runner-plugin; git archive "${REV:-HEAD}" "$p" | tar -xC "$d"; cp "$p/src/run.test.ts" "$d/$p/src/"; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d/$p"; NO_COLOR=1 node_modules/.bin/vitest run src/run.test.ts -t "regardless of dispatch order" --reporter=verbose 2>&1 | awk ''/^ [✓×] src|^AssertionError:|^SyntaxError:|^ +Tests +[0-9]/'')'
  base: 75dfdd75ea7014e68660ce4f7e84a952a856e84c
  head: 9d511869d71f39a334018dc37c982d12f33da34b
  base_transcript: receipts/evidence/sibling-command-parameters/base.txt
  head_transcript: receipts/evidence/sibling-command-parameters/head.txt
probes:
  - name: head
    run: '(set -eo pipefail; d=$(mktemp -d); trap ''rm -rf -- "$d"'' EXIT; p=packages/rush-hook-runner-plugin; git archive "${REV:-HEAD}" "$p" | tar -xC "$d"; cp "$p/src/run.test.ts" "$d/$p/src/"; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d/$p"; NO_COLOR=1 node_modules/.bin/vitest run src/run.test.ts -t "regardless of dispatch order" --reporter=verbose 2>&1 | awk ''/^ [✓×] src|^AssertionError:|^SyntaxError:|^ +Tests +[0-9]/'')'
    transcript: receipts/evidence/sibling-command-parameters/head.txt
---

## Interpretation

In `butshouldwe/rush`, after `sample-check`, `sample-fail` accepted `--target` and ran instead of rejecting the undeclared option.
The change targets the behavior described below without changing package versions directly.

## Decision

Cache a separate parameter map for each command a sibling plugin taps. Read the command spec once and keep applying the plugin once. The first command no longer determines which parameters the next command accepts.

## Invariants

Run in Bash after Rush install. The probe tests an archive with the candidate test and installed dependencies. It filters output and preserves the test exit status.

- Only sample-check accepts --target, in either dispatch order.
  probe: `(set -eo pipefail; d=$(mktemp -d); trap 'rm -rf -- "$d"' EXIT; p=packages/rush-hook-runner-plugin; git archive "${REV:-HEAD}" "$p" | tar -xC "$d"; cp "$p/src/run.test.ts" "$d/$p/src/"; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d/$p"; NO_COLOR=1 node_modules/.bin/vitest run src/run.test.ts -t "regardless of dispatch order" --reporter=verbose 2>&1 | awk '/^ [✓×] src|^AssertionError:|^SyntaxError:|^ +Tests +[0-9]/')`
  red: `export REV=75dfdd75ea7014e68660ce4f7e84a952a856e84c; (set -eo pipefail; d=$(mktemp -d); trap 'rm -rf -- "$d"' EXIT; p=packages/rush-hook-runner-plugin; git archive "${REV:-HEAD}" "$p" | tar -xC "$d"; cp "$p/src/run.test.ts" "$d/$p/src/"; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d/$p"; NO_COLOR=1 node_modules/.bin/vitest run src/run.test.ts -t "regardless of dispatch order" --reporter=verbose 2>&1 | awk '/^ [✓×] src|^AssertionError:|^SyntaxError:|^ +Tests +[0-9]/')` expect: "instead of rejecting"

## Verification

Contributor run on Linux x86_64, Node 26.12.1, 2026-12-30 UTC.
The same command with `REV` set to each revision above exited 1 on the base and 0 on the implementation. See `receipts/evidence/sibling-command-parameters/base.txt` and `receipts/evidence/sibling-command-parameters/head.txt`.

The regression exercises both dispatch orders. `sample-check` accepts `--target`, and `sample-fail` rejects it. `node common/scripts/install-run-rush.js test --only @butshouldwe/rush-hook-runner-plugin` passed.

## Accepted risks

This preserves the dispatcher policy for an empty declaration map. The regression uses a shared flag and one command-specific string list.

## Confidence

The control reproduced the reported failure using the candidate tests against the original files.
The fix passed the same assertions locally. Other operating systems depend on CI.

## Reviewer Guidance

Check the map allocation inside the tap loop. A plugin can install multiple handlers during a single call to apply.
Inspect the two transcripts alongside the focused test.
