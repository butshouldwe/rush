import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkAncestor, resolveTreeOid } from './gitWorktree.js';
import type { ProcessRunner } from './stages.js';

/** Which rung of the ladder proved that a commit carries nothing the target
 * lacks. */
export type ProofTier = 'ancestry' | 'tree-equivalent' | 'merge-tree-noop';

export type ContainmentProof =
  | { ok: true; proven: true; tier: ProofTier; detail: string }
  | { ok: true; proven: false; detail: string }
  /** The repository could not be inspected: no verdict either way. */
  | { ok: false; detail: string };

/** How far down the target's first-parent history tier 2 looks for a commit
 * whose tree equals the branch tip's. */
export const TREE_HISTORY_DEPTH = 1000;

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.trim().slice(0, 200) ?? '';
}

/** Tier 2: the branch tip's exact tree appears on the target or within its
 * first-parent history. A squash merge of an up-to-date branch produces that
 * tree; later commits on the target do not hide it. Like ancestry, this proves
 * the content landed, not that the target still holds it today. */
function treeInHistory(
  repoRoot: string,
  commitOid: string,
  targetOid: string,
  exec: ProcessRunner,
): { ok: true; match?: { oid: string; depth: number } } | { ok: false; detail: string } {
  const tree = resolveTreeOid(repoRoot, commitOid, exec);
  if (!tree.ok) return { ok: false, detail: tree.detail };
  const log = exec(
    'git',
    [
      'log',
      '--first-parent',
      '--no-show-signature',
      `--max-count=${TREE_HISTORY_DEPTH}`,
      '--format=%H %T',
      targetOid,
      '--',
    ],
    repoRoot,
  );
  if (log.error) return { ok: false, detail: log.error.message };
  if (log.status !== 0) return { ok: false, detail: firstLine(log.stderr) || 'git log failed' };
  const lines = log.stdout.split('\n').filter(Boolean);
  for (const [depth, line] of lines.entries()) {
    const [oid, lineTree] = line.split(' ');
    if (lineTree === tree.oid && oid !== undefined) return { ok: true, match: { oid, depth } };
  }
  return { ok: true };
}

/** Git reads `GIT_ALTERNATE_OBJECT_DIRECTORIES` as a `path.delimiter`
 * separated list; an entry containing the delimiter (or starting with a
 * double quote) must be written as a C-style quoted string. */
function alternateEntry(dir: string): string {
  return dir.includes(path.delimiter) || dir.startsWith('"')
    ? `"${dir.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
    : dir;
}

/** Tier 3: a real three-way merge of the commit into the target changes
 * nothing. That holds for a squash merge whatever happened to the target
 * afterwards, as long as nobody reworked the same lines; a conflict, a reverted
 * merge, or any extra content leaves it unproven. The merge runs against a
 * scratch object store that borrows the repository's objects read-only, so
 * proving writes nothing into the repository. */
function mergeIsNoop(
  repoRoot: string,
  commitOid: string,
  targetOid: string,
  exec: ProcessRunner,
): { ok: true; noop: boolean; reason?: string } | { ok: false; detail: string } {
  const targetTree = resolveTreeOid(repoRoot, targetOid, exec);
  if (!targetTree.ok) return { ok: false, detail: targetTree.detail };
  const objects = exec('git', ['rev-parse', '--git-path', 'objects'], repoRoot);
  if (objects.error) return { ok: false, detail: objects.error.message };
  if (objects.status !== 0) {
    return { ok: false, detail: firstLine(objects.stderr) || 'could not locate the object store' };
  }
  const objectDir = path.resolve(repoRoot, objects.stdout.trim());
  const inherited = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-rush-proof-'));
  try {
    const r = exec(
      'git',
      ['merge-tree', '--write-tree', '--no-messages', targetOid, commitOid],
      repoRoot,
      {
        env: {
          GIT_OBJECT_DIRECTORY: scratch,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: [alternateEntry(objectDir), inherited]
            .filter(Boolean)
            .join(path.delimiter),
        },
      },
    );
    if (r.error) return { ok: false, detail: r.error.message };
    if (r.status === 1)
      return { ok: true, noop: false, reason: 'merging it into the target conflicts' };
    if (r.status !== 0) {
      // Older git has no --write-tree (it exits 129 with usage): the ladder
      // degrades to tiers 1-2 instead of failing the removal outright.
      return {
        ok: true,
        noop: false,
        reason: `merge-tree unavailable (${firstLine(r.stderr) || `exit ${r.status}`})`,
      };
    }
    const tree = r.stdout.split('\n')[0]?.trim() ?? '';
    if (!FULL_OID.test(tree)) return { ok: false, detail: 'merge-tree printed no tree' };
    return tree === targetTree.oid
      ? { ok: true, noop: true }
      : { ok: true, noop: false, reason: 'merging it would change the target' };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Prove that `commitOid` carries no content `targetOid` lacks, cheapest rung
 * first:
 *  1. ancestry: `merge-base --is-ancestor`
 *  2. tree equality with the target or a commit in its first-parent history
 *  3. a `merge-tree --write-tree` of the commit into the target that yields
 *     the target's own tree
 * Unproven is the conservative answer: removal must then be explicit.
 */
export function proveContained(
  repoRoot: string,
  commitOid: string,
  targetOid: string,
  exec: ProcessRunner,
): ContainmentProof {
  const ancestry = checkAncestor(repoRoot, commitOid, targetOid, exec);
  if (!ancestry.ok) return { ok: false, detail: ancestry.detail };
  if (ancestry.isAncestor)
    return { ok: true, proven: true, tier: 'ancestry', detail: 'ancestor of the target' };

  const history = treeInHistory(repoRoot, commitOid, targetOid, exec);
  if (!history.ok) return { ok: false, detail: history.detail };
  if (history.match !== undefined) {
    const { oid, depth } = history.match;
    return {
      ok: true,
      proven: true,
      tier: 'tree-equivalent',
      detail:
        depth === 0
          ? 'tree equals the target'
          : `tree equals ${oid}, ${depth} first-parent commit${depth === 1 ? '' : 's'} below the target`,
    };
  }

  const merge = mergeIsNoop(repoRoot, commitOid, targetOid, exec);
  if (!merge.ok) return { ok: false, detail: merge.detail };
  if (merge.noop) {
    return {
      ok: true,
      proven: true,
      tier: 'merge-tree-noop',
      detail: 'merging it into the target changes nothing',
    };
  }
  return {
    ok: true,
    proven: false,
    detail: `not an ancestor; tree matches none of the last ${TREE_HISTORY_DEPTH} first-parent commits; ${merge.reason}`,
  };
}
