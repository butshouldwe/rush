# @butshouldwe/rush-cache-key-plugin

A [Rush](https://rushjs.io) plugin that writes each operation's cache key into Rush's own
telemetry. Every entry in `operationResults` gains the operation's state hash and, when the build
cache is on, the build cache entry ID that Rush reads and writes for it.

## Why

Rush's telemetry says how each operation ended (`SUCCESS`, `FROM CACHE`, `BLOCKED`, …) and how long
it took, but not which inputs it ran on. Without the key you cannot tell why an operation missed
the cache, whether a branch rebuilt something it had already built, or whether two runs did the
same work. With it, those are queries:

- **A restored operation and an executed one with the same key** prove the cache works for that
  project and phase.
- **The same key executed twice** on the same branch warrants checking cache eligibility,
  reads, writes, and availability; it does not by itself prove that a cache write failed.
- **Different keys for the same commit** mean the inputs are not what you think (an environment
  variable, a tool version, a generated file).

## What it writes

Rush writes one JSON file per command under `common/temp/telemetry/`. With the plugin, each
operation result carries its state hash and, when the build cache is on, its cache entry ID and
cacheability posture:

```jsonc
// From `rush build`, with "cacheEntryNamePattern": "[projectName:normalize]-[phaseName:normalize]-[hash]"
{
  "name": "build",
  "result": "Succeeded",
  "operationResults": {
    "@scope/ui-kit (build)": {
      "startTimestampMs": 1334.5,
      "endTimestampMs": 1462.9,
      "nonCachedDurationMs": 2927.8,
      "wasExecutedOnThisMachine": true,
      "result": "FROM CACHE",
      "dependencies": [],
      "stateHash": "4b93c237e0efba9f1f20bccc9d6560d1d9762ace",
      "cacheEntryId": "scope+ui-kit-_phase_build-bb7e94b80645770ca57a72a6e8bb2a9209e0d8c4",
      "cacheable": true,
      "cacheDisabled": false
    }
  }
}
```

| Field           | What it is                                                                                                                                                                                                                                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stateHash`     | `getStateHash()`: Rush's hash of every input to the operation (tracked files, dependencies' hashes, parameters, declared environment variables and files). It does not change with the cache configuration.                                                                                                     |
| `cacheEntryId`  | The build cache entry ID: your `cacheEntryNamePattern` around a hash of the state hash salted with Rush's build cache version and your `cacheHashSalt` (with no pattern, that hash alone). It is the key Rush reads and writes. It changes when a Rush upgrade bumps the build cache version, or when you change the salt, and `stateHash` does not. |
| `cacheable`     | `true` when Rush allows this operation to use the build cache (`runner.cacheable` is `true` and Rush reports no `cacheDisabledReason`).                                                                                                                                                                         |
| `cacheDisabled` | `true` when project or phase configuration disabled caching (`disableBuildCacheForOperation`, `disableBuildCacheForProject`, missing `rush-project.json` unless Rush 5.183.0+ allows an explicitly outputless plugin operation, unconfigured phase, hotlinked subspace, or tracked files inside an output folder). `false` for non-cacheable no-op runners, which have no output to cache. |

`cacheEntryId`, `cacheable`, and `cacheDisabled` are left out when the command runs without the
build cache (the repo has none configured, or `buildCacheEnabled` is false). With `cacheable` and
`cacheDisabled`, telemetry queries can tell a real cache miss (`cacheable: true`) apart from an
operation whose configuration turned caching off (`cacheDisabled: true`). A cache entry ID is not
proof of eligibility or of a cache write. When the active Rush host's eligibility helper is
unavailable and an outputless operation has no project configuration, the plugin can still record
its state hash and cache entry ID, but omits both posture fields unless the operation explicitly
opts out of caching. An omitted posture means unknown, not cacheable or disabled.

Every operation in the entry is covered, including operations Rush blocked because a dependency
failed: those never reach `afterExecuteOperationAsync`, which is why the plugin does not read the
keys there.

## How it works

The plugin taps the operation graph through `onGraphCreatedAsync`, whose context carries the build
cache configuration:

| Graph hook           | When                                                                                         | What the plugin does                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `configureIteration` | after Rush creates the iteration's execution records and has read each one's state hash     | reads each non-silent record's state hash, and derives its cache entry ID with `getCacheEntryId`, the call Rush's cache makes |
| `beforeLog`          | after the iteration, on the telemetry entry Rush is about to write                           | copies the two fields onto each operation result, by operation name                                                           |

Rush writes the entry after the `beforeLog` taps return, so the fields land in Rush's own file, in
the same record as the result and timings. Nothing else is written, and no other file has to be
matched up with Rush's.

**It never fails a command.** Rush fails the iteration when a `configureIteration` or `beforeLog`
tap throws, so each tap runs inside a guard. A problem becomes one warning per command, the
affected operations carry no key, and everything else runs as usual:

```
[cache-key] Could not read the state hash of 3 and the cache entry ID of 0 operation(s): Git is not available. Their telemetry records carry no cache key; the rest do.
```

A command whose telemetry entry names an operation the plugin did not see in `configureIteration`
gets a warning too: that is how a Rush release that changes the hook order shows up.

## Install

Add the package to a `rush-plugins` autoinstaller and register the plugin:

```jsonc
// common/autoinstallers/rush-plugins/package.json
{
  "name": "rush-plugins",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "@butshouldwe/rush-cache-key-plugin": "^0.1.0",
  },
}
```

```jsonc
// common/config/rush/rush-plugins.json
{
  "plugins": [
    {
      "packageName": "@butshouldwe/rush-cache-key-plugin",
      "pluginName": "rush-cache-key-plugin",
      "autoinstallerName": "rush-plugins",
    },
  ],
}
```

Then `rush update-autoinstaller --name rush-plugins` and one `rush update`. The repo needs
`"telemetryEnabled": true` in `rush.json`, or Rush writes no telemetry for the plugin to add to.

## Configure

`common/config/rush-plugins/rush-cache-key-plugin.json`:

```json
{
  "supportedRushVersions": ["5.182.1", "5.183.0"]
}
```

| Field                   | Meaning                                                                                                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supportedRushVersions` | Rush versions you have verified with the contract tests (see Upgrading Rush). On any other, it is off.                                                                      |
| `phases`                | Optional array of phase names (for example `["_phase:build", "_phase:test"]`) to scope cache-key annotation and deliberate `Off:` warnings to. Omit to cover every phase. |

