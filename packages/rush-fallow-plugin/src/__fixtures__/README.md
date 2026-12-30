# Recorded fallow output fixtures

Real output of the pinned `fallow` binary (4.1.0; `protocol_version` 1,
combined/dead-code/architecture/duplication/health `schema_version` 1),
recorded 2026-12-30 from a throwaway single-package project planted with:
two ~44-line identical functions (clone detection), `src/orphan.js` (unused
file), two dead re-exports plus one dead local export in `src/index.js`, and
an unused `ms` dependency. Absolute paths were not present in the raw output
(fallow already emits repo-relative paths for the sections this plugin reads),
so no path-scrubbing step was needed for this recording; if a future version
leaks an absolute path, scrub it to `<fixture-project>` before committing.

- `fallow-4.1.0-combined.json` — `fallow --report-only --format json --quiet --pretty`
  (unified v4 `dead_code` and `architecture` sections with `findings[]` and
  `summary.by_rule`, `duplication` with `clone_families`/`stats`/`findings`,
  `health.summary` with numeric metrics plus `by_rule` and string `coverage_model`).
  `--report-only` keeps exit 0 when findings exist so collection never fails on gates.
- `fallow-4.1.0-dead-code.json` — `fallow dead-code --report-only --format json --quiet --pretty`
  (standalone `dead-code` envelope with top-level `total_findings`, `summary`, and `findings[]`).

## Exact project layout (reproduce this precisely — see "why" below)

```
package.json      # "type": "module", "main": "src/entrypoint.js", deps: { "ms": "<any>" }
src/entrypoint.js  # imports './index.js' (side-effect only) + named imports
                    # of processAll from alpha.js and processEverything from
                    # beta.js (so alpha/beta's declarations count as used,
                    # but index.js's re-exports of the same names do not)
src/index.js       # export { processAll } from './alpha.js';
                    # export { processEverything } from './beta.js';
                    # export function deadOne() { ... }   (local dead export)
src/alpha.js        # function compute(x) { return x * 2 + 1; }; export function processAll() { <44-line loop> }
src/beta.js         # function compute(x) {...}; export function processEverything() { <same 44-line loop> }
src/orphan.js        # export const nothing = 1;  (the unused file)
```

The project must be a git repo (`git init` + one commit) — fallow's
`health.hotspot_summary` block is only emitted when it can find a git
history; without it the block is silently absent and the fixture diverges
from production repos (which are always git repos).

**Why the extra `entrypoint.js` indirection**: fallow auto-marks a resolved
package entry file's *own* exports as used (unless `--include-entry-exports`
is passed — not used here, to keep the recording command identical to what
the plugin's `scan.ts` invokes). Making `src/index.js` itself the `main`
collapses the re-export findings to zero. Routing `main` through a separate
`entrypoint.js` that (a) imports `index.js` only for its side effects and
(b) imports the underlying `alpha.js`/`beta.js` exports directly reproduces
the intended shape: `index.js`'s two re-exports and its local `deadOne` are
flagged as unused, while `alpha.js`/`beta.js` stay clean (their exports are
genuinely consumed, just not through `index.js`).

The 4.1.0 recording was made from a rebuild of the exact 3.58.0 project layout
(verified byte-for-byte identical against `fallow-3.58.0-combined.json` under
fallow 3.58.0 apart from `elapsed_ms` and `analysis_run_id`).

Regenerate after a fallow upgrade: rebuild this exact project layout, run
both commands with the new pinned binary from the project root, scrub any
absolute paths that appear, rename the two files to
`fallow-<newversion>-*.json`, and update `rollup.realoutput.test.ts`
(fixture filenames, the `fallowVersion` fixture string, and any assertions
whose shape moved).
