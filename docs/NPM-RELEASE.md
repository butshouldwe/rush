# Public npm release

The npm registry is the record of what is published. The Publish workflow
processes this repository's packages in this order:

1. `@butshouldwe/rush-config-plugin`
2. `@butshouldwe/rush-fallow-plugin`
3. `@butshouldwe/rush-sbom-plugin`
4. `@butshouldwe/rush-worktree-plugin`
5. `@butshouldwe/rush-oxfmt-plugin`
6. `@butshouldwe/rush-operation-priority-plugin`

The first four names replace `@butshouldwe/config-rush`, `@butshouldwe/fallow-rush`,
`@butshouldwe/sbom-rush` and `@butshouldwe/worktree-rush`. Until a package
exists on npm under its current name, do not dispatch a live (`dry_run: false`)
release that includes it. The job publishes the packages in order; a package
without a published version and trusted publisher can fail after the earlier
packages are already public. Complete the first-publish steps below first.

## Protect the release environment

1. Verify that this GitHub repository is public. GitHub Actions cannot generate
   npm provenance from a private repository.
2. In Settings > Environments, create `npm-release`. Verify the release
   approver's GitHub account and add it as a required reviewer.
3. Stop if the repository plan cannot enforce a required reviewer. Naming an
   environment in the workflow does not enforce reviewer approval.
4. Set deployment branches to selected branches and allow only `main`. Disable
   administrator bypass. Enable prevent self-review when a separate maintainer
   dispatches releases. Leave it off only if the same maintainer must dispatch
   and approve.
5. Check repository, organization, and environment secrets. Do not store or
   pass `NPM_TOKEN`, `NODE_AUTH_TOKEN`, or any other npm write token.

## Inspect a dry run

1. Dispatch **Publish** from `main` with `dry_run: true` and `packages`
   naming only the approved package directories. The input is a
   space-separated list; the default is all six. For a package's first
   release under its current name, name only that package's directory, for
   example `packages/rush-worktree-plugin`. The build job has no
   OIDC permission. A dry run does not publish to npm or prove publish
   authorization or reviewer enforcement. It verifies an existing version's
   bytes and skips it, so an already-published package does not fail the run.
2. Download the `npm-release` artifact from that run. Extract it into an empty
   directory. Read `manifest.json` and `SHA256SUMS`. Compare the package names
   and versions with the approved release.
3. Run `sha256sum -c SHA256SUMS` from the extracted directory. List each
   tarball's contents with `tar -tzf`. Stop on a failed checksum, unexpected
   file, or host path. Use the exact checked tarballs. Do not repack them.

## Publish a package for the first time

A package must exist on npm before you can configure its trusted publisher.
Publish only packages the release approver has approved. Follow the package
order above.

1. Use a maintainer's npm account with publish access to the package scope.
   Enable account 2FA and store recovery codes offline. Do not create an
   automation token.
2. In a dedicated shell, use Node 22.14.0 or later and npm 11.5.1 or later.
   Work in the extracted artifact directory without a project `.npmrc`.
   Use an empty user config so scoped registry settings cannot override the
   public registry:

   ```sh
   export NPM_CONFIG_USERCONFIG="$(mktemp)"
   export NPM_CONFIG_BROWSER=false
   npm --version
   npm login --registry=https://registry.npmjs.org/ --auth-type=web
   npm whoami --registry=https://registry.npmjs.org/
   ```

   Open the login URL in a graphical browser. Do not copy the temporary
   config into a repository or workflow.
3. Confirm the approved name and version are absent from npm. Stop if that
   cannot be verified. Set `tarball` to the exact checked file and run:

   ```sh
   npm publish "$tarball" --ignore-scripts --access=public --registry=https://registry.npmjs.org/
   ```

   Complete interactive 2FA. Keep one-time codes out of scripts and logs.
   Do not use `--provenance` for an interactive publish outside GitHub Actions.
4. Read the released version anonymously from public npm. Verify
   `dist.integrity` and compare the downloaded tarball's SHA-512 with the
   checked file. Verify that `latest` points to the intended version, not a
   staging placeholder. If npm reports that the publish is still processing,
   retry the anonymous read for at least ten minutes before reporting failure.
   Do not republish while the outcome is unknown.
5. Log out and remove the temporary config. If logout fails, resolve it before
   deleting the config. Close the dedicated shell after cleanup:

   ```sh
   npm logout --registry=https://registry.npmjs.org/ &&
     rm -- "$NPM_CONFIG_USERCONFIG" &&
     unset NPM_CONFIG_USERCONFIG NPM_CONFIG_BROWSER
   ```

## Configure Trusted Publishing

