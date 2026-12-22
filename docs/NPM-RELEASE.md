# Public npm release

The npm registry is the record of what is published. A release is two human
steps and no dispatching:

1. Merge the **Version packages** pull request.
2. Approve the staged versions on npm with 2FA.

Everything between those is automatic:

```text
change files on main
  -> Version workflow keeps one "Version packages" PR (branch release/next)
       bump:  scripts/version-bump.mjs, read-only token, no stored credential
       push:  no project code; version files only; then the App pushes and opens the PR
  -> you merge it (bumps package.json, CHANGELOG.json, CHANGELOG.md)
  -> Publish workflow runs on the merged CHANGELOG.json
       plan:    release-npm.mjs pending lists package.json versions npm lacks
       build:   test, pack, record exact bytes, inspect
       publish: npm stage publish with OIDC and provenance (environment npm-release)
  -> you approve each staged version on npm with 2FA   <- the release gate
  -> Verify staged release (daily) checks the approved versions are public
     with the inspected bytes, and goes red if one waits more than 48 hours
```

The ten packages, in release order: `rush-config-plugin`, `rush-fallow-plugin`,
`rush-sbom-plugin`, `rush-worktree-plugin`, `rush-oxfmt-plugin`,
`rush-operation-priority-plugin`, `rush-cache-key-plugin`,
`rush-manifest-lint-plugin`, `rush-impact-plugin`, `rush-hook-runner-plugin`
(all under `@butshouldwe/`, directories under `packages/`).

## Each release

1. Land changes with change files (`rush change`). A change file of type
   `none` releases nothing.
2. The **Version** workflow runs on every push to `main`, in two jobs, so a
   token that can write never meets project code:
   - `bump` installs dependencies and runs `scripts/version-bump.mjs` with a
     read-only token. The script runs `rush version --bump` and checks the
     result: every package whose change files ask for a bump has a higher
     version, no other package moved, and no change file is left except a
     `none` file for a package this release does not bump, which Rush keeps
     until that package's next release. It also drops any
     `.public-export-emails` entry that only the change files used, unless the
     entry is marked `"may_be_unused": true`. The
     job hands over the bump as a patch, with the pull request body
     (`scripts/version-pr-body.mjs`: each package's old -> new version and its
     changelog lines).
   - `push` runs no project code. It applies the patch only if every path is a
     version file (a plugin's `package.json` and `CHANGELOG.*`, deleted change
     files, `.public-export-emails`). Only then does it mint the
     `butshouldwe-release` App token, force-push `release/next` and open or
     update one pull request titled **Version packages**.

   When nothing is pending, a third job closes that pull request. Never edit
   `release/next` by hand; the next run replaces it. From a clean checkout,
   `node scripts/version-bump.mjs` does the same bump locally and commits
   nothing.
3. Review the pull request (CI runs on it, because the App pushed it) and
   merge it.
4. The merge changes `CHANGELOG.json`, which starts **Publish**. Its `plan` job
   runs `node scripts/release-npm.mjs pending`: every publishable package
   (`shouldPublish` in `rush.json`) whose current version is not in the
   registry's list of versions. Dist-tags do not decide: reserved names carry a
   deprecated `0.0.0-reserved` stub tagged `latest`. Nothing pending finishes
   green with no build or publish job. A push always stages and never dry-runs.
5. The `publish` job runs in environment `npm-release` with `id-token: write`
   and runs `npm stage publish` on the checksummed tarballs from the build job.
   It prints each stage id. It skips a version already public with the same
   bytes.
