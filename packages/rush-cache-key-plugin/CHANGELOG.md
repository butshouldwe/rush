# Change Log - @butshouldwe/rush-cache-key-plugin

This log was last generated on Wed, 30 Dec 2026 22:51:35 GMT and should not be manually modified.

## 0.1.2
Wed, 30 Dec 2026 22:51:35 GMT

### Patches

- Support Rush 5.183.0 outputless plugin operations without rush-project.json in cacheable and cacheDisabled telemetry metadata.

## 0.1.1
Tue, 22 Dec 2026 02:57:34 GMT

### Patches

- Record `cacheable` and `cacheDisabled` booleans alongside `stateHash` and `cacheEntryId` when the build cache is enabled (following Rush's `runner.cacheable` and `RushProjectConfiguration.getCacheDisabledReason` over `inputsSnapshot`), so telemetry queries can separate real cache misses from operations whose caching was disabled by configuration; and add optional `phases` scoping with phase-scoped `Off:` diagnostic parity with `rush-operation-priority-plugin`.

## 0.1.0
Fri, 18 Dec 2026 17:43:33 GMT

### Minor changes

- First release: a Rush plugin that adds each operation's state hash, and its build cache entry ID when the build cache is on, to the operation results in Rush's own telemetry. It reads the keys in configureIteration, so blocked operations are covered, and writes them in beforeLog, so they land in Rush's own records. It never fails a command: a problem becomes one warning. Verified against Rush 5.181.0 and 5.182.1; off, with a warning in phased commands, on any version not listed in supportedRushVersions in common/config/rush-plugins/rush-cache-key-plugin.json.

