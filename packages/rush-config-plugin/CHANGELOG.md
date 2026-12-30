# Change Log - @butshouldwe/rush-config-plugin

This log was last generated on Wed, 30 Dec 2026 22:51:35 GMT and should not be manually modified.

## 0.6.1
Wed, 30 Dec 2026 22:51:35 GMT

### Patches

- Bump runtime dependencies (@rushstack/rush-sdk 5.183.0, @rushstack/rig-package 0.7.4, ajv 8.21.0).

## 0.6.0
Tue, 22 Dec 2026 02:57:34 GMT

### Minor changes

- Replace the `effect` runtime dependency with zero-dependency TypeScript `Result` and input-validation primitives (`getResult`, `explainResult`, `discoverResult`, `validateResult`, `previewCandidatesResult`, `previewEditsResult`, `applyEditsResult`, `editStatusResult`, and `AbortSignal` cancellation on `applyEdits`), lazy-load `Ajv2020`, authoring, candidate, built-in Rush-pack, and semantic-validator modules on demand, and lazily verify only the queried project's `package.json` on single-project `get`, `explain`, and project-scoped `validate` calls.

## 0.5.0
Mon, 14 Dec 2026 18:09:42 GMT

### Minor changes

- A client's get and explain read workspace metadata once and reuse it while rush.json, the registry and the asked project's package.json are unchanged, instead of rereading every package.json on each call. Another project's package.json is checked by the next fresh read and by every validate and discover. A get of a project without the domain's document no longer resolves the missing path, which walked its ancestors twice.

## 0.4.1
Sun, 13 Dec 2026 06:16:12 GMT

### Patches

- Avoid reparsing shared schemas when their paths and contents are unchanged within an operation.

## 0.4.0
Sat, 12 Dec 2026 03:56:22 GMT

### Minor changes

- Validation results carry counts of passed, failed and absent targets, the built-in rush: ones included, and list the absent ones. A validation whose every selected document is absent now fails with NOTHING_VALIDATED (exit 2) unless --allow-empty is set. New --require-present reports each absent document of a registered domain as DOCUMENT_ABSENT.
- Add --json-file <file> to every config command: it writes the JSON result to a new file, never overwritten, and prints its path; the result now records exitCode. --result-file stays for one release as a deprecated alias of --json-file.
- Domains can govern a tool's own json or jsonc file directly: set format to json or jsonc, and the whole file is validated against the registered schema with no envelope. Native domains are read-only for authoring (NATIVE_READ_ONLY) and read a rig profile's copy only with resolution rig. discover reports each domain's format.
- Add built-in rush:rush-project and rush:deploy domains, which check Rush's own configuration with Rush's own loaders and need no registration. A missing registry is now an empty one. The plugin now depends on @rushstack/rush-sdk, which only config-validate and config-discover load, through Rush.

## 0.3.2
Fri, 11 Dec 2026 16:09:00 GMT

### Patches

- Look up admitted validator and schema packages directly under the rush-plugins autoinstaller node_modules instead of resolving them through parent folders.

## 0.3.1
Fri, 11 Dec 2026 04:25:30 GMT

### Patches

- `@rushstack/node-core-library` is no longer a runtime dependency. A failing command throws the plugin's own `AlreadyReportedError`, which Rush recognizes by the same type UUID, so exit codes are unchanged.

## 0.3.0
Thu, 10 Dec 2026 20:58:09 GMT

### Minor changes

- Paths are now reported at their physical location: a repository reached through a symbolic link (macOS /var is /private/var) previews and applies the same plan whichever spelling the caller used. Plan ordering is ordinal instead of locale-dependent, so a plan previewed under one locale applies under another. Apply revalidation keeps the diagnostic of whatever failed: a configuration error introduced after preview keeps its own code, file and pointer (exit 2), and a stale preview names the input or target that drifted. Re-applying an already-applied create now reports FILE_EXISTS. Workspace metadata (rush.json, the registry and every package.json) and compiled schema validators are read once per invocation instead of once per project and domain, so validate, preview and apply grow linearly with the number of projects. Plans created by 0.2.x are stale under this version; preview again.
- Commands now run in-process through Rush's `globalPlugin` API, which needs Rush 5.172.0 or later. Parameter values are passed to the plugin as an argument array and never through a shell. Rush now also reads the registry as the plugin's options file before a command runs, so a registry with a syntax error that JSON5 cannot parse fails with Rush's own error and exit 1 instead of `INVALID_JSONC` and exit 2.
- Renamed from `@butshouldwe/config-rush` to `@butshouldwe/rush-config-plugin`, following Rush's `rush-*-plugin` naming. The plugin name is now `rush-config-plugin`, and its options file is `common/config/rush-plugins/rush-config-plugin.json`.

## 0.2.1
Sun, 22 Nov 2026 18:27:27 GMT

### Patches

- Publish from GitHub Actions through npm trusted publishing, with provenance. No code changes.

## 0.2.0
Sat, 21 Nov 2026 00:13:23 GMT

### Minor changes

- Add packaged read-only project configuration discovery, validation and provenance with shared Effect and Promise APIs.
- Add safe authoring for project-local configuration: `config-preview` turns a request of set/unset/suppress/init/set-version edits into an exact byte-level plan, `config-apply` applies a plan as a whole after re-checking every input it observed (each file atomically; a late failure stops later writes and leaves earlier ones in place, reported as partial), and `config-status` reconciles an interrupted operation read-only from its journal. Writes are staged beside the target and published atomically; shared, rig and inherited sources are never edited.
- Add candidate-aware reads: preview a document as it would resolve with proposed bytes, through an explicit read context that records every input observed, so a plan can prove nothing changed underneath it before apply.

### Patches

- Prepare public npm metadata and configurable registry routing.
- Support Node 25 and 26 in config-rush.
- Fail closed instead of open whenever authoring scope cannot be proven: unreadable consumer documents, unresolvable rigs, uninstalled validator packages and shared-source ambiguity refuse the edit with a named diagnostic, while a peer's provably missing parent no longer blocks unrelated projects.
- Preserve documents byte-for-byte where they are not edited: arrays and objects follow the file's inferred indentation, ambiguous indentation is refused, `unset` below a scalar is a no-op with a note, and plan staleness is compared structurally so key-order round-trips are not stale.
- Report interruptions precisely: `config-status` names a verified staged temporary and a crash-left or unreadable lock, keeps journal cleanup evidence, and never deletes anything. Result envelopes are only written to a validated destination.
- Resolve user-supplied CLI paths against `RUSH_INVOKED_FOLDER`; classify a pointer into a scalar as a validation failure (exit 2) and a system error reading an input file as an execution failure (exit 1); give every `config-*` command a description for `rush --help`.
- Upgrade Effect runtime to 4.0.6

