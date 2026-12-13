---
slice: schema-cache-parsing
repository: butshouldwe/rush
pr: 82
created: "2026-12-13"
kind: fix
risk_surface:
  tier: execution-only
files:
  - common/changes/@butshouldwe/rush-config-plugin/reuse-schema-validators_2026-12-12-22-33-25.json
  - packages/rush-config-plugin/src/registry.ts
  - packages/rush-config-plugin/tests/read.test.mjs
  - packages/rush-config-plugin/tests/scale.test.mjs
  - receipts/2026-12-13--schema-cache-parsing.md
  - receipts/evidence/schema-cache-parsing/base.txt
  - receipts/evidence/schema-cache-parsing/head.txt
depends_on: []
supersedes: []
gate_config: []
control:
  run: '(set -euo pipefail; p=packages/rush-config-plugin; d=$(mktemp -d "${TMPDIR:?}/schema.XXXXXXXX"); trap ''rm -rf -- "$d"'' EXIT; git archive -- "${REV:?}" "$p" | tar -xC "$d" --exclude=scale.test.mjs; mkdir -p "$d/common/temp"; cp -RP common/temp/node_modules "$d/common/temp/"; cp -RP "$p/node_modules" "$d/$p/"; cp "$p/tests/scale.test.mjs" "$d/$p/tests/"; cd "$d/$p"; node node_modules/typescript/bin/tsc -p tsconfig.build.json; node node_modules/tsdown/dist/run.mjs --log-level error; NO_COLOR=1 node node_modules/vitest/vitest.mjs run tests/scale.test.mjs --maxWorkers=1 --no-cache --retry=0 --reporter=verbose --diff.expand 2>&1 | perl -ne ''print "$1\n" if / > ((?:validate reads shared|identical resources).*) \d+ms$/; $e=$r=0 if /^ FAIL /; if (/^([-+ ]) +"\w+\.json",/) { $e++ unless $1 eq "+"; $r++ unless $1 eq "-" } print "parses: expected $e, received $r\n" if /expect\(work\.parses\)/; if (/^ +Tests +\d/) {print; $ok=1} END {exit 2 unless $ok}'')'
  base: bd1a32f401030f5438273168f446368a3547fc90
  head: cc1768d115e26ad19db91c69cf50a2698367d5bc
  base_transcript: receipts/evidence/schema-cache-parsing/base.txt
  head_transcript: receipts/evidence/schema-cache-parsing/head.txt
probes:
  - name: head
    run: '(set -euo pipefail; p=packages/rush-config-plugin; d=$(mktemp -d "${TMPDIR:?}/schema.XXXXXXXX"); trap ''rm -rf -- "$d"'' EXIT; git archive -- "${REV:?}" "$p" | tar -xC "$d" --exclude=scale.test.mjs; mkdir -p "$d/common/temp"; cp -RP common/temp/node_modules "$d/common/temp/"; cp -RP "$p/node_modules" "$d/$p/"; cp "$p/tests/scale.test.mjs" "$d/$p/tests/"; cd "$d/$p"; node node_modules/typescript/bin/tsc -p tsconfig.build.json; node node_modules/tsdown/dist/run.mjs --log-level error; NO_COLOR=1 node node_modules/vitest/vitest.mjs run tests/scale.test.mjs --maxWorkers=1 --no-cache --retry=0 --reporter=verbose --diff.expand 2>&1 | perl -ne ''print "$1\n" if / > ((?:validate reads shared|identical resources).*) \d+ms$/; $e=$r=0 if /^ FAIL /; if (/^([-+ ]) +"\w+\.json",/) { $e++ unless $1 eq "+"; $r++ unless $1 eq "-" } print "parses: expected $e, received $r\n" if /expect\(work\.parses\)/; if (/^ +Tests +\d/) {print; $ok=1} END {exit 2 unless $ok}'')'
    transcript: receipts/evidence/schema-cache-parsing/head.txt
---

## Interpretation

`butshouldwe/rush#82` addresses repeated schema parsing in
`rush-config-plugin`. Projects sharing a contract reused compiled validators,
but each project still parsed the same JSON before looking up the validators.

## Decision

Read and hash the ordered resources, effective schema and optional fragment
before lookup. Keep the resolved paths and content digests in the existing
per-invocation key. A hit returns the validators without parsing. A miss parses
and compiles the inputs without introducing a separate cache.

If a later read fails, check the sources already read in contract order. An
earlier JSON or shape error must still take precedence over the read failure.

## Invariants

Run Bash offline at the installed candidate root with `TMPDIR` set to an
absolute scratch directory outside the checkout. For `control.run`, export
`REV` as the recorded base or head. For later comparisons use `HEAD` for the
candidate. Each run excludes the archived scale test, copies the installed
candidate's test and dependencies into a new directory, then builds there.

