# Change Log - @butshouldwe/rush-oxfmt-plugin

This log was last generated on Fri, 11 Dec 2026 04:25:30 GMT and should not be manually modified.

## 0.1.0
Fri, 11 Dec 2026 04:25:30 GMT

### Minor changes

- New plugin: `rush oxfmt` formats and `rush oxfmt-check` verifies files with oxfmt, for the whole repository, the staged files (`--staged`) or the files changed since a base branch (`--changed`, `--base <ref>`). Partially staged files are formatted in the index only. A set that oxfmt ignores entirely passes. Exit codes: 0 ok, 1 unformatted, 2 usage or configuration, 3 oxfmt failed. oxfmt is a peer dependency (`>=0.67.0 <1`; 0.67.0 is the first oxfmt whose bundled tinypool is outside two critical advisories). Commands run in-process through Rush's `globalPlugin` API, so Rush 5.172.0 or later is required.

