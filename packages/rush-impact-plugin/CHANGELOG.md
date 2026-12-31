# Change Log - @butshouldwe/rush-impact-plugin

This log was last generated on Wed, 30 Dec 2026 22:51:35 GMT and should not be manually modified.

## 0.1.1
Wed, 30 Dec 2026 22:51:35 GMT

### Patches

- Correct the --base fallback order in command help and the README.

## 0.1.0
Tue, 22 Dec 2026 12:11:06 GMT

### Minor changes

- First release: add `@butshouldwe/rush-impact-plugin` (`rush impact`), an in-process `globalPlugin` command that computes impacted projects and `deploy-*.json` scenarios from Rush's loaded `RushConfiguration` and a single git diff (`--base`, `--staged`, `--fetch`, `--committed-only`). Supports longest-prefix segment-trie attribution for nested projects, configurable repo-wide root triggers, `rig.json` inheritance edges, closure modes (`direct`, `dependents`, `dependencies`, `both`), `--filter-script` / `--filter-tag` / `--filter-category`, non-clobbering `--json-file` envelopes, and `--github-output` matrices.

