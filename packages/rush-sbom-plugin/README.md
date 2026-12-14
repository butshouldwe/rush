# @butshouldwe/rush-sbom-plugin

Formerly `@butshouldwe/sbom-rush`. The `sbom-rush` binary and the `rush sbom` command keep their names.

A [Rush](https://rushjs.io) plugin that generates **one CycloneDX SBOM per
deployed artifact** from `rush deploy` output. Adds the `rush sbom` custom
command.

Works with Rush repos whose pnpm lockfile is v9, the format pnpm 10, 11 and
12 write, with or without Rush subspaces. The SBOM is built from that lockfile
directly; no pnpm process runs (see [Requirements](#requirements)).

## Why deploy output?

A monorepo dependency dump is not a bill of materials for anything you
actually ship. `rush deploy` has already computed the answer - the pruned,
devDependency-excluded, closure-resolved file set for one deployable project -
into a real folder. `sbom-rush` lists what that folder holds and describes
each package from the workspace lockfile, so the SBOM attests the artifact
rather than the install that preceded it.

## Install

Add the plugin to an autoinstaller. Any autoinstaller name works; the
examples use `rush-plugins`:

```jsonc
// common/autoinstallers/rush-plugins/package.json
{
  "name": "rush-plugins",
  "version": "0.0.0",
  "private": true,
  "dependencies": { "@butshouldwe/rush-sbom-plugin": "^0.2.0" }
}
```

```jsonc
// common/config/rush/rush-plugins.json
{
  "plugins": [
    {
      "packageName": "@butshouldwe/rush-sbom-plugin",
      "pluginName": "rush-sbom-plugin",
      "autoinstallerName": "rush-plugins"
    }
  ]
}
```

Then `rush update-autoinstaller --name rush-plugins` and one `rush update`
(Rush loads newly registered plugin manifests on the next update).

`rush sbom` runs inside the Rush process through Rush's documented plugin API
(`commandKind: "globalPlugin"`): Rush loads the plugin's entry point,
`dist/plugin.cjs`, only when you run `rush sbom`, and the plugin hands Rush's
parsed parameters, as an argument array, to the same code the `sbom-rush` bin
runs. No extra shell or Node.js process starts.

## Use

```bash
rush deploy --scenario web --target-folder common/deploy-web
rush sbom --scenario web       # the scenario this job deployed
rush sbom                      # every scenario in common/config/rush; each must be deployed
rush sbom --fail-on-invalid    # CI gate: exit 3 on schema-invalid output
rush sbom --json               # machine-readable run result
rush sbom --scenario web --json-file sbom-result.json   # the same, in a new file
rush sbom --target-folder path/to/any/deploy-output   # escape hatch
```

Per scenario, the deploy output is expected at `common/deploy-<scenario>`, or
`common/deploy` when its `extractor-metadata.json` main project matches.
`rush sbom` never runs `rush deploy` itself - CI calls them as discrete steps.

A CI job that deploys one app passes that app's `--scenario`. A bare `rush
sbom` describes every scenario and fails (exit 1) for each one with no deploy
output in the checkout, so it suits a job that deployed them all; it ends by
counting the deployments it found no output for. A deployment that is not
there is never skipped silently. A scenario naming a project that `rush.json`
does not list is reported as stale, not as missing deploy output.

A scenario listing several `deploymentProjectNames` defines one deployable
artifact per project (Rush's `rush deploy --project <name>` model); `rush
sbom` emits one SBOM per deployed project, keyed `<scenario>--<project>`, and
reports the projects whose deploy output is missing.

If both `deploy.json` and an explicitly named `deploy-default.json` exist,
`--scenario default` runs both without aliasing them: the implicit config keeps
the output identity `default` and `common/deploy`, while the explicitly named
config uses `default--explicit` and `common/deploy-default`.

Output (default `common/deploy-sbom/`, override with `--out`; relative `--out`
resolves from the repo root, relative `--target-folder` from the folder you
ran the command in, so `rush sbom` behaves the same from a project subfolder
as from the root). The implicit output refuses symbolic links at the Rush
root, `common`, or `deploy-sbom`, before generation or filesystem writes.
An explicit `--out` remains your chosen path and may traverse symbolic links.
This check covers static checkout content, not concurrent directory swaps.
Output files:

- `<scenario>.cdx.json` - CycloneDX 1.6, one per deployment (scoped names
  flatten: `@scope/app` → `@scope__app.cdx.json`; names containing a literal
  `__` receive a deterministic digest suffix so distinct project names cannot
  flatten to the same file)
- `manifest.json` - scenario → file, sha256, component count, validation
  status, generator. Merged across runs: a scoped `--scenario` run updates
  its own entries and keeps the others as long as their SBOM files exist.
  Each SBOM atomic replacement and its manifest entry are published under one
  pid+random ownership lock; the recorded digest is read from the exact bytes
  published on disk. Existing files without matching manifest ownership are
  preserved and the new artifact is deterministically disambiguated.

### The result file (`--json-file`)

`--json-file <file>` writes the run result to a new file as one JSON document:

```json
{ "status": "success", "exitCode": 0, "data": { "outDir": "…", "results": [] } }
```

`status` is `success` for exit 0 and `failure` otherwise, `exitCode` uses the
codes below, and `data` is the document `--json` prints. When the run stops
before it has a result (a usage error, an unreadable scenario file), `data` is
`null` and `error` says why. The command prints `Result: <file>`, except under
`--json`, where stdout stays one JSON document.

Use it for a CI step that keeps the human log too. Without `--json`, `-q` or
`--quiet`, Rush prints its startup banner on stdout, and the plugin prints its
human lines there. The file holds the machine result on its own.

- A relative path resolves from the folder you ran the command in, like
  `--target-folder`.
- The file must be new. An existing path (a file, a folder, a link, even a
  dangling link) is refused with exit 2 before anything runs. A file that
  appears there while the run works is kept, and the run exits 1 with
  `RESULT_PUBLICATION_FAILED`.
- It is written beside its final name, fsynced, and linked into place, so a
  reader sees all of it or none of it. Its mode follows your umask.

## Validating a third-party SBOM

`sbom-rush` validates every SBOM it generates against the vendored official
CycloneDX 1.6 schema and reports NTIA minimum elements. The `validate` verb
exposes that same machinery for SBOMs you didn't generate - a vendor
deliverable, a CI input, anything CycloneDX-shaped:

```bash
sbom-rush validate ./third-party.cdx.json                    # report only
sbom-rush validate ./third-party.cdx.json --fail-on-invalid   # CI gate: exit 3 on schema-invalid
sbom-rush validate ./third-party.cdx.json --json              # machine-readable {file, valid, errors, ntia}
sbom-rush validate ./third-party.cdx.json --json-file report.json   # the same, as data in a new file
```

No `rush deploy` output or even a Rush repository is required - `validate`
reads and parses the file directly. Exit codes follow the same family
vocabulary as `rush sbom` (see [Exit codes](#exit-codes) below): schema-valid
(or schema-invalid without `--fail-on-invalid`) is `0`; schema-invalid with
`--fail-on-invalid` is `3`; a missing/unreadable/non-JSON file is `1`; a
missing or extra `<file>` argument is `2`. NTIA gaps are always informational
and never affect the exit code, matching generation's own contract.

**Standalone-bin only** - `sbom-rush validate <file>` is not reachable as
`rush sbom validate <file>`. Rush's `command-line.json` parameter schema has
no positional-argument kind: every parameter needs a `--dash-delimited`
`longName` (`parameterKind: flag | choice | string | integer | stringList |
integerList | choiceList`, all matching `^-(-[a-z0-9]+)+$`), and Rush hands
the plugin only the parameters declared there - never raw/unrecognized argv.
There's no way to express a bare positional file path through that contract
without changing the verb into a flag (e.g. `rush sbom --validate <file>`),
which would be a different, non-symmetric CLI shape from the standalone
`validate <file>` verb documented above. Run the autoinstaller's binary
directly instead: `common/autoinstallers/<autoinstaller>/node_modules/.bin/sbom-rush
validate <file>`.

## How the SBOM is generated

`sbom-rush` builds one CycloneDX document per deployed project from two
inputs. The deploy folder says what ships: the shipped projects, every package
root (see [Binding to the deployment](#binding-to-the-deployment)) and the
links `rush deploy` made. The lockfile of the Rush workspace that installed the
deployment, `common/temp/pnpm-lock.yaml` (or a subspace's, see
[The lockfile](#the-lockfile)), says what each package is. No pnpm process
runs, so the pnpm that installed the repo, or any pnpm on PATH, does not change
the result. The generator is recorded as `deploy-lockfile-v9` in the SBOM's
`metadata.properties` (`sbom-rush:generator`) and in `manifest.json`, and
`metadata.lifecycles` is `post-build`, CycloneDX's phase for an SBOM of a built
artifact.

The lockfile closure is the walk that starts at the importer of every project
the deploy's `extractor-metadata.json` lists, follows that importer's
`dependencies` and `optionalDependencies` (plus `devDependencies` when the
scenario ships them) through the lockfile's `snapshots`, and from there every
dependency each snapshot records. A dependency the scenario's `projectSettings`
excludes from a project (`dependenciesToExclude`, less any name
`additionalDependenciesToInclude` puts back) is not followed from that project,
since `rush deploy` does not follow it either; a `scenario:` note lists each
one. As in Rush, a pattern's `*` matches any run of characters and the
filters apply to the dependencies the project itself declares. A deployed package in the closure is
described as the closure reached it; a deployed package outside the closure is
described from its own lockfile entry. Each `name@version` the deploy holds
becomes one component:

- **Registry packages** carry a purl, a bom-ref, and `hashes` decoded from the
  lockfile's `integrity` (SHA-1, SHA-256, SHA-384 or SHA-512). A `distribution`
  external reference is added only when the lockfile records an http(s)
  tarball URL. An npm alias (`"ms-legacy": "npm:ms@2.1.2"`) is described as the
  package it resolves to, and peer variants of one `name@version` are one
  component. `licenses` comes from the `license` field of the deployed
  `package.json`: an SPDX id, an SPDX expression, or else a name, each with
  `acknowledgement: declared`, since it is what the package says of itself
  rather than a licence anyone concluded. The legacy `licenses` array and the
  `{ type, url }` object give none.
- **Patched packages** (pnpm `patchedDependencies`, which Rush keeps in
  `common/pnpm-patches/`) are not the registry tarball, so their purl stays
  and their hashes do not. The tarball, with its hashes and any tarball URL,
  becomes the component's `pedigree.ancestors` entry, and `pedigree.patches`
  records an `unofficial` patch, CycloneDX's type for a patch not made by the
  package's own maintainers. The `sbom-rush:pnpm-patch-hash` property holds the
  `patch_hash` pnpm records in the lockfile; with pnpm 10.30.3 and 11.29.0 it
  is the SHA-256 of the patch file, so it names the committed patch. A
  `name@version` installed both patched and unpatched, or under two patches,
  is refused.
- **Workspace projects** that shipped become components marked
  `sbom-rush:workspace-project`, with the version, license (declared, as
  above) and description read from their deployed `package.json`. The main project is the root
  (`metadata.component`). `link:` edges between shipped projects become
  dependency edges, and so does a registry package's `link:` to a shipped
  project: pnpm writes one when it resolves a peer dependency to a workspace
  project.

Dependency edges are the links the deploy has on disk, since those are what
Node resolves in it. A link in a package's own folder of pnpm's store
(`.pnpm/<dir>/node_modules/<name>`) is an edge from that package, and a link in
a shipped project's `node_modules` is an edge from that project, to the package
or shipped project the link points at. A package
folder bundled inside another package's `node_modules` is an edge from that
package. Edges between shipped projects come from the lockfile's `link:`
entries. A lockfile edge the deploy has no link for gives no edge, and a link
`extractor-metadata.json` lists that is not on disk, or that resolves to
another folder, gives none either; the run notes those. Links in pnpm's hidden
hoisting folder (`node_modules/.pnpm/node_modules`) give no edge: pnpm's
`hoist` setting puts them there to make undeclared dependencies "accessible to
all packages inside `node_modules`", so they belong to no one package. A
package that shipped only because of them is marked instead (see
[When the deploy differs from the lockfile closure](#when-the-deploy-differs-from-the-lockfile-closure)).

A closure package the deploy folder does not hold is left out, and a note says
why. A package reached **only** through optional edges is the common case,
since pnpm skips optional packages that do not install on the platform; the
others are classed below.

Anything the reader cannot describe as a registry package fails the scenario,
naming the importer and the lockfile key: a missing `snapshots` or `packages`
entry, a git, directory or local-tarball resolution, a missing or unusable
integrity, a non-semver version, a `link:` to a project the deploy did not
ship (unless the scenario excludes it, as above), or a `link:` to a folder that
is not a workspace project. So does a deployed `name@version` the lockfile does not list at all: it
cannot have come from this install, so the deploy is older than the lockfile
(run `rush install` and `rush deploy` again).

### The lockfile

Lockfile v9 is the only format read: `lockfileVersion: '9.0'`, which pnpm 10,
11 and 12 write. Any other value, an unquoted `9.0`, or no `lockfileVersion`
fails with the declared value and the remedy (upgrade `pnpmVersion` in
`rush.json` and run `rush update`). The file is parsed as YAML with the JSON
schema: no custom tags, no aliases, and no duplicate keys. pnpm 12
can write the lockfile as two YAML documents (its own install metadata first,
then the project document); both must declare `9.0`, and the project document
is the one read.

With Rush subspaces enabled (`subspacesEnabled` in
`common/config/rush/subspaces.json`), each subspace is its own pnpm workspace
with its own lockfile, and a deployment is described from the lockfile of the
subspace its projects belong to: `common/temp/<subspace>/pnpm-lock.yaml`, the
folder Rush installs that subspace into. As in Rush, a project belongs to the
subspace its `rush.json` entry names in `subspaceName`, or to `default` when it
names none; a name `subspaces.json` does not declare is refused. Every project
a deployment ships must belong to one subspace, so a deployment that ships
projects from two is refused, naming them. The SBOM records the subspace as
`sbom-rush:subspace`. A dependency on a project in another subspace is
installed as an injected copy (`dependenciesMeta.injected`), which the reader
does not describe yet: such a deployment fails, naming the copy.

### Package identity

Every comparison uses one identity: the CycloneDX `group` and `name` joined
as `@scope/name`, at an exact `version`. Purls and bom-refs percent-encode the
leading `@` of a scope (`pkg:npm/%40scope/name@1.0.0`). Ordering of
components, dependency edges, scenarios and manifest keys is ordinal, so
output does not depend on the machine's locale.

Every SBOM must pass the same acceptance gate: **every project listed in the
deploy's `extractor-metadata.json` appears in the SBOM.** Generation is
followed by a hard validation gate (ajv against the vendored official
CycloneDX 1.6 schema) and an informational NTIA minimum-elements report: a
gap is reported, not fatal. Each element is checked on every component, the
root included, since NTIA's data fields "apply to each component"; the
supplier report counts the components that name one (see
[Suppliers](#suppliers)). Extractor project paths must remain beneath the
deploy folder both lexically and after symlink resolution.

Every SBOM says how it was made: scenario, deployed project, git SHA,
generator, and tool version are stamped into `metadata`. The stamp uses the
`sbom-rush:` property namespace (`sbom-rush:scenario`,
`sbom-rush:main-project`, `sbom-rush:git-sha`, `sbom-rush:generator`,
`sbom-rush:subspace` in a repo with subspaces, plus
`sbom-rush:workspace-project` on workspace components,
`sbom-rush:supplier-source` on every component, and
`sbom-rush:deploy-reach` on deployed packages outside the lockfile closure) - CycloneDX
`properties` are open name/value pairs; this namespace is documented here
rather than registered in the official taxonomy.

Each shipped project's version is read from its deployed manifest and must
match the workspace manifest of the same project; a mismatch means the deploy
output is stale and fails with a request to re-run `rush deploy`.

### Suppliers

NTIA's minimum elements give every component a supplier name, "the name of
an entity that creates, defines, and identifies components". Neither the
lockfile nor `extractor-metadata.json` records one, so each component's
`supplier` comes from the first of these that names it, and
`sbom-rush:supplier-source` says which:

| `sbom-rush:supplier-source` | Where the name comes from |
|---|---|
| `config` | The repo's settings (below): the package's exact name, then its `@scope/*`, and for a shipped workspace project `workspaceSupplier`. |
| `author` | The deployed `package.json` `author`, read as npm reads it: an object's `name`, or the text of a string before its `<email>` or `(url)`. |
| `repository` | The owner of the deployed `package.json` `repository` on GitHub, GitLab, Bitbucket or SourceHut, read as npm's hosted-git-info reads it (the `owner/repo` shorthand, a `github:`, `gitlab:`, `bitbucket:` or `sourcehut:` shortcut, or a URL on one of those hosts). The supplier is the owner, with its host page as `url`. |
| `unknown` | None of these. The component has no `supplier`, so the NTIA report counts it as a gap and says how many are marked unknown. |

The root's supplier is also `metadata.supplier`, CycloneDX's supplier of
"the component that the BOM describes". An author's email and URL are not
copied.

The settings live where Rush keeps a plugin's options,
`common/config/rush-plugins/rush-sbom-plugin.json` (comments allowed), and the
standalone `sbom-rush` bin reads the same file:

```jsonc
{
  // The supplier of every shipped workspace project.
  "workspaceSupplier": "Example Corp",
  // Suppliers by package name: an exact name, or a whole scope.
  "suppliers": {
    "@example/*": "Example Corp",
    "left-pad": "Left Pad Maintainers"
  }
}
```

Both keys are optional. A key that is neither a package name nor `@scope/*`
(a bare `*`, say, which would name every package's supplier without reading
it), an empty name or an unknown key is a usage error naming the file (exit
2).

### Binding to the deployment

The precise provenance guarantee is **package-identity set equality**. The
root plus component `name@version` values must exactly equal the workspace
projects read from deployed manifests plus every installed package root in the
deployment. A package root is a `package.json` directly inside
`node_modules/<name>/` or `node_modules/@<scope>/<name>/`. Candidates are the
union of the roots `rush deploy` recorded in `extractor-metadata.json` `files`
and the roots found by walking the deploy folder without following symbolic
links; neither source is trusted alone, and the run notes when they differ.
Deploy output without a `files` list is refused (re-run `rush deploy`).

A root inside another package root or inside a shipped project is dropped as
that package's content (published test fixtures, docs, examples) only when the
path to it is not a chain of `node_modules/<name>` hops and does not pass
through pnpm's `.pnpm` store. Bundled dependencies, a project's own
`node_modules`, and everything in the virtual store are kept. The rule errs
towards keeping: a root kept by mistake makes the SBOM look incomplete and
rejects it, which is visible, while a root dropped by mistake could let an
SBOM that omits a shipped package pass.

The components are built from that set, and the run checks the finished SBOM
against it once more before accepting it. This does **not** prove package byte
equality: the deploy output has no bound lockfile, so hashes come from the
current workspace lockfile, and two artifacts with the same `name@version` set
but different bytes cannot be told apart. Edges come from the deploy's own
links, so they are its topology, not the lockfile's.

### When the deploy differs from the lockfile closure

`rush deploy` does not copy the lockfile closure. Its extractor
(`@rushstack/package-extractor`, read at Rush 5.182.1) starts at the deployed
project and follows each package's own `package.json`: the keys of
`dependencies`, `peerDependencies` and `optionalDependencies`. Unless the
scenario sets `omitPnpmWorkaroundLinks`, it also copies, for every package it
copies, the version pnpm hoisted under the same name. So a deploy made with a
default scenario can lack closure packages and hold packages outside the
closure. The SBOM lists what the deploy holds. A `deploy:` note counts both
sides and lists each package under its class, and every component outside the
closure carries `sbom-rush:deploy-reach`:

| Class | What happens | What changes it |
|---|---|---|
| extension edge | The lockfile gives a package a dependency its `package.json` does not declare, as Rush's `globalPackageExtensions` adds. The deploy never copies that subtree, so the SBOM leaves it out. | No deploy scenario setting. `additionalDependenciesToInclude` applies to workspace projects only. microsoft/rushstack#6267, open, makes `rush deploy` apply `globalPackageExtensions` (it fixes microsoft/rushstack#3849); on a Rush that includes it, this class goes away. No Rush release includes it yet. |
| optional peer | A package names a dependency only in `peerDependenciesMeta`. pnpm links it as an optional peer; the extractor does not read that field. The SBOM leaves the package out. | No deploy scenario setting. |
| hoist replica | pnpm hoisted another version of a package's name to `common/temp/node_modules/.pnpm/node_modules`, and the extractor copied it with its dependencies, so the deploy holds versions nothing in the closure uses. The SBOM lists them, with `sbom-rush:deploy-reach` `hoist-replica` for the copied package and `hoist-replica-dependency` for each dependency copied with it. | `"omitPnpmWorkaroundLinks": true` in the scenario. That also changes what ships: the deploy loses the links that let a package load a dependency it does not declare. |

A package that fits no class is listed under "no known class", and one outside
the closure is marked `outside-closure`. The usual cause is a deploy made from
an older install: run `rush install` and `rush deploy` again.

## Requirements

- Rush 5.172.0 or later. On older Rush, every `rush` command in the repo
  fails with `commandKind must be equal to one of the allowed values`, so
  upgrade Rush before you add the plugin.
- Node ≥ 22
- A Rush repo on pnpm (`pnpmVersion` in `rush.json`) whose
  `common/temp/pnpm-lock.yaml`, or with subspaces the deployed subspace's
  `common/temp/<subspace>/pnpm-lock.yaml`, is lockfile v9 (run `rush install`
  first). Lockfiles written by pnpm 10.30.3, 11.11.0 and 12.6.0 are tested, and
  subspace lockfiles written by Rush 5.172.0 and 5.182.1 with pnpm 10.30.3;
  repos on npm or yarn are refused. No pnpm needs to be on PATH.
- `rush deploy` output whose `extractor-metadata.json` has a `files` list
  (Rush 5.172.0 and 5.177.2 write one; those are the versions checked).

## Exit codes

Shared with `@butshouldwe/rush-fallow-plugin` - both tools use one family vocabulary.
Applies identically to `rush sbom` (generation), the standalone `sbom-rush`
bin, and `sbom-rush validate` (third-party validation):

| Exit | Meaning |
|---|---|
| `0` | ok |
| `1` | generation failure, or (for `validate`) the file couldn't be read/parsed |
| `2` | usage error |
| `3` | gate tripped - `--fail-on-invalid` found a schema-invalid SBOM |

With `--json-file`, a result file that cannot be written makes the command exit
`1`, whatever the run's own code was.

## Where should SBOMs land?

Recommendation: treat them as **CI-ephemeral artifacts** - generate on every
release build, upload to your compliance pipeline/artifact store keyed by the
stamped git SHA, don't commit them (size, merge noise, instant staleness).
The plugin doesn't impose this: `--out` writes wherever you point it.

## License

MIT, except the CycloneDX schemas in `schemas/`, which are Apache-2.0.
[`schemas/NOTICE.md`](schemas/NOTICE.md) says where each one came from, with
its SHA-256, and what changed; `schemas/LICENSE-APACHE-2.0` is the licence
text. Both ship in the package.
