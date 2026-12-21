import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkAncestor, resolveTreeOid } from './gitWorktree.js';
import type { AsyncProcessRunner, ProcessRunner } from './stages.js';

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

export type TargetHistoryIndex =
  | { ok: true; trees: ReadonlyMap<string, { oid: string; depth: number }> }
  | { ok: false; detail: string };

type TreeLookup = { ok: true; oid: string } | { ok: false; detail: string };
type ObjectDirLookup = { ok: true; dir: string } | { ok: false; detail: string };

/** Memoized target-history and object-store lookups shared across a `listWorktrees` run. */
export interface ProofCache {
  readonly targetHistories: Map<string, TargetHistoryIndex>;
  readonly commitTrees: Map<string, TreeLookup>;
  objectDir?: ObjectDirLookup;
}

export function createProofCache(): ProofCache {
  return {
    targetHistories: new Map(),
    commitTrees: new Map(),
  };
}

/** Async memoization cache that coalesces concurrent `git log` / `rev-parse` lookups in flight. */
export interface AsyncProofCache {
  readonly targetHistories: Map<string, Promise<TargetHistoryIndex>>;
  readonly commitTrees: Map<string, Promise<TreeLookup>>;
  objectDir?: Promise<ObjectDirLookup>;
}

export function createAsyncProofCache(): AsyncProofCache {
  return {
    targetHistories: new Map(),
    commitTrees: new Map(),
  };
}

const LOG_HISTORY_ARGS = (targetOid: string): string[] => [
  'log',
  '--first-parent',
  '--no-show-signature',
  `--max-count=${TREE_HISTORY_DEPTH}`,
  '--format=%H %T',
  targetOid,
  '--',
];

function parseHistoryOutput(log: {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}): { parsed: TargetHistoryIndex; targetTree?: string } {
  if (log.error) return { parsed: { ok: false, detail: log.error.message } };
  if (log.status !== 0) {
    return { parsed: { ok: false, detail: firstLine(log.stderr) || 'git log failed' } };
  }
  const trees = new Map<string, { oid: string; depth: number }>();
  let targetTree: string | undefined;
  const lines = log.stdout.split('\n').filter(Boolean);
  for (const [depth, line] of lines.entries()) {
    const [oid, lineTree] = line.split(' ');
    if (oid !== undefined && lineTree !== undefined) {
      if (depth === 0 && FULL_OID.test(lineTree)) targetTree = lineTree;
      if (!trees.has(lineTree)) trees.set(lineTree, { oid, depth });
    }
  }
  return { parsed: { ok: true, trees }, ...(targetTree ? { targetTree } : {}) };
}

function getCommitTree(
  repoRoot: string,
  commitOid: string,
  exec: ProcessRunner,
  cache?: ProofCache,
): TreeLookup {
  const cached = cache?.commitTrees.get(commitOid);
  if (cached) return cached;
  const resolved = resolveTreeOid(repoRoot, commitOid, exec);
  const entry: TreeLookup = resolved.ok
    ? { ok: true, oid: resolved.oid }
    : { ok: false, detail: resolved.detail };
  cache?.commitTrees.set(commitOid, entry);
  return entry;
}

function getCommitTreeAsync(
  repoRoot: string,
  commitOid: string,
  execAsync: AsyncProcessRunner,
  cache?: AsyncProofCache,
): Promise<TreeLookup> {
  const cached = cache?.commitTrees.get(commitOid);
  if (cached) return cached;
  const pending = (async (): Promise<TreeLookup> => {
    const result = await execAsync(
      'git',
      ['rev-parse', '--verify', '--end-of-options', `${commitOid}^{tree}`],
      repoRoot,
    );
    if (result.error) return { ok: false, detail: result.error.message };
    const oid = result.stdout.trim();
    if (result.status !== 0 || !FULL_OID.test(oid)) {
      return {
        ok: false,
        detail:
          (result.stderr || result.stdout).trim() || `could not resolve tree for ${commitOid}`,
      };
    }
    return { ok: true, oid };
  })();
  cache?.commitTrees.set(commitOid, pending);
  return pending;
}

function getTargetHistory(
  repoRoot: string,
  targetOid: string,
  exec: ProcessRunner,
  cache?: ProofCache,
): TargetHistoryIndex {
  const cached = cache?.targetHistories.get(targetOid);
  if (cached) return cached;
  const log = exec('git', LOG_HISTORY_ARGS(targetOid), repoRoot);
  const { parsed, targetTree } = parseHistoryOutput(log);
  cache?.targetHistories.set(targetOid, parsed);
  if (targetTree !== undefined) {
    cache?.commitTrees.set(targetOid, { ok: true, oid: targetTree });
  }
  return parsed;
}

