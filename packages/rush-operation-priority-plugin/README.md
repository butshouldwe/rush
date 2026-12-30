# @butshouldwe/rush-operation-priority-plugin

A [Rush](https://rushjs.io) plugin that starts the longest operations of a phased command first,
budgets multi-worker execution concurrency slots independently of sort priority (`slotWeights`),
auto-gates overrides on low-parallelism runs (`minParallelism`), spreads low-fan-out cobuild leaves
deterministically across matrix runners (`cobuildJitter`), and adds `rush operation-priority` for
validation, critical-path explanation, and telemetry configuration generation.

## Why

Rush starts the ready operation with the highest _critical path length_: its own `weight` plus
the longest chain of operations that depend on it. Leaf operations such as tests, lints, or
typechecks have no dependents, so every one of them scores 1 and Rush breaks ties by insertion
order. When a run has more ready suites than concurrency slots, a long suite can start near the
end and stretch the step's tail.

`weight` in `rush-project.json` cannot solve both problems on its own because Rush uses that single
field for two different things:

1. **Queue sort key** (`criticalPathLength` in `AsyncOperationQueue`), where you want expected
   duration in seconds (`191`, `157`, `64`, …) uncapped by `--parallelism`, and
2. **Execution concurrency slot cost** (`Async.forEachAsync(..., { concurrency: graph.parallelism, weighted: true })`),
   where you want `1` slot for single-threaded tasks or `2`–`3` slots for multi-worker test suites
   so simultaneous heavy suites do not oversubscribe CPU cores.

This plugin separates the two knobs cleanly:

- `priorities` sets the queue sort weight in whole seconds before `AsyncOperationQueue` computes
  critical paths, and
- `slotWeights` sets `Math.min(maxParallelism, slotWeight ?? previousWeight)` right before
  execution begins, budgeting concurrency slots without altering the sorted dispatch order.

## How it works

Rush runs a phased command as an `OperationGraph`. For each iteration it creates one
`OperationExecutionRecord` per operation, copying the operation's weight onto it (`0` for a no-op,
else capped at the parallelism), then builds an `AsyncOperationQueue` sorted by
`criticalPathLength`. The plugin taps the graph through `onGraphCreatedAsync`:

| Graph hook                    | When                                                                  | What the plugin does                                                                                                                           |
| ----------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `configureIteration`          | after Rush creates the execution records, before it builds the queue | checks `minParallelism`; sets each listed record's `weight` to its expected duration in seconds (plus optional `cobuildJitter` on low-fan-out ops) |
| `beforeExecuteIterationAsync` | after the queue is sorted, before anything is dispatched              | sets each tracked record's `weight` to `Math.min(maxParallelism, slotWeight ?? previousWeight)`, and verifies that Rush ordered listed ops     |

Raising only the listed operation is enough: Rush adds a consumer's `criticalPathLength` to its
dependencies, so the build a prioritized test waits for, and the builds upstream of it, inherit
the priority automatically. Disabled records, no-ops, and running-iteration extensions are left
alone.

When active, the plugin prints one summary line per iteration:

```
[operation-priority] Longest first: app-web (test), @scope/ui-kit (test), docs-site (test) and 12 more
```

When `graph.parallelism < minParallelism` (for example `rush test -p 4` on a laptop when
`minParallelism` is `6`), overrides auto-skip cleanly with one diagnostic note:

```
[operation-priority] Skipped: parallelism 4 is below minParallelism 6.
```

## Install

Add the package to a `rush-plugins` autoinstaller and register the plugin:

```jsonc
// common/autoinstallers/rush-plugins/package.json
{
  "name": "rush-plugins",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "@butshouldwe/rush-operation-priority-plugin": "0.2.0"
  }
}
```

```jsonc
// common/config/rush/rush-plugins.json
{
  "plugins": [
    {
      "packageName": "@butshouldwe/rush-operation-priority-plugin",
      "pluginName": "rush-operation-priority-plugin",
      "autoinstallerName": "rush-plugins"
    }
  ]
}
```

Then run `rush update-autoinstaller --name rush-plugins` and `rush update`. One registration
enables both phased-command scheduling and the `rush operation-priority` diagnostics command.

## Configure

`common/config/rush-plugins/rush-operation-priority-plugin.json`. A JSON Schema is published inside
the package at `schemas/rush-operation-priority-plugin.schema.json` for editor validation (the
plugin manifest intentionally declares no `optionsSchema`, so a missing file turns the plugin off
with a warning in phased commands rather than refusing `rush install`).

```json
{
  "$schema": "../../autoinstallers/rush-plugins/node_modules/@butshouldwe/rush-operation-priority-plugin/schemas/rush-operation-priority-plugin.schema.json",
  "supportedRushVersions": ["5.181.0", "5.182.1", "5.183.0"],
  "source": "p50 non-cached duration per project, CI, 14 days to 2026-12-21",
  "minParallelism": {
    "_phase:test": 6
  },
  "cobuildJitter": {
    "enabled": true,
    "maxJitterSeconds": 3,
    "fanOutThreshold": 3
  },
  "priorities": {
    "_phase:build": {
      "@scope/ui-kit": 75,
      "app-web": 60
    },
    "_phase:test": {
      "app-web": 191,
      "@scope/ui-kit": 157,
      "docs-site": 64
    }
  },
  "slotWeights": {
    "_phase:test": {
      "app-web": 3,
      "@scope/ui-kit": 3,
      "docs-site": 2
    }
  }
}
```