1. In each package's npm settings, add a GitHub Actions publisher under
   **Trusted publishing**. Use these values:

   | Field                | Value             |
   | -------------------- | ----------------- |
   | Organization or user | `butshouldwe`     |
   | Repository           | `rush`          |
   | Workflow filename    | `publish.yml`     |
   | Environment name     | `npm-release`     |
   | Allowed actions      | Stage only        |

   Enter the workflow filename, not its path. `npm stage publish` is always
   allowed; leave direct `npm publish` off. Every release then needs two
   approvals: the `npm-release` environment in GitHub, and a maintainer's 2FA
   approval of the staged version on npm. Allow direct publish only while you
   must use `action: publish`, and turn it off again afterwards.
2. Under **Publishing access**, select **Require two-factor authentication and
   disallow tokens**. This blocks traditional publishing tokens but allows
   Trusted Publishing with OIDC.
3. Create the publisher when an approved, unpublished version is ready. It
   expires if its first successful publish does not occur within two days.
   Recreate an expired publisher before the next approved release. Do not bump
   a version to test authentication. Verify the binding if the repository
   changes identity.

## Version the packages

Every pull request that changes a published package adds a change file
(`rush change`). A release turns all pending change files into new versions
in one pull request, before anything is published:

1. Dispatch **Version** from `main`. It runs `scripts/version-bump.mjs`,
   which runs `rush version --bump` and then checks the result: every package
   whose change files ask for a bump has a higher version, no other package
   moved, and no change file is left. It also drops the
   `.public-export-emails` entries that only the change files used. The run
   summary lists each package's old and new version.
2. The job pushes the bump to a `release/version-<run number>` branch and
   links its compare page in the run summary. Open the pull request from that
   link. A push made with `GITHUB_TOKEN` starts no workflow, so CI runs when
   you open the pull request.
3. Review the versions and CHANGELOG entries, and merge it like any other
   pull request.

From a clean checkout, `node scripts/version-bump.mjs` does the same locally
and commits nothing.

A bump needs no other edit. The testbed fixture references the plugin
tarballs by unversioned names, and the SBOM goldens record the tool's own
version as a placeholder. `scripts/version-bump.test.mjs` fails if either
changes back.

## Release through the workflow

`action` chooses what the publish job does. The default, `stage`, runs
`npm stage publish` (npm 11.15.0 or later; Node 26 ships a newer npm): each
version is uploaded with provenance but stays private until a maintainer
approves it with 2FA. `publish` runs a direct `npm publish` and needs a trusted
publisher that allows it. `verify` runs no publish job and needs no OIDC.

1. Merge the Version pull request first, so `main` carries the versions you
   mean to release. Get approval for the version changes and every package in
   the workflow. Dispatch **Publish** from `main` with `dry_run: false`, `action: stage` and
   `packages` naming only the approved package directories.
2. Have the release approver verify the source commit, checks, and artifact
   from that run before approving the waiting `npm-release` job.
3. Check the job output. The job installs no project dependencies and runs
   no package lifecycle scripts. It stages the same checksummed tarballs with
   OIDC and `--provenance`, and prints each stage id. It skips an existing
   version only when registry integrity and downloaded bytes match. A skip
   does not prove OIDC authorization. Unknown registry errors stop the job.
4. Review and approve each staged version with 2FA: `npm stage list`,
   `npm stage view <stage-id>` (or `npm stage download <stage-id>` and compare
   its sha256 with `SHA256SUMS`), then `npm stage approve <stage-id>`, or use
   **Staged Packages** on npmjs.com. Reject anything you did not expect with
   `npm stage reject <stage-id>`.
5. Dispatch **Publish** from `main` with `action: verify` and the same
   `packages`. The build job repacks, then checks anonymously that each
   version is public, matches the repacked bytes, and has provenance. A version
   still waiting for approval fails with "not public yet".

With `action: publish`, step 3 publishes directly, then waits for each version
to appear and checks its provenance and downloaded bytes in the same job, and
steps 4 and 5 do not apply.

A failed npm command prints only npm's error code, for example
`npm/tar command failed (npm error code E403)`, never npm's other output,
which can carry authorization headers. E403 or E404 while publishing usually
means the trusted publisher does not allow that action for the package, or does
not match `butshouldwe` / `rush` / `publish.yml` / `npm-release`.

## Handle a failed or bad release

1. For a partial failure, check each intended version in npm before rerunning.
   Do not treat an unreadable registry response as proof of absence. A staged
   version is not public until approved, so the script may read it as absent
   (npm does not document what `npm view` returns for it). Staged and published
   versions share one version index, so staging the same version again should
   fail: run `npm stage list` and approve or reject the pending version before
   you rerun a stage.
2. If a bad version is public, have the release approver decide whether to
   deprecate it and approve a new version. npm versions are immutable. Do not
   overwrite or attempt to republish a version.
3. To stop future releases, get approval before disabling the workflow and
   removing its trusted publisher.

## References

- [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers)
- [npm provenance](https://docs.npmjs.com/generating-provenance-statements)
- https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment
