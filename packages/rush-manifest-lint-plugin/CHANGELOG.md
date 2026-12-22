# Change Log - @butshouldwe/rush-manifest-lint-plugin

This log was last generated on Tue, 22 Dec 2026 12:11:06 GMT and should not be manually modified.

## 0.1.0
Tue, 22 Dec 2026 12:11:06 GMT

### Minor changes

- First release: add `@butshouldwe/rush-manifest-lint-plugin`, an in-process Rush plugin providing `rush manifest-lint` and `rush manifest-format` across `--all`, `--staged`, `--changed` (`--base`, `--fetch`), and `--project` scopes with `--json` and non-clobbering `--json-file` output. Validates `workspaceProtocol`, single-pass `noDuplicateKeys`, `forbiddenFields`, `bannedDependencies`, `dependencyVersions`, `packageNaming`, `requiredScripts`, and `sortOrder`, while safely rewriting partially staged `package.json` index blobs without touching unstaged working-tree edits.

