# @butshouldwe/rush-testbed (private, never published)

The shared test bed for the four plugins (`@butshouldwe/rush-config-plugin`,
`@butshouldwe/rush-sbom-plugin`, `@butshouldwe/rush-fallow-plugin` and
`@butshouldwe/rush-worktree-plugin`): a deliberately small, deliberately
flawed synthetic Rush monorepo plus a spawn-based integration harness. The testbed **invokes** the plugins through
Rush's real plugin machinery; it never imports them.

## The fixture (`fixture/`)

Rush 5.177.2 / pnpm 11.11.0, seven projects with planted flaws that serve as
acceptance criteria. `common/config/rush/rush-plugins.json` registers all four
plugins from packed tarballs in the `rush-plugins` autoinstaller.

| Plant | Where | Must be caught by |
|---|---|---|
| Dead export `deadHelper` | `lib-b` | `rush fallow-report` (root pass, attributed to lib-b) |
| Dev-only workspace project `build-tool` (+ its dep `picocolors`) | devDependency of `web-app` | **excluded** from `rush sbom` output — pnpm's filter traverses it, but it never ships (real-world failure mode found on microsoft/rush-example) |
| Unused dependency `mri` | `web-app` | `rush fallow-report` (per-project pass) |
| Circular dependency | `lib-c` ⇄ `lib-d`: `lib-c` depends on `lib-d`, and `lib-d` imports `lib-c` by relative path, because Rush 5.179.0 and later refuse to install a package cycle that `decoupledLocalDependencies` does not declare | `rush fallow-report` (cross-package, attributed to both) |
| devDependency `is-odd` | `web-app` | **excluded** from `rush sbom` output |
| Two deploy scenarios | `deploy-web.json`, `deploy-docs.json` | different component sets in `rush sbom` output |
| One configuration domain `tool` and its document | `common/config/rush-plugins/rush-config-plugin.json`, `lib-a/config/tool.json` | `rush config-discover` and `rush config-get` |

## Running

From the repository root:

```bash
# full integration suite: packs the four plugins, wires the autoinstaller,
# rush update/deploy, then runs rush sbom, rush fallow-report, the config and
# worktree commands, and the MCP handshakes
node common/scripts/install-run-rush.js test --only @butshouldwe/rush-testbed
# the same at another Rush version (default: the fixture's rushVersion)
TESTBED_RUSH_VERSION=5.172.0 node common/scripts/install-run-rush.js test --only @butshouldwe/rush-testbed
# regenerate golden/ (normalized artifacts)
UPDATE_GOLDENS=1 node common/scripts/install-run-rush.js test --only @butshouldwe/rush-testbed
node packages/rush-testbed/harness/benchmark.mjs   # Fallow vs Knip wall-time + parity table
```

`TESTBED_RUSH_VERSION` takes an exact version. It has no `RUSH_` prefix because
Rush refuses to start when it sees a `RUSH_` variable it does not recognize.
The global setup writes the version into the fixture's `rush.json` (the
fixture's rush binary then runs that version) and the global teardown restores
the file. If a run is interrupted, the next run restores it from
`tmp/fixture-rush.json.orig`. CI runs the suite at the fixture's version, at
5.172.0 (the support floor) and at the latest Rush release (5.182.1; bump the
lane in `.github/workflows/ci.yml` when Rush ships).

Every suite ends by asserting `git status` is clean for this package — no
tool run may mutate the repo (fallow caches, rush install state, and the rush
plugin store are gitignored for exactly this reason). The one tracked change
the harness makes itself, the `rushVersion` pin, is allowed only while it is
byte-for-byte the committed file with that one value replaced. Under a pin,
`rush update` also rewrites `common/scripts/install-run*.js` with the copies
the pinned Rush ships; the harness's `rushUpdate()` puts the committed copies
straight back, so they never reach a no-mutation check or fallow's rollup.

## Quirks worth knowing (all receipted in REASONING_RECEIPT-rush.md)

- The fixture is a Rush repo **nested inside a pnpm workspace**, which pnpm
  loves to escape from during installs. Seals: `useWorkspaces: true` in
  `pnpm-config.json` (generates the sealing `common/temp/pnpm-workspace.yaml`)
  and a committed empty `pnpm-workspace.yaml` in the autoinstaller folder.
  Standalone Rush repos never need the latter, but it is harmless there.
- The autoinstaller's `pnpm-lock.yaml` is gitignored (deviating from Rush
  convention) because it resolves freshly-packed `file:` tarballs whose
  integrity churns every run.
- The fixture sits under rush-testbed's `"type": "module"` package.json, so
  `fixture/common/scripts/package.json` carries a `{"type":"commonjs"}` scope
  marker — Rush's generated `install-run*.js` are CommonJS and crash as ESM
  without it, which breaks every rush-sdk consumer (`@rushstack/mcp-server`
  loads rush-lib through exactly that path; the MCP integration test guards
  this). Real Rush repos don't need the marker.
- `rush build` was never wired: the lib-c⇄lib-d import cycle exists on
  purpose. Only `lib-c` declares the other as a dependency: a cycle declared
  both ways installs on Rush 5.177.2 but fails `rush install` and `rush update`
  from 5.179.0 on, and `decoupledLocalDependencies` cannot declare a
  `workspace:` dependency.