function getTargetHistoryAsync(
  repoRoot: string,
  targetOid: string,
  execAsync: AsyncProcessRunner,
  cache?: AsyncProofCache,
): Promise<TargetHistoryIndex> {
  const cached = cache?.targetHistories.get(targetOid);
  if (cached) return cached;
  const pending = (async (): Promise<TargetHistoryIndex> => {
    const log = await execAsync('git', LOG_HISTORY_ARGS(targetOid), repoRoot);
    const { parsed, targetTree } = parseHistoryOutput(log);
    if (targetTree !== undefined && cache && !cache.commitTrees.has(targetOid)) {
      cache.commitTrees.set(targetOid, Promise.resolve({ ok: true, oid: targetTree }));
    }
    return parsed;
  })();
  cache?.targetHistories.set(targetOid, pending);
  return pending;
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
  cache?: ProofCache,
): { ok: true; match?: { oid: string; depth: number } } | { ok: false; detail: string } {
  const tree = getCommitTree(repoRoot, commitOid, exec, cache);
  if (!tree.ok) return { ok: false, detail: tree.detail };
  const history = getTargetHistory(repoRoot, targetOid, exec, cache);
  if (!history.ok) return history;
  const match = history.trees.get(tree.oid);
  return match === undefined ? { ok: true } : { ok: true, match };
}

async function treeInHistoryAsync(
  repoRoot: string,
  commitOid: string,
  targetOid: string,
  execAsync: AsyncProcessRunner,
  cache?: AsyncProofCache,
): Promise<{ ok: true; match?: { oid: string; depth: number } } | { ok: false; detail: string }> {
  const tree = await getCommitTreeAsync(repoRoot, commitOid, execAsync, cache);
  if (!tree.ok) return { ok: false, detail: tree.detail };
  const history = await getTargetHistoryAsync(repoRoot, targetOid, execAsync, cache);
  if (!history.ok) return history;
  const match = history.trees.get(tree.oid);
  return match === undefined ? { ok: true } : { ok: true, match };
}

/** Git reads `GIT_ALTERNATE_OBJECT_DIRECTORIES` as a `path.delimiter`
 * separated list; an entry containing the delimiter (or starting with a
 * double quote) must be written as a C-style quoted string. */
