# Change Log - @butshouldwe/rush-operation-priority-plugin

This log was last generated on Mon, 14 Dec 2026 14:02:41 GMT and should not be manually modified.

## 0.1.2
Mon, 14 Dec 2026 14:02:41 GMT

### Patches

- When the plugin is off only because the repo's Rush version is not in supportedRushVersions, it now prints its "Off" warning only in commands that run a phase listed in priorities, such as rush test, and stays quiet in the rest, such as rush build. Options it cannot use, an empty supportedRushVersions and a Rush version it cannot read still warn in every phased command.

## 0.1.1
Sat, 12 Dec 2026 03:56:22 GMT

### Patches

- Say why the plugin is off only in phased commands. rush install, rush list and other plugins' commands no longer print the Off warning.
- Report "Longest first" only when Rush ordered the operations. On a Rush that does not carry a test's priority to its build, such as 5.180.0, the plugin now prints its "did not order" warning. On Rush 5.177.2 and older, which have no operation graph hooks, a phased command no longer fails: the plugin prints one "Off" warning instead.

## 0.1.0
Fri, 11 Dec 2026 04:25:30 GMT

### Minor changes

- First release: a Rush plugin that starts the longest operations of a phased command first, from a table of expected durations in common/config/rush-plugins/rush-operation-priority-plugin.json, and restores each operation's concurrency weight before anything is dispatched. Verified against Rush 5.181.0 and 5.182.1; off, with a warning, on any version not listed in supportedRushVersions, and when the options file is missing or invalid, while Rush runs as usual.

