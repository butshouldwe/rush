# Public export check

This repository is public, so every commit is published. Two checks catch an
accidental disclosure. The `checks` CI job exports a filtered copy of HEAD and
scans it (`scripts/public-export.sh`, then `scripts/public-export-check.sh`).
The privacy-scan workflow scans the raw snapshot of every commit a push or
pull request adds, with the same policy, so a later deletion or an export
exclusion cannot hide committed bytes. Exporting does not create a commit,
push, release packages, or change source Git state.

## Export

Requirements: Git, Bash, Python 3.12+ (standard library only) and gitleaks. From a
checkout with the desired changes committed:

```bash
scripts/public-export.sh /path/to/new-public-tree
scripts/public-export-check.sh /path/to/new-public-tree
sha256sum --strict -c .public-export-source
```

The destination must be new or empty, outside the source checkout, and not
an ancestor of it. Existing nonempty destinations are refused. Only HEAD
bytes are exported: uncommitted edits (including edits to the exclude list)
and untracked files never participate. `.public-export-exclude` is the single
source of exclusion policy; patterns are root-relative, case-sensitive
shell globs, and a matching directory excludes its descendants. Comments
and blank lines are ignored; negation, absolute paths and parent traversal
are rejected. The exported scripts and policy can export a fresh public
checkout again without changes to its public file set.

The public-export files under `scripts/` (`public_export.py`,
`public-export.sh`, `public-export-check.sh`, `public-export-drift.py`,
`public-export-corpus.json` and `test_shared_corpus.py`) are copies of the
canonical local-gates public-export source. `.public-export-source` records
the source commit and their SHA-256 hashes. `sha256sum --strict -c .public-export-source` verifies
the copied bytes. Change the canonical source and synchronize these copies;
do not edit them independently.

Repository-owned policy lives in `.public-export-reviewed-text`, and in
`.public-export-emails` when a pending change file carries an automation
address. The email file permits exact addresses within Rush changefile JSON
paths. `rush version --bump` consumes every change file, which leaves those
entries unused, so mark each one `"may_be_unused": true`: the check then
accepts it with no change file present, and the version bump keeps it. The
bump drops an unmarked entry once no change file uses it, and the first change
file that needs that address again has to add it back. The reviewed-text file permits the API key
content rule for one reviewed schema at its exact path and raw-byte SHA-256.
It does not exempt other rules, paths, changed bytes or gitleaks. Both files
reject malformed, duplicate and unused entries. Reserved example email
domains remain built in. Exporter regression tests live with the canonical
source rather than in this repository.

The checker examines every file, path and symlink target and reports
locations and categories without printing matching values. Each location is
a sha256 prefix of the relative path (`path-sha256:<12 hex>`), so no path text
reaches logs; set `PUBLIC_EXPORT_SHOW_PATHS=1` locally to see real paths. The public tree
is text-only: any file that is not valid UTF-8 or contains a NUL byte fails,
including every archive and compressed form, unless it has a reviewed entry
in `.public-export-binaries` (no binary exemptions today). It also fails on
unsafe symlinks, unsupported filesystem entries, read errors, empty input
and files over 32 MiB. It rejects private topology (IPv4 and IPv6 private ranges, including
IPv4-mapped forms), host paths and personal email addresses. Credentials are
checked by both the patterns in `scripts/public_export.py` and `gitleaks dir`,
which must be on PATH (the check fails without it; CI installs a pinned,
checksum-verified release). The only email
exemptions are the reserved example domains and the records in
`.public-export-emails`: today one non-personal change-file identity, scoped
to Rush change-file JSON paths.
There is no credential-prefix prose exemption today. Add any future
exemption narrowly, with a comment and a regression test.

## Threat model

The export check catches **accidental** disclosure by maintainers: a tailnet
hostname in a doc, a host path in a test, a private address in a log, a key
someone forgot about. It is a second layer behind maintainer review and a
clean export; it is not an adversarial security boundary.

In scope: accidental private addresses, hostnames, host paths, personal
emails, credentials (built-in patterns plus gitleaks), and binaries or
archives that would hide them. Repository policies do not weaken the
gitleaks pass: it runs with a fixed config from outside the tree, ignores
`gitleaks:allow` comments and reads no tree `.gitleaksignore`.

Out of scope: content crafted to evade the scanner (for example, ambiguous
IPv6 text such as a hex word like `cafe:` followed by a ULA address, which
reads as one public address), and
maintainers who bypass the export entirely. A maintainer can push to the
public repository directly, so the scanner cannot be the control for that;
review of every public push is. Hostile-input findings are tracked as
follow-ups, not release blockers, unless they show a realistic accident.

## What the export leaves out

`.public-export-exclude` lists paths the filtered copy omits even if one is
committed: agent configuration and instructions, coordination records
(handoffs, progress ledgers, receipts), forge-specific CI configuration, two
decision records and a hook note that are not part of the packages' behavior
contract, an accidentally generated report directory, and a host-specific
benchmark. None of these paths is in the repository today. ADR 0003 (worktree
convergence) is public. An exclusion narrows only the filtered copy: the
privacy-scan workflow still scans every committed path.

## Registries and releases

The export installs and releases nothing. The six publishable manifests
declare MIT, the repository directory, bugs, homepage and
`publishConfig.access: public`, and none pins a registry. A checkout needs no
private registry URL and no credential. Releases go through
`.github/workflows/publish.yml` with npm trusted publishing and provenance;
[NPM-RELEASE.md](NPM-RELEASE.md) describes the flow and its one-time setup.

## Stranger verification

Initialize/commit the exported tree only in a disposable verification
repository when running integration tests: the test harness checks Git
cleanliness and the worktree tests create their own synthetic Git fixtures.
Use an isolated HOME and npm configuration, with public npm as the only
registry and no credentials. Run the commands in CONTRIBUTING.md, including
format and publish checks, plus the export and hash checks above. If a local
Git policy blocks Rush in your checkout, use `install --bypass-policy`
locally; clean public clones do not need the bypass.