function alternateEntry(dir: string): string {
  return dir.includes(path.delimiter) || dir.startsWith('"')
    ? `"${dir.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
    : dir;
}

function getObjectDir(repoRoot: string, exec: ProcessRunner, cache?: ProofCache): ObjectDirLookup {
  if (cache?.objectDir) return cache.objectDir;
  const objects = exec('git', ['rev-parse', '--git-path', 'objects'], repoRoot);
  let resolved: ObjectDirLookup;
  if (objects.error) resolved = { ok: false, detail: objects.error.message };
  else if (objects.status !== 0) {
    resolved = {
      ok: false,
      detail: firstLine(objects.stderr) || 'could not locate the object store',
    };
  } else {
    resolved = { ok: true, dir: path.resolve(repoRoot, objects.stdout.trim()) };
  }
  if (cache) cache.objectDir = resolved;
  return resolved;
}

function getObjectDirAsync(
  repoRoot: string,
  execAsync: AsyncProcessRunner,
  cache?: AsyncProofCache,
): Promise<ObjectDirLookup> {
  if (cache?.objectDir) return cache.objectDir;
  const pending = (async (): Promise<ObjectDirLookup> => {
    const objects = await execAsync('git', ['rev-parse', '--git-path', 'objects'], repoRoot);
    if (objects.error) return { ok: false, detail: objects.error.message };
    if (objects.status !== 0) {
      return {
        ok: false,
        detail: firstLine(objects.stderr) || 'could not locate the object store',
      };
    }
    return { ok: true, dir: path.resolve(repoRoot, objects.stdout.trim()) };
  })();
  if (cache) cache.objectDir = pending;
  return pending;
}

function interpretMergeTreeResult(
  r: { status: number | null; stdout: string; stderr: string; error?: Error },
  targetTreeOid: string,
): { ok: true; noop: boolean; reason?: string } | { ok: false; detail: string } {
  if (r.error) return { ok: false, detail: r.error.message };
  if (r.status === 1) {
    return { ok: true, noop: false, reason: 'merging it into the target conflicts' };
  }
  if (r.status !== 0) {
    // Older git has no --write-tree (it exits 129 with usage): the ladder
    // degrades to tiers 1-2 instead of failing the removal outright.
    return {
      ok: true,
      noop: false,
      reason: `merge-tree unavailable (${firstLine(r.stderr) || `exit ${String(r.status)}`})`,
    };
  }
  const tree = r.stdout.split('\n')[0]?.trim() ?? '';
  if (!FULL_OID.test(tree)) return { ok: false, detail: 'merge-tree printed no tree' };
  return tree === targetTreeOid
    ? { ok: true, noop: true }
    : { ok: true, noop: false, reason: 'merging it would change the target' };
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
  cache?: ProofCache,
): { ok: true; noop: boolean; reason?: string } | { ok: false; detail: string } {
  const targetTree = getCommitTree(repoRoot, targetOid, exec, cache);
  if (!targetTree.ok) return { ok: false, detail: targetTree.detail };
  const objectDir = getObjectDir(repoRoot, exec, cache);
  if (!objectDir.ok) return { ok: false, detail: objectDir.detail };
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
          GIT_ALTERNATE_OBJECT_DIRECTORIES: [alternateEntry(objectDir.dir), inherited]
            .filter(Boolean)
            .join(path.delimiter),
        },
      },
    );
    return interpretMergeTreeResult(r, targetTree.oid);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function mergeIsNoopAsync(
  repoRoot: string,
  commitOid: string,
  targetOid: string,
  execAsync: AsyncProcessRunner,
  cache?: AsyncProofCache,
): Promise<{ ok: true; noop: boolean; reason?: string } | { ok: false; detail: string }> {
  const targetTree = await getCommitTreeAsync(repoRoot, targetOid, execAsync, cache);
  if (!targetTree.ok) return { ok: false, detail: targetTree.detail };
  const objectDir = await getObjectDirAsync(repoRoot, execAsync, cache);
  if (!objectDir.ok) return { ok: false, detail: objectDir.detail };
  const inherited = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'worktree-rush-proof-'));
  try {
    const r = await execAsync(
      'git',
      ['merge-tree', '--write-tree', '--no-messages', targetOid, commitOid],
      repoRoot,
      {
        env: {
          GIT_OBJECT_DIRECTORY: scratch,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: [alternateEntry(objectDir.dir), inherited]
            .filter(Boolean)
            .join(path.delimiter),
        },
      },
    );
    return interpretMergeTreeResult(r, targetTree.oid);
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true });
  }
}

function formatHistoryMatch(oid: string, depth: number): ContainmentProof {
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
  cache?: ProofCache,
): ContainmentProof {
  const ancestry = checkAncestor(repoRoot, commitOid, targetOid, exec);
  if (!ancestry.ok) return { ok: false, detail: ancestry.detail };
  if (ancestry.isAncestor)
    return { ok: true, proven: true, tier: 'ancestry', detail: 'ancestor of the target' };

  const history = treeInHistory(repoRoot, commitOid, targetOid, exec, cache);
  if (!history.ok) return { ok: false, detail: history.detail };
  if (history.match !== undefined) {
    return formatHistoryMatch(history.match.oid, history.match.depth);
  }

  const merge = mergeIsNoop(repoRoot, commitOid, targetOid, exec, cache);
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

export async function proveContainedAsync(
  repoRoot: string,
  commitOid: string,
  targetOid: string,
  execAsync: AsyncProcessRunner,
  cache?: AsyncProofCache,
): Promise<ContainmentProof> {
  const ancestry = await execAsync(
    'git',
    ['merge-base', '--is-ancestor', commitOid, targetOid],
    repoRoot,
  );
  if (ancestry.error) return { ok: false, detail: ancestry.error.message };
  if (ancestry.status === 0) {
    return { ok: true, proven: true, tier: 'ancestry', detail: 'ancestor of the target' };
  }
  if (ancestry.status !== 1) {
    return {
      ok: false,
      detail: (ancestry.stderr || ancestry.stdout).trim() || 'git ancestry check failed',
    };
  }

  const history = await treeInHistoryAsync(repoRoot, commitOid, targetOid, execAsync, cache);
  if (!history.ok) return { ok: false, detail: history.detail };
  if (history.match !== undefined) {
    return formatHistoryMatch(history.match.oid, history.match.depth);
  }

  const merge = await mergeIsNoopAsync(repoRoot, commitOid, targetOid, execAsync, cache);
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