Without the file, with an empty list, or with a value the plugin cannot use, the plugin is off:
each phased command (`rush build`, `rush test`, …) prints one warning that says why, other commands
(`rush install`, `rush list`) print nothing, and Rush runs every command as if the plugin were not
installed. When `phases` is set and the plugin is off only because the Rush version is not listed
in `supportedRushVersions`, the `Off:` warning is printed only in phased commands that run one of
the listed phases (matching `rush-operation-priority-plugin`).

The plugin checks the file itself rather than through an `optionsSchema` in its manifest: Rush
refuses every command, `rush install` included, when a plugin that loads for every command
declares a schema and its options file is missing.

## Upgrading Rush

`getStateHash()`, the graph hooks and the phased command hooks are `@alpha` in rush-lib, so a Rush
release can move them. `src/rushLibContract.test.ts` checks eleven facts against the rush-lib the
repo's checked-in installer runs, and each check is also run against a copy of rush-lib with its
fact removed, to show that it can fail:

1. an execution record has `getStateHash(): string`;
2. the operation graph has `configureIteration` and `beforeLog`;
3. `onGraphCreatedAsync` gets the context Rush created the operations with, which carries
   `buildCacheConfiguration` and `projectConfigurations`;
4. `BuildCacheConfiguration` has `buildCacheEnabled` and
   `getCacheEntryId({ projectName, phaseName, projectStateHash })`;
5. Rush reads every record's state hash, then calls `configureIteration` with the records;
6. Rush builds the telemetry entry from the same records, keyed by operation name;
7. `beforeLog` runs on that entry before it is written;
8. the build cache derives its entry ID with the same `getCacheEntryId` call the plugin makes;
9. the build cache is used only when `buildCacheEnabled` is set;
10. per-operation cacheability follows `runner.cacheable` and
    `RushProjectConfiguration.getCacheDisabledReason` (plus `getCacheDisabledReasonForProject` on
    Rush 5.183.0+) over `inputsSnapshot` tracked files; the plugin uses the active host's helper
    via the handoff Rush initializes for its SDK, so this works even when no projects have configuration;
11. a phased command calls `runAnyPhasedCommand` before creating operations with `phaseSelection`.

Verified against Rush 5.181.0, 5.182.1 and 5.183.0. Earlier releases have not been checked. To verify a new
release, set `rushVersion` in this repository's `rush.json` to it, run
`node common/scripts/install-run-rush.js install` and the package's tests, and add the version to
`supportedRushVersions` in your repo once they pass.

## License

MIT
