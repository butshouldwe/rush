# @butshouldwe/rush-testbed (private, never published)

The shared test bed for the plugin family: a deliberately small, deliberately
flawed synthetic Rush monorepo plus a spawn-based integration harness. The
fixture registers four plugins (`@butshouldwe/rush-config-plugin`,
`@butshouldwe/rush-sbom-plugin`, `@butshouldwe/rush-fallow-plugin` and
`@butshouldwe/rush-worktree-plugin`). The oxfmt, manifest-lint, impact, and
hook-runner suites install packed plugins in separate scratch repos. The
hook-runner suite dispatches manifest-lint as an installed sibling. The
operation-priority and cache-key plugins have no suites yet. The testbed
**invokes** the plugins through Rush's real plugin machinery; it never
imports them.

## The fixture (`fixture/`)

Rush 5.178.1 / pnpm 11.11.0, eight projects with planted flaws and realism
plants that serve as acceptance criteria. `common/config/rush/rush-plugins.json`
registers the four plugins from packed tarballs in the `rush-plugins`
autoinstaller.

| Plant | Where | Must be caught by |
|---|---|---|
| Dead export `deadHelper` | `lib-b` | `rush fallow-report` (root pass, attributed to lib-b) |
| Dev-only workspace project `build-tool` (+ its dep `picocolors`) | devDependency of `web-app` | **excluded** from `rush sbom` output — pnpm's filter traverses it, but it never ships (real-world failure mode found on microsoft/rush-example) |
| Unused dependency `mri` | `web-app` | `rush fallow-report` (per-project pass) |
| Circular dependency | `lib-c` ⇄ `lib-d`: `lib-c` depends on `lib-d`, and `lib-d` imports `lib-c` by relative path, because Rush 5.179.0 and later refuse to install a package cycle that `decoupledLocalDependencies` does not declare | `rush fallow-report` (cross-package, attributed to both) |
| devDependency `is-odd` | `web-app` | **excluded** from `rush sbom` output |
| Two deploy scenarios | `deploy-web.json`, `deploy-docs.json` | different component sets in `rush sbom` output |
| One configuration domain `tool` and its document | `common/config/rush-plugins/rush-config-plugin.json`, `lib-a/config/tool.json` | `rush config-discover` and `rush config-get` |
| Scoped workspace project `@fixture/lib-s` in a nested folder | `projects/shared/lib-s` (`projectFolderMaxDepth: 3`), a dependency of `web-app` | in `rush sbom` web output as group `@fixture`; a clean `rush fallow-report` project; listed by `rush config-discover` |
| Scoped registry | `.npmrc` routes `@nodelib` to a second registry; `lib-s` depends on `@nodelib/fs.stat` | the lockfile records the tarball URL; `rush sbom` gives it a distribution reference |
| Nested manifest | `web-app/test/fixtures/legacy-config/package.json`: test data, not a project | never installed, never in `rush sbom` output |
| Patched dependency | `common/pnpm-patches/kleur-4.1.5.patch` via `globalPatchedDependencies` in `pnpm-config.json`. Rush names patches `<name>@<version>.patch`; this one uses a hyphen because the public-export checker reads that name as an email address | applied exactly when the Rush and pnpm under test support it (see Quirks) |
| `npm:` alias | `web-app` depends on `ms-legacy` = `npm:ms@2.1.2` beside `ms@2.1.3` | both versions in `rush sbom` web output; no false unused-dependency finding |

`harness/fixture.integration.test.ts` asserts each realism plant is live at the
Rush and pnpm under test, so a plant cannot go inert without a red test.

## Running

From the repository root:

```bash
# full integration suite: packs the four plugins, wires the autoinstaller,
# rush update/deploy, then runs rush sbom, rush fallow-report, the config and
# worktree commands, and the MCP handshakes
node common/scripts/install-run-rush.js test --only @butshouldwe/rush-testbed
# the same at another Rush version (default: the fixture's rushVersion)
TESTBED_RUSH_VERSION=5.172.0 node common/scripts/install-run-rush.js test --only @butshouldwe/rush-testbed
# the same with another pnpm (default: the fixture's pnpmVersion)
TESTBED_PNPM_VERSION=10.34.10 node common/scripts/install-run-rush.js test --only @butshouldwe/rush-testbed
# regenerate golden/ (normalized artifacts; at a Rush and pnpm that apply the kleur patch)
UPDATE_GOLDENS=1 node common/scripts/install-run-rush.js test --only @butshouldwe/rush-testbed
node packages/rush-testbed/harness/benchmark.mjs   # Fallow vs Knip wall-time + parity table
```

The sbom goldens are the patched form: kleur carries a pedigree and its pnpm
patch hash. On a lane whose Rush and pnpm drop the patch (Rush before 5.178.0
with pnpm 11 or later, see Quirks), the golden test expects kleur as the plain
tarball instead, and `UPDATE_GOLDENS` refuses to run there.

`TESTBED_RUSH_VERSION` and `TESTBED_PNPM_VERSION` take an exact version. They
have no `RUSH_` prefix because Rush refuses to start when it sees a `RUSH_`
variable it does not recognize. The global setup writes the versions into the
fixture's `rush.json` (the fixture's rush binary then runs that Rush, which
installs with that pnpm) and the global teardown restores the file. If a run is
interrupted, the next run restores it from `tmp/fixture-rush.json.orig`. CI runs
the suite at the fixture's versions, at Rush 5.172.0 (the support floor), at the
latest Rush release (5.182.1), and with the latest pnpm 10 and pnpm 12 (10.34.10
and 12.29.0). Bump those lanes in `.github/workflows/ci.yml` when Rush or pnpm
ships.

Every suite ends by asserting `git status` is clean for this package — no
tool run may mutate the repo (fallow caches, rush install state, and the rush
plugin store are gitignored for exactly this reason). The one tracked change
the harness makes itself, the `rushVersion` pin, is allowed only while it is
byte-for-byte the committed file with the pinned values replaced. Under a Rush
pin, `rush update` also rewrites `common/scripts/install-run*.js` with the
copies the pinned Rush ships, and under either pin it can write another
lockfile. The harness's `rushUpdate()` puts the committed copies straight back,
so they never reach a no-mutation check or fallow's rollup; the run's own
lockfile stays in `common/temp`, where the plugins read it.

## Quirks worth knowing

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
- pnpm 11 no longer reads the `pnpm` field of `package.json`. Rush before
  5.178.0 still writes `globalPatchedDependencies` there, so with pnpm 11 the
  patch is dropped without a warning (Rush CHANGELOG, 5.178.0). The fixture
  runs 5.178.1 so its own lane applies the patch; the 5.172.0 lane does not,
  and the plants suite asserts both.
- After a change to `globalPatchedDependencies`, plain `rush update` left the
  committed lockfile without the patch. `rush update --recheck` wrote it.
