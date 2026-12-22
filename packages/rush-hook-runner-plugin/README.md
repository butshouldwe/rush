# `@butshouldwe/rush-hook-runner-plugin`

Rush plugin (`commandKind: "globalPlugin"`) that adds `rush pre-commit`, `rush pre-push`, and `rush hook-run --hook <name>`: executes a declarative pipeline of stages inside **one** booted Rush Node process instead of cold-starting Rush 3–5 separate times per git hook.

## Why

Shell-based git hooks in large Rush monorepos commonly invoke `node common/scripts/install-run-rush.js <cmd>` sequentially 3 times on every `git commit` and 4–5 times on every `git push`. Each spawn pays ~1.2–2.0s of cold Node + Rush configuration + autoinstaller bootstrap overhead, re-runs `git diff` repeatedly, and executes steps that have zero matching files in scope.

`@butshouldwe/rush-hook-runner-plugin` collapses the entire hook into a single Rush process with zero runtime npm dependencies:

- **One shared git file query per scope** — `stagedFiles` (`git diff --cached --name-only -z`) and partial-clone-safe `changedFiles` (`git diff-index --raw -z` + `git hash-object` + untracked files) are computed lazily at most once per run and shared across every predicate and step token (with opt-in `refreshGitAfter: true` when an auto-formatter re-stages files).
- **Fast per-step predicates** — `whenStagedGlobs`, `whenChangedGlobs`, `excludeGlobs` (supporting `*`, `**`, `?`, and `{a,b,c}` brace alternations), and `skipEnv` skip irrelevant steps in microseconds before loading modules or spawning processes.
- **Three execution kinds**:
  1. `globalPlugin` — loads and invokes sibling Rush `globalPlugin` commands (such as `oxfmt`, `oxfmt-check`, `impact`, `config-validate`) **in-process** inside the same Node PID, preserving typed `AlreadyReportedError` exit codes.
  2. `module` — dynamically imports a workspace module handler in-process with `{ stagedFiles, changedFiles, matchedStagedFiles, matchedChangedFiles, rushConfiguration, options }`.
  3. `command` — spawns bounded, shell-free child processes (`timeoutMs` kills the process group on deadline expiry) with `{stagedFiles}`, `{changedFiles}`, `{matchedStagedFiles}`, and `{matchedChangedFiles}` spliced directly as argv entries.
- **Parallel step groups & failure policies** — group independent checks under `{ "name": "...", "parallel": [...] }` (`maxConcurrency` optional) and choose `fail-fast` (default) or `collect-all`, with per-step timing summaries, `--dry-run`, `--json`, and non-clobbering `--json-file` envelopes.

## Install

Add `@butshouldwe/rush-hook-runner-plugin` to your `rush-plugins` autoinstaller and register it in `common/config/rush/rush-plugins.json`:

```json
{
  "plugins": [
    {
      "packageName": "@butshouldwe/rush-hook-runner-plugin",
      "pluginName": "rush-hook-runner-plugin",
      "autoinstallerName": "rush-plugins"
    }
  ]
}
```

Then run `rush update` and point `common/git-hooks/pre-commit` / `pre-push` to a single `node common/scripts/install-run-rush.js pre-commit` / `pre-push` call.

## Configuration (`common/config/rush-plugins/rush-hook-runner-plugin.json`)

```json
{
  "baseRef": "origin/main",
  "skipEnv": "SKIP_RUSH_HOOKS",
  "hooks": {
    "pre-commit": {
      "mode": "fail-fast",
      "skipEnv": "SKIP_PRE_COMMIT",
      "stages": [
        {
          "id": "partner-auto-patch",
          "kind": "command",
          "whenStagedGlobs": ["common/changes/@scope/partner-config/**"],
          "command": "node",
          "args": ["tools/auto-patch.mjs", "{matchedStagedFiles}"],
          "refreshGitAfter": true
        },
        {
          "name": "staged-checks",
          "parallel": [
            {
              "id": "manifest-lint",
              "kind": "module",
              "whenStagedGlobs": ["**/package.json"],
              "module": "./tools/manifest-lint.mjs",
              "exportName": "lintManifests"
            },
            {
              "id": "oxfmt-staged",
              "kind": "globalPlugin",
              "whenStagedGlobs": ["**/*.{ts,tsx,js,mjs,cjs,json,css,md}"],
              "commandName": "oxfmt",
              "parameters": { "--staged": true }
            }
          ]
        }
      ]
    },
    "pre-push": {
      "mode": "collect-all",
      "fetch": true,
      "stages": [
        {
          "name": "static-gates",
          "parallel": [
            {
              "id": "oxfmt-changed",
              "kind": "globalPlugin",
              "whenChangedGlobs": ["**/*.{ts,tsx,js,mjs,cjs,json}"],
              "commandName": "oxfmt-check",
              "parameters": { "--changed": true, "--base": "{baseRef}" }
            },
            {
              "id": "impact-check",
              "kind": "globalPlugin",
              "commandName": "impact",
              "parameters": { "--base": "{baseRef}" }
            }
          ]
        }
      ]
    }
  }
}
```

## Usage

```bash
rush pre-commit
rush pre-push --mode collect-all
rush hook-run --hook pre-push --base origin/main --fetch --json-file common/temp/pre-push.json
rush pre-commit --dry-run
```

### Exit codes

- `0` — all executed steps passed (or skipped cleanly)
- `1` — one or more hook steps failed, or `--json-file` could not be written
- `2` — usage or configuration error

## License

MIT
