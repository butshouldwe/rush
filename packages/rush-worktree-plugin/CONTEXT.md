# rush-worktree-plugin

Fast, fully-inherited git worktrees: creation, agent-state bootstrap, and
symmetric removal, as a published Rush plugin.

## Language

**Source checkout**:
The main (non-linked) checkout of a repository that a worktree is created
from and inherits state from.
_Avoid_: parent repo, origin checkout

**Worktree**:
A linked git worktree at `<parent-of-repo>/.worktrees/<repo>/<branch>` —
always outside the source checkout.
_Avoid_: sandbox, clone

**Convention path**:
The canonical worktree location `<parent-of-repo>/.worktrees/<repo>/<branch>`.
_Avoid_: family convention path (published surfaces), worktree dir

**Bootstrap**:
The eager transfer of agent state to a new worktree at creation time:
settings copy plus seed. Runs before dependency work.
_Avoid_: warm-up, provisioning

**Seed**:
Patching the source checkout's trust/permission/MCP keys onto the
worktree's path entry in `~/.claude.json`. Copies exactly the five seeded
keys, never session state.
_Avoid_: sync, clone (of state)

**Prune** (state):
The seed's inverse — deleting a removed worktree's `~/.claude.json` entry.
_Avoid_: cleanup (ambiguous with git worktree prune)

**Deregister**:
Deleting one worktree's registration (`.git/worktrees/<id>`) after
authenticating it through its `gitdir` backlink: what `git worktree prune`
does, for that one entry only.
_Avoid_: prune (that is the repo-wide git command, which this plugin no
longer runs)

**Recycler**:
`<source>/.git/rush-worktree-recycler/`, where remove renames a worktree
before a detached process deletes its files.
_Avoid_: trash (suggests a restore, which there is not)

**Engine reuse**:
Running `rush install` in a new worktree with a Rush engine already
installed for its `rushVersion` and Node, in place, instead of
`install-run-rush.js` installing one with npm.
_Avoid_: engine copy, engine link (neither happens)

**Base**:
The commit a new branch starts from: by default the upstream remote's
default branch, fetched first. Recorded in git config as
`branch.<name>.worktreeBase` / `worktreeBaseOid`. Creation-only.
_Avoid_: start point (that is the `--start-point` flag, a local commit),
upstream (a tracking relationship, which a new branch deliberately lacks)

**Merge target**:
The ref a branch must be proven contained in before remove deletes it: the
`--merged-into` ref, else the recorded base, else the default base.
_Avoid_: merge base (git's common-ancestor term)

**Proof ladder**:
Remove's containment proof, cheapest rung first: ancestry, tree equality
with the target or its first-parent history, then a no-op `merge-tree`.
Unproven means refuse.
_Avoid_: merged check (says nothing about squash merges)

**Converge**:
Re-running create (or remove) against an already-existing (or
already-absent) target to repair/complete it rather than refuse. The
recovery story is "run it again".
_Avoid_: repair mode, idempotent retry

**Share** (store/cache):
Symlinking (or junctioning) the source checkout's pnpm store and Rush build
cache into the worktree. An optimization, never a gate.
_Avoid_: cache inheritance

**Filtered install**:
`--to <project>` narrowing of dependency materialization to a project's
dependency graph; the checkout itself stays full.
_Avoid_: sparse (that means a partial checkout, which this deliberately is not)

**Self-heal**:
The SessionStart hook's reactive bootstrap of a hand-rolled worktree,
gated on the directory being a real linked worktree of the source repo.
_Avoid_: auto-trust
