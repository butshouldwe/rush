# Lockfile fixtures and recorded pnpm output

## `subspace-workspace/`

A Rush repo with subspaces, as Rush and pnpm left it. `rush.json` (Rush
5.182.1, pnpm 10.30.3) puts four projects in two subspaces, and
`common/config/rush/subspaces.json` enables them:

| Project | Subspace | Version | Dependencies |
|---|---|---|---|
| `@example/web-app` | `default` | 1.0.0 | `lib-a`, `ms@2.1.3` |
| `lib-a` | `default` | 1.0.0 | `mri@1.2.0` |
| `@example/cli` | `tools` | 0.3.0 | `lib-t`, `picocolors@1.1.1` |
| `lib-t` | `tools` | 0.1.0 | `ms@2.1.2` |

The two subspaces pin different versions of `ms` on purpose, so an SBOM read
from the other subspace's lockfile cannot match a deployment.

Recorded 2026-12-11 in a fresh repo holding these files and Rush's
`common/scripts`, with `common/config/rush/.npmrc` set to
`registry=https://registry.npmjs.org/` and `common/config/rush/pnpm-config.json`
setting `useWorkspaces: true`:

```bash
node common/scripts/install-run-rush.js update
node common/scripts/install-run-rush.js deploy --scenario web --target-folder common/deploy-web
node common/scripts/install-run-rush.js deploy --scenario cli --target-folder common/deploy-cli
```

- `common/temp/default/pnpm-lock.yaml` and `common/temp/tools/pnpm-lock.yaml`
  are the lockfiles Rush installed from, unedited. Their importers are keyed
  from the subspace folder (`../../../projects/cli`).
- `deploy-<scenario>/extractor-metadata.json` is what `rush deploy` wrote,
  unedited. Third-party packages sit under `common/temp/<subspace>/node_modules/.pnpm/`.
- `deploy-<scenario>/deployed-packages.json` holds the `name` and `version` of
  each deployed package root's `package.json`, keyed by its path; the test
  writes them back to lay the deploy folder down again.

The same steps on Rush 5.172.0 wrote the same `extractor-metadata.json` and
lockfiles that differ only in `pnpmfileChecksum`, which records Rush's own
pnpmfile.

## `scoped-workspace/`

A minimal Rush-shaped workspace: `common/temp` holds what `rush install`
leaves there (the `rush-common` temp `package.json`, a `pnpm-workspace.yaml`
pointing at `../../projects/*`, and a v9 `pnpm-lock.yaml`), and `projects/`
holds four workspace projects:

| Project | Version | Dependencies |
|---|---|---|
| `@example/web-app` | 1.0.0 | `@example/lib-s`, `@example/registry-dep`; dev: `@example/build-tool` |
| `@example/lib-s` | 1.2.0 | `@example/registry-dep`, `lib-a` |
| `lib-a` | 1.0.0 | `fixture-carrier`, `ms` |
| `@example/build-tool` | 0.0.1 | `picocolors` |

It mixes scoped and unscoped workspace projects and registry packages on
purpose: scoped names are where CycloneDX splits a package into `group` and
`name`, and where the purl encodes the leading `@` as `%40`.

The lockfile was written by hand in the single-document shape pnpm writes for
lockfile v9. `ms@2.1.3` and `picocolors@1.1.1` carry their real registry
integrities (checked with `npm view <pkg>@<version> dist.integrity`).
`@example/registry-dep@2.0.0` and `fixture-carrier@1.0.0` do not exist on the
registry; their integrities are synthetic placeholders. Nothing is ever
installed from this lockfile: the native reader (and `pnpm sbom
--lockfile-only`, for the recording below) reads it without fetching.

## `pnpm-11.11.0-scoped-split.ndjson`

Real output of pnpm 11.11.0, recorded 2026-12-09 from
`scoped-workspace/common/temp`. `generate.test.ts` and `lockfileBom.test.ts`
compare the native reader's components against it:

```bash
pnpm sbom --sbom-format cyclonedx --sbom-spec-version 1.6 \
  --lockfile-only --prod --filter '@example/web-app...' --split
```

pnpm printed four CycloneDX documents, one per selected workspace package
(`@example/web-app`, `@example/build-tool`, `@example/lib-s`, `lib-a`), one
per line, and wrote no files into the fixture. The `serialNumber` and
`metadata.timestamp` fields change on every run; nothing else in the
recording was edited.

Re-record after a pnpm bump by running the same command with the new pnpm and
replacing the file. If the shape of `metadata.component` (`group`, `name`,
`purl`, `bom-ref`) changes, the scoped cross-check in `lockfileBom.test.ts` is
the one that will say so.

## `lockfiles/`

One small workspace, `projects/` (four projects), installed with each pnpm
the reader is tested against. The four lockfiles are real pnpm output; none
was edited.

| Project | Version | License | Dependencies |
|---|---|---|---|
| `@example/web-app` | 1.0.0 | MIT | `@example/lib-s`, `lib-a`, `ms@2.1.3`, `ms-legacy` (`npm:ms@2.1.2`); dev: `@example/build-tool`, `picocolors` |
| `@example/lib-s` | 1.2.0 | Apache-2.0 | `@types/ms`, `use-sync-external-store@1.2.0`, `react@18.3.1`, `lib-a` |
| `lib-a` | 1.0.0 | MIT OR Apache-2.0 | `mri@1.2.0` (patched); optional: `kleur` |
| `@example/build-tool` | 0.0.1 | - | `picocolors` |

Between them they exercise an npm alias, a patched package
(`patchedDependencies` in `pnpm-workspace.yaml`: a 133-byte
`patches/mri.patch` for `mri@1.2.0`), a peer-dependency variant (`use-sync-external-store` with
`react`), an optional dependency, dev-only packages, a scoped `@types`
package, and SPDX id, expression and absent licenses.

The workspace root was a Rush-shaped `common/temp`: the `rush-common`
`package.json`, and a `pnpm-workspace.yaml` listing the four
`../../projects/<name>` folders and the patch. Each lockfile came from, in that folder:

```bash
pnpm install --lockfile-only --ignore-scripts \
  --registry=https://registry.npmjs.org/ --store-dir=<fresh per version>
```

with an empty user `.npmrc`, run with pnpm 10.30.3, 11.11.0 and 12.6.0
(`pnpm-<version>/`). `pnpm-12.6.0-two-documents/` is the same install with
`"packageManager": "pnpm@12.6.0"` added to the root `package.json`, which makes
pnpm 12 write its install metadata as a first YAML document ahead of the
project document.

`pnpm-11.11.0-sbom-split.ndjson` is pnpm 11.11.0's
`sbom --sbom-format cyclonedx --sbom-spec-version 1.6 --lockfile-only --prod
--filter '@example/web-app...' --split` on the pnpm 11.11.0 lockfile, recorded
2026-12-09. The same command on the 10.30.3 and 12.6.0 lockfiles printed the
same documents apart from `serialNumber` and `metadata.timestamp`; on the
two-document lockfile it printed none. `lockfileBom.test.ts` checks the
reader's per-project closures and hashes against this recording.
