# @butshouldwe/rush-operation-priority-plugin

A [Rush](https://rushjs.io) plugin that starts the longest operations of a phased command first,
so a big `rush test` does not end with one long suite that started late. It changes the order in
which Rush starts operations, not how many run at once.

## Why

Rush starts the ready operation with the highest _critical path length_: its own `weight` plus
the longest chain of operations that depend on it. Test operations usually have no dependents, so
every one of them scores 1 and Rush breaks the tie by insertion order. When a run has more test
suites than concurrency slots, a long suite can be one of the last to start, and the step ends
when it does.

`weight` in `rush-project.json` cannot fix this. The same number is also how many concurrency
slots an operation takes, and Rush caps it at the run's parallelism, so a large weight takes slots
away from other operations and every capped suite ties again.

This plugin raises the sort key without touching the slot count. It helps runs that are bound by
slots (more ready suites than parallelism). A run bound by its single longest suite does not get
shorter, because that suite already starts at once. This README publishes no speed-up figure:
none has been measured in this repository yet.

## How it works

Rush runs a phased command as an operation graph. For each iteration it creates one execution
record per operation, copying the operation's weight onto it (0 for a no-op, else capped at the
parallelism), then builds a queue that sorts the records by critical path length. The plugin taps
the graph through `onGraphCreatedAsync`:

| Graph hook                    | When                                                                  | What the plugin does                                                                                                |
| ----------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `configureIteration`          | after Rush creates the execution records, before it builds the queue | sets each listed record's `weight` to its expected duration in seconds, so the queue sorts longest first            |
| `beforeExecuteIterationAsync` | after the queue is sorted, before anything is dispatched              | puts back the weight Rush gave each record, and checks that Rush ordered the listed operations                      |

It raises the record rather than the operation because Rush would cap an operation's weight at
the parallelism, and every listed suite would then tie. It raises only the listed operation: Rush
adds a consumer's critical path length to its dependencies, so the build a prioritized test waits
for, and the builds upstream of it, inherit the priority. Disabled records and no-ops are left
alone, and so is an iteration that Rush extends while it is already dispatching, since its queue
is already sorted.

It prints one line per iteration, for example:

```
[operation-priority] Longest first: app-web (test), @scope/ui-kit (test), docs-site (test) and 12 more
```

If Rush did not order them, it prints a warning instead: either a listed operation's critical
path length does not reflect its priority, or an operation it waits for, such as its build, did
not inherit it, so it would still start late. Concurrency weights are restored either way. On a
Rush version not listed in `supportedRushVersions`, the plugin is off and says so in the commands
it would have ordered.

## Install

Add the package to a `rush-plugins` autoinstaller and register the plugin:

```jsonc
// common/autoinstallers/rush-plugins/package.json
{
  "name": "rush-plugins",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "@butshouldwe/rush-operation-priority-plugin": "^0.1.0",
  },
}
```

```jsonc
// common/config/rush/rush-plugins.json
{
  "plugins": [
    {
      "packageName": "@butshouldwe/rush-operation-priority-plugin",
      "pluginName": "rush-operation-priority-plugin",
      "autoinstallerName": "rush-plugins",
    },
  ],
}
```

Then `rush update-autoinstaller --name rush-plugins` and one `rush update`. Rush loads the plugin
for every command. It acts only in phased commands, and only on phases its options list.

## Configure

`common/config/rush-plugins/rush-operation-priority-plugin.json`. Without it, or with a value the
plugin cannot use, the plugin is off: each phased command (`rush build`, `rush test`, …) prints one
warning that says why, other commands (`rush install`, `rush list`, other plugins' commands) print
nothing, and Rush runs every command as if the plugin were not installed.

A Rush version missing from `supportedRushVersions` is not a mistake in the file: it is how a repo
keeps the plugin off on a Rush release it has not verified. So the plugin says so only where it
would have acted, in a command that runs a phase listed in `priorities`: `rush test` prints the
`Off:` warning once, and `rush build` prints nothing. An empty `supportedRushVersions`, or a
`rush.json` whose version the plugin cannot read, still warns in every phased command.

The plugin checks the file itself rather than through an `optionsSchema` in its manifest: Rush
refuses every command, `rush install` included, when a plugin that loads for every command
declares a schema and its options file is missing.

```json
{
  "supportedRushVersions": ["5.181.0"],
  "source": "median test duration per project, CI, 14 days to 2026-12-01",
  "priorities": {
    "_phase:test": {
      "app-web": 191,
      "@scope/ui-kit": 157,
      "docs-site": 64
    }
  }
}
```

| Field                   | Meaning                                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `supportedRushVersions` | Rush versions whose scheduler you have verified with the contract tests (see Upgrading Rush). Any other: off, see above.      |
| `priorities`            | Expected duration in whole seconds, by phase name, then by package name. Higher starts first. Values of 1 or less are ignored. |
| `source`                | Optional. Where the durations came from, so the next person can refresh them.                                                 |

Only the order matters, so rounded medians are enough. List the suites that are long enough to
end a run late (for example a median of 20 s or more); everything unlisted keeps Rush's own order.
Any source of per-operation durations works: your CI's Rush telemetry, timing logs, or a few
`rush test --timeline` runs.

## Upgrading Rush

The plugin relies on five facts about Rush. `src/rushLibContract.test.ts` checks them against the
rush-lib the repo's checked-in installer runs:

1. the queue sorts records by a critical path length computed from their weights when it is
   built, and carries a consumer's length to its dependencies;
2. a record copies its weight from the operation when it is created;
3. `configureIteration` receives the records before the queue is built;
4. the queue is built before `beforeExecuteIterationAsync`;
5. a phased command calls `runAnyPhasedCommand` before it creates its operations, and passes the
   create-operations hook the phases it selected. Every release in the table below passes this
   one too, so on those the `Off:` warning is scoped the same way.

Verified against Rush 5.181.0, 5.182.0 and 5.182.1. Earlier versions fail the contract tests, so
this plugin does not support them:

| Rush                         | Fails                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| 5.166.0, 5.172.0 to 5.177.2  | facts 1 to 3                                                                         |
| 5.178.1, 5.179.0             | facts 1 and 3                                                                        |
| 5.180.0                      | fact 1: a consumer's critical path length does not reach its dependencies            |

If you list such a version anyway, Rush does not start the listed operations early. On 5.178.1 to
5.180.0 the plugin prints the warning above rather than a `Longest first` line. Rush 5.177.2 and
older have no operation graph hooks, so there the plugin prints one `Off:` warning naming the
missing hook and leaves the run as it is. To verify a new Rush version, clone this repository, set its
`rushVersion` in `rush.json`, run `node common/scripts/install-run-rush.js test --to
@butshouldwe/rush-operation-priority-plugin`, and add the version to your `supportedRushVersions` once
the contract tests pass.

## Package shape

- No runtime dependencies. The Rush types it touches are declared structurally in `src/index.ts`.
- Built to CommonJS (`dist/index.cjs`) on purpose: Rush loads a plugin's `entryPoint` with
  `require()`, and `require()` of an ES module needs Node 22.12 or later, while this family
  supports every Node 22. The plugins in this repository that add commands ship their API as ES
  modules and a separate CommonJS entry point (`dist/plugin.cjs`) for Rush. This one has nothing
  that needs ESM, so the whole package is CommonJS and its entry point is its main.
- Rush loads it for every command, since it has no associated commands, and it acts only inside
  phased commands. Loading it reads one small file and no dependencies.

## License

MIT