- Validation reads schemas for each project but parses only on cache misses.
  Distinct resource paths and separate invocations must not share validators.
  probe: `(set -euo pipefail; p=packages/rush-config-plugin; d=$(mktemp -d "${TMPDIR:?}/schema.XXXXXXXX"); trap 'rm -rf -- "$d"' EXIT; git archive -- HEAD "$p" | tar -xC "$d" --exclude=scale.test.mjs; mkdir -p "$d/common/temp"; cp -RP common/temp/node_modules "$d/common/temp/"; cp -RP "$p/node_modules" "$d/$p/"; cp "$p/tests/scale.test.mjs" "$d/$p/tests/"; cd "$d/$p"; node node_modules/typescript/bin/tsc -p tsconfig.build.json; node node_modules/tsdown/dist/run.mjs --log-level error; NO_COLOR=1 node node_modules/vitest/vitest.mjs run tests/scale.test.mjs --maxWorkers=1 --no-cache --retry=0 --reporter=verbose --diff.expand 2>&1 | perl -ne 'print "$1\n" if / > ((?:validate reads shared|identical resources).*) \d+ms$/; $e=$r=0 if /^ FAIL /; if (/^([-+ ]) +"\w+\.json",/) { $e++ unless $1 eq "+"; $r++ unless $1 eq "-" } print "parses: expected $e, received $r\n" if /expect\(work\.parses\)/; if (/^ +Tests +\d/) {print; $ok=1} END {exit 2 unless $ok}')`
  red: `(set -euo pipefail; p=packages/rush-config-plugin; d=$(mktemp -d "${TMPDIR:?}/schema.XXXXXXXX"); trap 'rm -rf -- "$d"' EXIT; git archive -- bd1a32f401030f5438273168f446368a3547fc90 "$p" | tar -xC "$d" --exclude=scale.test.mjs; mkdir -p "$d/common/temp"; cp -RP common/temp/node_modules "$d/common/temp/"; cp -RP "$p/node_modules" "$d/$p/"; cp "$p/tests/scale.test.mjs" "$d/$p/tests/"; cd "$d/$p"; node node_modules/typescript/bin/tsc -p tsconfig.build.json; node node_modules/tsdown/dist/run.mjs --log-level error; NO_COLOR=1 node node_modules/vitest/vitest.mjs run tests/scale.test.mjs --maxWorkers=1 --no-cache --retry=0 --reporter=verbose --diff.expand 2>&1 | perl -ne 'print "$1\n" if / > ((?:validate reads shared|identical resources).*) \d+ms$/; $e=$r=0 if /^ FAIL /; if (/^([-+ ]) +"\w+\.json",/) { $e++ unless $1 eq "+"; $r++ unless $1 eq "-" } print "parses: expected $e, received $r\n" if /expect\(work\.parses\)/; if (/^ +Tests +\d/) {print; $ok=1} END {exit 2 unless $ok}')`
  expect: "parses: expected 2, received 4"

## Verification

On 2026-12-13 the contributor ran the same control offline against both Git
archives (Linux x86_64, Node 26.12.1). The scale tests count calls to
`readText` and `parseJson` through the built client. The filter counts
filenames in Vitest's expanded parse diffs on failure. On success the tests
assert the exact ordered lists directly.

- `receipts/evidence/schema-cache-parsing/base.txt`: exit 1, 8 passed and 2
  failed. The shared pair parsed 4 times instead of 2. The distinct-path case
  parsed 24 times instead of 12 across two invocations.
- `receipts/evidence/schema-cache-parsing/head.txt`: exit 0, all 10 passed.
  Reads stayed at 4 and 24; the corresponding parse counts were 2 and 12.
- `packages/rush-config-plugin/tests/read.test.mjs`: both focused cases passed
  in a separate candidate build using
  `node node_modules/vitest/vitest.mjs run tests/read.test.mjs --maxWorkers=1 --no-cache --retry=0 -t "validate notices a shared schema resource changed between projects|earlier schema errors take precedence over an unreadable fragment" --reporter=json`.

## Accepted risks

- Owner: plugin maintainers. Reads and hashing still run on hits to detect
  changed inputs. A later read failure can trigger parsing of earlier sources
  to preserve diagnostic order.
- `packages/rush-config-plugin/tests/scale.test.mjs` adds `vi` to the import
  containing `expect`. No assertion was removed. The counters depend on the
  built client's module boundaries and may need updating if those change.

## Confidence

The control isolates redundant parses, not elapsed time. The focused read
checks cover resource changes between projects and a missing fragment after
invalid inputs. The full repository suite and CI matrix were not run here.

## Reviewer Guidance

Check that the lookup uses every resource path and digest, including the
optional fragment. Compare the order of checks on a miss with the error path
when a later source cannot be read. Neither path should reread an earlier file.
