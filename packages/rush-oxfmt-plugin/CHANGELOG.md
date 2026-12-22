# Change Log - @butshouldwe/rush-oxfmt-plugin

This log was last generated on Tue, 22 Dec 2026 02:57:34 GMT and should not be manually modified.

## 0.4.2
Tue, 22 Dec 2026 02:57:34 GMT

### Patches

- Start oxfmt once on `rush oxfmt-check` (instead of running a configuration preflight process first), probing the configuration only when `--list-different` exits 1 without naming any file or when checking only partially staged index blobs; drop per-file `lstatSync` across tracked files on `--all` in favor of one `git diff-files --diff-filter=DT` pass; ask `git diff` which staged files `oxfmt --write` modified instead of buffering every staged file in memory before and after; and filter non-file entries before `git hash-object` in `--changed` so replaced or deleted working-tree paths never abort with git exit 128.

## 0.4.1
Fri, 18 Dec 2026 22:38:55 GMT

### Patches

- `--changed` no longer crashes git before 2.53.0 in a partial clone. The changed scope asked porcelain `git diff <merge-base>`, which reads a file's blob at the merge base to leave out a file whose stat data changed but whose content did not. In a blobless clone that blob is missing, and git before 2.53.0 can segfault fetching it (git commit 56d388e6ad9e), so the run failed with `git diff failed (exit signal)`. The scope now uses `git diff-index` and hashes those files itself: the same files as before, no blob read, nothing fetched, and the index is not written.

## 0.4.0
Fri, 18 Dec 2026 14:43:35 GMT

### Minor changes

- Add `defaultScope` and `--all`. `defaultScope` in the options file sets the scope of a `rush oxfmt` or `rush oxfmt-check` run that names none: `"all"` (the default, unchanged), `"staged"`, `"changed"`, or `"none"` to refuse it (exit 2). A repo that moves from a bare staged-only command sets `"staged"`, so a caller it misses, such as a git hook installed from an older commit, keeps formatting staged files instead of every file. `--all` names the whole repo explicitly, whatever `defaultScope` says.

## 0.3.3
Thu, 17 Dec 2026 20:30:09 GMT

### Patches

- Start oxfmt once on `rush oxfmt --staged`, where a commit that needed formatting started it three times: one `--write` now formats the staged files, with no configuration check or `--list-different` pass first, and only the files it changed are re-staged. If oxfmt fails on a batch, the files it formatted there stay unstaged and are listed.

## 0.3.2
Thu, 17 Dec 2026 13:33:59 GMT

### Patches

- Skip each autoinstaller's plugin store (`common/autoinstallers/*/rush-plugins/**`) by default, with the other Rush-managed paths. `rush update` copies every plugin's rush-plugin-manifest.json and command-line.json there byte for byte, so a repo whose formatter settings differ from a plugin author's failed the check on files it cannot keep formatted. `excludeRushManaged: false` still checks them.
- Matching paths against skip globs is cheaper: the globs are joined into one regular expression, so a path costs one match however many globs there are.
- Use less CPU and time on `--staged`: the check for partially staged files now compares only the staged files with the working tree, instead of statting every tracked file. What it reports is unchanged.

## 0.3.1
Wed, 16 Dec 2026 04:27:08 GMT

### Patches

- Use less CPU on `--changed` and staged checks: both working-tree diffs now stat files on one thread (`-c core.preloadIndex=false`) instead of git's parallel index preload. On a large repository that cut the `--changed` check's CPU by about a third and made it about 0.16 s (9%) slower. What the diffs report is unchanged.

## 0.3.0
Mon, 14 Dec 2026 18:09:42 GMT

### Minor changes

- Add `--fetch` to `rush oxfmt` and `rush oxfmt-check` (and to the alternate names): fetch the base ref's branch before taking the merge base, so a clone whose base ref is behind checks only the branch's own changes. Off by default: without it the plugin still never touches the network. A failed fetch warns and checks against the local ref.

## 0.2.1
Sun, 13 Dec 2026 06:16:12 GMT

### Patches

- Report interrupted formatter runs as failures and restage only successful write batches.

## 0.2.0
Sat, 12 Dec 2026 03:56:22 GMT

### Minor changes

- Add a second plugin entry, `rush-oxfmt-plugin-alternate-names`, with the commands `rush oxfmt-plugin` and `rush oxfmt-plugin-check`, for a repo whose own command-line.json already defines `oxfmt` or `oxfmt-check`; document both paths for such a repo.

## 0.1.0
Fri, 11 Dec 2026 04:25:30 GMT

### Minor changes

- New plugin: `rush oxfmt` formats and `rush oxfmt-check` verifies files with oxfmt, for the whole repository, the staged files (`--staged`) or the files changed since a base branch (`--changed`, `--base <ref>`). Partially staged files are formatted in the index only. A set that oxfmt ignores entirely passes. Exit codes: 0 ok, 1 unformatted, 2 usage or configuration, 3 oxfmt failed. oxfmt is a peer dependency (`>=0.67.0 <1`; 0.67.0 is the first oxfmt whose bundled tinypool is outside two critical advisories). Commands run in-process through Rush's `globalPlugin` API, so Rush 5.172.0 or later is required.