| Field                   | Meaning                                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supportedRushVersions` | Rush versions verified with `src/rushLibContract.test.ts` (see Upgrading Rush). On any unlisted version, phased-command overrides stay off and warn once on commands that run a configured phase.       |
| `priorities`            | Expected duration in whole seconds, by phase name, then by package name. Higher starts first. Values of `1` or less are ignored.                                                                        |
| `slotWeights`           | Optional. Execution concurrency slot cost (`>= 1`), by phase name, then by package name. Restored as `Math.min(maxParallelism, slotWeight ?? previousWeight)` right before operations dispatch.         |
| `minParallelism`        | Optional. Positive integer (`6`) or per-phase map (`{ "_phase:test": 6 }`). When `graph.parallelism < minParallelism`, overrides for that phase auto-skip with a concise `[operation-priority] Skipped` note. |
| `cobuildJitter`         | Optional. `boolean` or `{ enabled?, maxJitterSeconds?, fanOutThreshold? }`. When `RUSH_COBUILD_CONTEXT_ID` and `RUSH_COBUILD_RUNNER_ID` are set, applies deterministic `fnv1a("${runnerId}:${pkg}")` jitter (`±3s` default) to low-fan-out operations (`consumers < 3`) while keeping shared high-fan-out ancestors strictly unjittered. |
| `source`                | Optional. Provenance note describing where the durations came from.                                                                                                                                     |

## Diagnostics & Telemetry CLI (`rush operation-priority`)

`rush operation-priority` runs in-process as a `globalPlugin` command (`0` success, `1`
`--json-file` could not be written, `2` usage, configuration, or validation error):

```bash
# Verify every phase, package, and non-empty phase script in rush-operation-priority-plugin.json
rush operation-priority --validate

# Aggregate Rush operation telemetry JSONs (p50 non-cached durations) into a ready-to-apply config
rush operation-priority --from-telemetry common/temp/telemetry --min-seconds 10

# Inspect computed critical-path lengths, slotWeights, and top bottleneck chains
rush operation-priority --explain --command test --parallelism 16 --top 10

# Machine-readable JSON output or non-clobbering result envelope ({ status, exitCode, data })
rush operation-priority --explain --command test --json
rush operation-priority --explain --command test --json-file common/temp/priority-explain.json
```

`--from-telemetry <dir>` ignores `FromCache`, `Skipped`, `NoOp`, `Blocked`, `Aborted`, and cobuilt
(`wasExecutedOnThisMachine: false`) entries so cached runs never skew `p50` medians toward zero,
and filters against current `rush.json` projects and `package.json` phase scripts so its output
immediately passes `rush operation-priority --validate`.

## Upgrading Rush

The plugin relies on eight facts about Rush, checked by `src/rushLibContract.test.ts` against real
`@microsoft/rush-lib` (including synthetic-mutation failure checks and live `OperationGraph`
execution):

1. `AsyncOperationQueue` computes `criticalPathLength` from each record's `weight` when built, and
   carries a consumer's length to its dependencies;
2. `OperationExecutionRecord` copies its initial weight from the operation, capped at parallelism;
3. `configureIteration` receives the execution records before `AsyncOperationQueue` is built;
4. `AsyncOperationQueue` is built before `beforeExecuteIterationAsync` runs;
5. a phased command calls `runAnyPhasedCommand` before creating operations and passes `phaseSelection`;
6. `OperationGraph` exposes `parallelism: number` and dispatches `executionQueue` via weighted
   `Async.forEachAsync` with `concurrency: graph.parallelism`;
7. `Async.forEachAsync` reads `record.weight` at dispatch time, clamps `Math.min(weight, concurrency)`,
   and enforces `concurrentUnitsInProgress + weight <= concurrency`;
8. `OperationExecutionRecord` populates `consumers` before `configureIteration` runs.

Verified against Rush 5.181.0, 5.182.0, 5.182.1 and 5.183.0. Earlier versions fail the contract tests:

| Rush                         | Fails                                                                     |
| ---------------------------- | ------------------------------------------------------------------------- |
| 5.166.0, 5.172.0 to 5.177.2  | facts 1 to 3                                                              |
| 5.178.1, 5.179.0             | facts 1 and 3                                                             |
| 5.180.0                      | fact 1: a consumer's critical path length does not reach its dependencies |

## Package shape

- Zero runtime dependencies.
- Built to CommonJS (`dist/index.cjs`) so Rush can `require()` its entry point on every Node 22+
  release.
- Loaded on phased commands and on `rush operation-priority` from a single registration in
  `rush-plugins.json`.

## License

MIT