6. Approve each staged version with 2FA: `npm stage list`,
   `npm stage view <stage-id>` (or `npm stage download <stage-id>` and compare
   its sha256 with `SHA256SUMS` in the run's `npm-release` artifact), then
   `npm stage approve <stage-id>`, or use **Staged Packages** on npmjs.com.
   Reject anything unexpected with `npm stage reject <stage-id>`.
7. **Verify staged release** runs daily, read-only, with no OIDC. It takes the
   newest Publish run that staged versions, downloads the artifact it
   inspected, and checks each version is public, matches those bytes and has
   provenance. A version still unapproved is fine for 48 hours after staging,
   then the run goes red. Nothing staged, or everything approved: green. Run it
   from the Actions tab right after approving to confirm at once. It can only
   see a staged release while that run's artifact exists (7 days).

A bump needs no other edit. The testbed fixture references the plugin
tarballs by unversioned names, and the SBOM goldens record the tool's own
version as a placeholder. `scripts/version-bump.test.mjs` fails if either
changes back.

## One-time setup: the release App (repository owner)

The Version workflow needs a GitHub App token, because a push made with the
workflow's own `GITHUB_TOKEN` starts no CI on the pull request, and this
repository does not let Actions create pull requests.

1. Create a GitHub App named `butshouldwe-release` (organization settings >
   Developer settings > GitHub Apps > New). Webhook off. Repository
   permissions: **Contents: Read and write**, **Pull requests: Read and
   write**, nothing else. Make it installable only on this account.
2. Generate a private key (a `.pem` file). Note the App ID shown on the App's
   page.
3. Install the App on the organization with **Only select repositories**:
   `rush` and nothing else.
4. In the `rush` repository, Settings > Secrets and variables > Actions, add
   repository secrets:
   - `RELEASE_APP_ID`: the App ID.
   - `RELEASE_APP_PRIVATE_KEY`: the full text of the `.pem` file.

   Delete the local `.pem` afterwards.
5. If Settings > Actions > General limits allowed actions, allow
   `actions/create-github-app-token@*` (this repository pins it by commit
   SHA). The "Allow GitHub Actions to create and approve pull requests" setting
   is not needed: the App opens the pull request, not `GITHUB_TOKEN`.
6. Do not add the App as a ruleset or branch-protection bypass actor. It
   pushes only `release/next`, which must stay unprotected. `main` stays
   protected: the pull request needs your merge and the usual checks.
7. Run **Version** once from the Actions tab (Run workflow, branch `main`) and
   confirm it opens the pull request.

The workflow reads `RELEASE_APP_ID` through the action's `app-id` input, which
the action marks deprecated in favor of `client-id`. If a later action version
removes it, store the App's Client ID in the secret instead and switch the
input to `client-id`.

## Protect the release environment

1. Verify that this GitHub repository is public. GitHub Actions cannot generate
   npm provenance from a private repository.
2. In Settings > Environments, create `npm-release`. Set deployment branches
   to selected branches and allow only `main`. Disable administrator bypass.
3. Add no required reviewers. The human gate is the npm 2FA approval of each
   staged version: the trusted publisher allows staging only, so nothing this
   workflow does is public until a package owner approves it on npm. A GitHub
   reviewer would be a second approval by the same GitHub account, which adds
   no independent factor. What keeps the publish job safe is the deployment
   branch rule (only `main`, which needs a pull request), and approving only
   the versions listed in the Version packages pull request you merged.
4. Check repository, organization, and environment secrets. Do not store or
   pass `NPM_TOKEN`, `NODE_AUTH_TOKEN`, or any other npm write token. The only
   secrets this repository's workflows read are `RELEASE_APP_ID` and
   `RELEASE_APP_PRIVATE_KEY`, and only the Version workflow reads them.

## Configure Trusted Publishing

Per package, in its npm settings under **Trusted publishing**, add a GitHub
Actions publisher:

| Field                | Value         |
| -------------------- | ------------- |
| Organization or user | `butshouldwe` |
| Repository           | `rush`        |
| Workflow filename    | `publish.yml` |
| Environment name     | `npm-release` |
| Allowed actions      | Stage only    |

Enter the workflow filename, not its path. The job that calls npm must stay in
`publish.yml` and in environment `npm-release`, or npm refuses it.
`npm stage publish` is always allowed; leave direct `npm publish` off. Under
**Publishing access**, select **Require two-factor authentication and disallow
tokens**. A new publisher expires if its first successful publish does not
happen within two days: configure it just before the package's first release.

## Add a new package

A package must exist on npm before it can be bound to trusted publishing, so
the first release of a new name needs two one-time commands from a package
owner, run on their own machine with their own npm login:

1. Add the package (`"shouldPublish": true` in `rush.json`, the `plugins`
   version policy, a change file).
2. Claim the name with a code-free, deprecated stub. This is safe at any time:

   ```sh
   scripts/npm-new-package.sh reserve <pkg>
   ```

3. Shortly before its first release, bind trusted publishing (stage only) and
   require 2FA:

   ```sh
   scripts/npm-new-package.sh trust <pkg>
   ```

   Run `trust` in a terminal so npm can prompt for 2FA. If setting 2FA fails,
   rerun `trust`: it keeps a matching trusted publisher and retries the 2FA
   setting. If the publisher differs or the check fails, the script stops.
   Review the package's Trusted Publisher settings on npm before retrying.

   `<pkg>` is the directory name, for example `rush-oxfmt-plugin`. Run
   `scripts/npm-new-package.sh check <pkg>` first to see the stub without
   logging in.
4. Merge the Version packages pull request as usual.

If a never-published name (one the registry answers 404 for) is pending when
Publish runs, the other packages are staged and the run then fails with a
message naming the package and both commands. Approve the staged versions on
npm first, run the commands, and re-run that Publish run: it then lists only
what is still missing. Re-running before approving would stage versions that
are already staged, which npm refuses.

## Dispatch Publish by hand

**Publish** still has a manual trigger, for a dry run, a verify, or a direct
publish. Dispatch it from `main` with:

- `dry_run: true` (the default): packs and inspects; publishes nothing and
  proves no OIDC authorization. It verifies and skips an already public
  version.
- `action`: `stage` (the default), `publish` (direct `npm publish`; needs a
  trusted publisher that allows it, turn it off again afterwards) or `verify`
  (repacks the listed packages, then checks anonymously that each version is
  public with the same bytes and provenance; no OIDC).
- `packages`: space-separated package directories. The default is all six.

A dispatch takes `packages` as given; only a push consults `pending`. To
inspect a dry run, download the `npm-release` artifact, extract it into an empty
directory, run `sha256sum -c SHA256SUMS`, list each tarball with `tar -tzf`, and
stop on a failed checksum, unexpected file or host path. Do not repack.

A failed npm command prints only npm's error code, for example
`npm/tar command failed (npm error code E403)`, never npm's other output,
which can carry authorization headers. E403 or E404 while publishing usually
means the trusted publisher does not allow that action for the package, or
does not match `butshouldwe` / `rush` / `publish.yml` / `npm-release`.

## Handle a failed or bad release

1. For a partial failure, check each intended version in npm before rerunning.
   Do not treat an unreadable registry response as proof of absence. A staged
   version is not public until approved, so `pending` and the script read it as
   absent. Staged and published versions share one version index, so staging
   the same version again fails: run `npm stage list` and approve or reject the
   pending version before you rerun a stage.
2. If a bad version is public, decide whether to deprecate it and release a
   new version. npm versions are immutable. Do not overwrite or republish one.
3. To stop future releases, disable the Version and Publish workflows and
   remove the packages' trusted publishers.
4. If **Verify staged release** is red, a staged version has waited more than
   48 hours: approve or reject it on npm, then run the workflow again. A
   rejected version needs a new version bump to be staged again.

## References

- [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers)
- [npm provenance](https://docs.npmjs.com/generating-provenance-statements)
- [actions/create-github-app-token](https://github.com/actions/create-github-app-token)
- https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment
