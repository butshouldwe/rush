# Change Log - @butshouldwe/rush-operation-priority-plugin

This log was last generated on Fri, 11 Dec 2026 04:25:30 GMT and should not be manually modified.

## 0.1.0
Fri, 11 Dec 2026 04:25:30 GMT

### Minor changes

- First release: a Rush plugin that starts the longest operations of a phased command first, from a table of expected durations in common/config/rush-plugins/rush-operation-priority-plugin.json, and restores each operation's concurrency weight before anything is dispatched. Verified against Rush 5.181.0 and 5.182.1; off, with a warning, on any version not listed in supportedRushVersions, and when the options file is missing or invalid, while Rush runs as usual.

