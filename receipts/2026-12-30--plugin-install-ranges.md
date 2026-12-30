---
slice: plugin-install-ranges
repository: butshouldwe/rush
branch: docs/plugin-install-ranges
pr: 0
created: "2026-12-30"
kind: fix
risk_surface:
  tier: execution-only
files:
  - common/changes/@butshouldwe/rush-impact-plugin/docs-plugin-install-ranges_2026-12-30-00-04-50.json
  - common/changes/@butshouldwe/rush-oxfmt-plugin/docs-plugin-install-ranges_2026-12-30-00-04-50.json
  - common/changes/@butshouldwe/rush-sbom-plugin/docs-plugin-install-ranges_2026-12-30-00-04-50.json
  - common/changes/@butshouldwe/rush-worktree-plugin/docs-plugin-install-ranges_2026-12-30-00-04-50.json
  - packages/rush-impact-plugin/README.md
  - packages/rush-impact-plugin/command-line.json
  - packages/rush-oxfmt-plugin/README.md
  - packages/rush-sbom-plugin/README.md
  - packages/rush-worktree-plugin/README.md
  - scripts/family-conventions.test.mjs
  - receipts/2026-12-30--plugin-install-ranges.md
  - receipts/evidence/plugin-install-ranges/base.txt
  - receipts/evidence/plugin-install-ranges/head.txt
depends_on: []
supersedes: []
gate_config: []
control:
  run: '(set -eo pipefail; d=$(mktemp -d); trap ''rm -rf -- "$d"'' EXIT; git archive "${REV:-HEAD}" packages | tar -xC "$d"; mkdir "$d/scripts"; cp scripts/family-conventions.test.mjs "$d/scripts/"; p=packages/rush-worktree-plugin; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d"; git init -q; git add packages; node --test --test-name-pattern="README install ranges" scripts/family-conventions.test.mjs 2>&1 | awk ''/does not include|^ℹ (pass|fail)|^✔ README/'')'
  base: 75dfdd75ea7014e68660ce4f7e84a952a856e84c
  head: 296ea2cb643c3b783feda303ea39e63a58dd8a35
  base_transcript: receipts/evidence/plugin-install-ranges/base.txt
  head_transcript: receipts/evidence/plugin-install-ranges/head.txt
probes:
  - name: head
    run: '(set -eo pipefail; d=$(mktemp -d); trap ''rm -rf -- "$d"'' EXIT; git archive "${REV:-HEAD}" packages | tar -xC "$d"; mkdir "$d/scripts"; cp scripts/family-conventions.test.mjs "$d/scripts/"; p=packages/rush-worktree-plugin; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d"; git init -q; git add packages; node --test --test-name-pattern="README install ranges" scripts/family-conventions.test.mjs 2>&1 | awk ''/does not include|^ℹ (pass|fail)|^✔ README/'')'
    transcript: receipts/evidence/plugin-install-ranges/head.txt
---

## Interpretation

In `butshouldwe/rush`, the new test reported `^0.4.0` excluding `0.11.0`, `^0.1.0` excluding `0.4.2` and `^0.2.0` excluding `0.4.1`.
The change targets the behavior described below without changing package versions directly.

## Decision

Update the worktree, oxfmt and sbom install examples. The family test now checks each plugin's own README dependency ranges against its package version, including exact pins.

Correct `impact --base` help and the README: `--base` takes priority, then `baseRef`, then the branch behind `origin/HEAD`, then Rush's locally resolvable default. Changing that order in code would change which projects CI selects.

## Invariants

Run in Bash after Rush install. The probe tests an archive with the candidate test and installed dependencies. It filters output and preserves the test exit status.

- Each matched plugin dependency range admits the package version.
  probe: `(set -eo pipefail; d=$(mktemp -d); trap 'rm -rf -- "$d"' EXIT; git archive "${REV:-HEAD}" packages | tar -xC "$d"; mkdir "$d/scripts"; cp scripts/family-conventions.test.mjs "$d/scripts/"; p=packages/rush-worktree-plugin; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d"; git init -q; git add packages; node --test --test-name-pattern="README install ranges" scripts/family-conventions.test.mjs 2>&1 | awk '/does not include|^ℹ (pass|fail)|^✔ README/')`
  red: `export REV=75dfdd75ea7014e68660ce4f7e84a952a856e84c; (set -eo pipefail; d=$(mktemp -d); trap 'rm -rf -- "$d"' EXIT; git archive "${REV:-HEAD}" packages | tar -xC "$d"; mkdir "$d/scripts"; cp scripts/family-conventions.test.mjs "$d/scripts/"; p=packages/rush-worktree-plugin; ln -s "$PWD/$p/node_modules" "$d/$p/node_modules"; cd "$d"; git init -q; git add packages; node --test --test-name-pattern="README install ranges" scripts/family-conventions.test.mjs 2>&1 | awk '/does not include|^ℹ (pass|fail)|^✔ README/')` expect: "does not include 0.11.0"

## Verification

Contributor run on Linux x86_64, Node 26.12.1, 2026-12-30 UTC.
The same command with `REV` set to each revision above exited 1 on the base and 0 on the implementation. See `receipts/evidence/plugin-install-ranges/base.txt` and `receipts/evidence/plugin-install-ranges/head.txt`.

`node --test scripts/family-conventions.test.mjs scripts/cli-smoke.test.mjs` passed all 30 tests.
- With two local remote-tracking refs, `Git.mergeBase` selected `origin/default` from `origin/HEAD` over `origin/rush`. An explicit `origin/rush` won. No base-selection code changed.

## Accepted risks

The test checks quoted dependency entries, not arbitrary shell install commands. It uses semver from the installed node-core-library package.

## Confidence

The control reproduced the reported failure using the candidate tests against the original files.
The fix passed the same assertions locally. Other operating systems depend on CI.

## Reviewer Guidance

Compare the README examples with package.json. Check the help order against Git.mergeBase, not the default branch name in a particular checkout.
Inspect the two transcripts alongside the focused test.
