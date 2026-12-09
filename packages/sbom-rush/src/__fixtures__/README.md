# Recorded pnpm output fixtures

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
installed from this lockfile: `pnpm sbom --lockfile-only` reads it without
fetching.

## `pnpm-11.11.0-scoped-split.ndjson`

Real output of pnpm 11.11.0, recorded 2026-12-09 from
`scoped-workspace/common/temp`:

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
`purl`, `bom-ref`) changes, the scoped-identity tests in `merge.test.ts` and
`generate.test.ts` are the ones that will say so.
