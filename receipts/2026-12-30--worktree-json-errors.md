---
slice: worktree-json-errors
repository: butshouldwe/rush
branch: fix/worktree-json-errors
pr: 0
created: "2026-12-30"
kind: fix
risk_surface:
  tier: execution-only
files:
  - common/changes/@butshouldwe/rush-worktree-plugin/fix-worktree-json-errors_2026-12-30-00-04-51.json
  - packages/rush-worktree-plugin/README.md
  - packages/rush-worktree-plugin/src/cli.test.ts
  - packages/rush-worktree-plugin/src/cliMain.ts
  - receipts/2026-12-30--worktree-json-errors.md
  - receipts/evidence/worktree-json-errors/base.txt
  - receipts/evidence/worktree-json-errors/head.txt
depends_on: []
supersedes: []
gate_config: []
control:
  run: '(set -eo pipefail; d=$(mktemp -d); trap ''rm -rf -- "$d"'' EXIT; p=packages/rush-worktree-plugin; git archive "${REV:-HEAD}" "$p" | tar -xC "$d"; cp "$p/src/cli.test.ts" "$d/$p/src/"; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d/$p"; NO_COLOR=1 node_modules/.bin/vitest run src/cli.test.ts -t "error with --json" --reporter=verbose 2>&1 | awk ''/^ [✓×] src|^AssertionError:|^SyntaxError:|^ +Tests +[0-9]/'')'
  base: 75dfdd75ea7014e68660ce4f7e84a952a856e84c
  head: e62bb292a2e947a26b372999a5db438ab6b7264a
  base_transcript: receipts/evidence/worktree-json-errors/base.txt
  head_transcript: receipts/evidence/worktree-json-errors/head.txt
probes:
  - name: head
    run: '(set -eo pipefail; d=$(mktemp -d); trap ''rm -rf -- "$d"'' EXIT; p=packages/rush-worktree-plugin; git archive "${REV:-HEAD}" "$p" | tar -xC "$d"; cp "$p/src/cli.test.ts" "$d/$p/src/"; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d/$p"; NO_COLOR=1 node_modules/.bin/vitest run src/cli.test.ts -t "error with --json" --reporter=verbose 2>&1 | awk ''/^ [✓×] src|^AssertionError:|^SyntaxError:|^ +Tests +[0-9]/'')'
    transcript: receipts/evidence/worktree-json-errors/head.txt
---

## Interpretation

In `butshouldwe/rush`, six new CLI cases failed to parse empty stdout. The cases cover a thrown error with and without a file, an unknown option, a duplicate option, an invalid layout and a missing branch.
The change targets the behavior described below without changing package versions directly.

## Decision

When `--json` is set and there is no report, print one `{ "error": "<message>" }` document on stdout. This matches the existing error data in `--json-file`. Keep diagnostics and help on stderr, exit codes unchanged, and pre-run failures file-free.

## Invariants

Run in Bash after Rush install. The probe tests an archive with the candidate test and installed dependencies. It filters output and preserves the test exit status.

- The tested usage and discovery failures emit one error document with --json.
  probe: `(set -eo pipefail; d=$(mktemp -d); trap 'rm -rf -- "$d"' EXIT; p=packages/rush-worktree-plugin; git archive "${REV:-HEAD}" "$p" | tar -xC "$d"; cp "$p/src/cli.test.ts" "$d/$p/src/"; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d/$p"; NO_COLOR=1 node_modules/.bin/vitest run src/cli.test.ts -t "error with --json" --reporter=verbose 2>&1 | awk '/^ [✓×] src|^AssertionError:|^SyntaxError:|^ +Tests +[0-9]/')`
  red: `export REV=75dfdd75ea7014e68660ce4f7e84a952a856e84c; (set -eo pipefail; d=$(mktemp -d); trap 'rm -rf -- "$d"' EXIT; p=packages/rush-worktree-plugin; git archive "${REV:-HEAD}" "$p" | tar -xC "$d"; cp "$p/src/cli.test.ts" "$d/$p/src/"; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d/$p"; NO_COLOR=1 node_modules/.bin/vitest run src/cli.test.ts -t "error with --json" --reporter=verbose 2>&1 | awk '/^ [✓×] src|^AssertionError:|^SyntaxError:|^ +Tests +[0-9]/')` expect: "Unexpected end of JSON input"

## Verification

Contributor run on Linux x86_64, Node 26.12.1, 2026-12-30 UTC.
The same command with `REV` set to each revision above exited 1 on the base and 0 on the implementation. See `receipts/evidence/worktree-json-errors/base.txt` and `receipts/evidence/worktree-json-errors/head.txt`.

All six passed. `node common/scripts/install-run-rush.js test --only @butshouldwe/rush-worktree-plugin` passed. The built CLI also returned a single JSON error and exit 2 for a refused output path.

## Accepted risks

Consumers that assumed empty stdout on error need to parse the new document. The contract starts at the worktree CLI, not the Rush argument parser.

## Confidence

The control reproduced the reported failure using the candidate tests against the original files.
The fix passed the same assertions locally. Other operating systems depend on CI.

## Reviewer Guidance

Compare stdout with the file envelope data. Check that a command-line refusal writes no file and that a failed stage still returns its full report.
Inspect the two transcripts alongside the focused test.
