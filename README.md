# rush

Status: maintained

Rush plugin monorepo: ten publishable [Rush](https://rushjs.io) plugins and
the private testbed that integration-tests them against real Rush machinery.

## Packages

| Package | What it does |
|---|---|
| [`@butshouldwe/rush-config-plugin`](packages/rush-config-plugin/README.md) | Rig-aware project configuration discovery, validation, explanation, and safe authoring |
| [`@butshouldwe/rush-sbom-plugin`](packages/rush-sbom-plugin/README.md) | `rush sbom` — one CycloneDX SBOM per deployed artifact from `rush deploy` output |
| [`@butshouldwe/rush-fallow-plugin`](packages/rush-fallow-plugin/README.md) | `rush fallow-report` — Fallow codebase intelligence with per-project attribution; also exposes Fallow's bundled MCP server |
| [`@butshouldwe/rush-worktree-plugin`](packages/rush-worktree-plugin/README.md) | `rush worktree-create` — fast, fully-inherited git worktrees (git worktree + dependency materialization + agent-state bootstrap) |
| [`@butshouldwe/rush-oxfmt-plugin`](packages/rush-oxfmt-plugin/README.md) | `rush oxfmt` / `rush oxfmt-check` — oxfmt for the whole repo, staged files, or files changed since a base branch |
| [`@butshouldwe/rush-operation-priority-plugin`](packages/rush-operation-priority-plugin/README.md) | Starts the longest operations of a phased command first, from a table of expected durations, without changing how many run at once |
| [`@butshouldwe/rush-cache-key-plugin`](packages/rush-cache-key-plugin/README.md) | Adds each operation's state hash and build cache entry ID to Rush's own telemetry, so a cache miss can be traced to its inputs |
| [`@butshouldwe/rush-manifest-lint-plugin`](packages/rush-manifest-lint-plugin/README.md) | `rush manifest-lint` / `rush manifest-format` — fast in-process workspace `package.json` linting and canonical sorting across `--all`, `--staged`, `--changed`, and `--project` |
| [`@butshouldwe/rush-impact-plugin`](packages/rush-impact-plugin/README.md) | `rush impact` — impacted projects and deploy scenarios from git changes via Rush's in-memory graph, longest-prefix attribution, and `rig.json` inheritance |
| [`@butshouldwe/rush-hook-runner-plugin`](packages/rush-hook-runner-plugin/README.md) | `rush pre-commit` / `rush pre-push` / `rush hook-run` — declarative hook pipelines inside one Rush process with shared git predicates and in-process sibling plugin dispatch |
| [`rush-testbed`](packages/rush-testbed/README.md) | private — synthetic Rush monorepo fixture + spawn-based integration harness; invokes the plugins, never imports them |

The packages follow Rush's `rush-*-plugin` naming. The first four were published as
`@butshouldwe/<name>-rush` before; the `<name>-rush` binaries and the `rush`
command names are unchanged.

## Install

All six published plugins install into a *consumer* Rush repo's
autoinstaller, not via `npm install` at this repo's root — see each
package's README for the `rush-plugins.json` wiring (plus `command-line.json` for the
plugins that add commands).

## Verify

From the repository root (Rush is bootstrapped by the checked-in
installer — the same entrypoint CI uses):

```bash
node common/scripts/install-run-rush.js install
node common/scripts/install-run-rush.js build
node common/scripts/install-run-rush.js typecheck
node common/scripts/install-run-rush.js lint
node common/scripts/install-run-rush.js format:check
node common/scripts/install-run-rush.js test
node common/scripts/install-run-rush.js publish-check
```

An unrun check is not a pass. Integration runs must leave
`git status --porcelain packages/rush-testbed` empty.

## Repo layout note

The root is a real Rush monorepo: the plugins are installed, built,
typechecked, linted, tested, versioned, and published through Rush itself
(dogfooding). `packages/rush-testbed/fixture/` additionally carries a
synthetic `rush.json` — a fixture Rush workspace the testbed drives through
real Rush machinery to integration-test the plugins; the fixture's plugin
devDependencies exist for build ordering only, never as imports.

## Contributing

Human contributors: read [`CONTRIBUTING.md`](CONTRIBUTING.md) — branch/PR
flow, required change files, and the CI gates. See
[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) for community expectations.

For public-export policy and registry configuration, see
[`docs/public-export.md`](docs/public-export.md). Automated contributors use
the same verification commands and changefile rules as human contributors.

## Security

See [`SECURITY.md`](SECURITY.md).

## License

MIT — see [`LICENSE`](LICENSE). Each package also ships its own copy.
