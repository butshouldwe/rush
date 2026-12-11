import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RECYCLER_DIR,
  RECYCLER_SWEEP_MIN_AGE_MS,
  deregisterBlocking,
  recycleWorktree,
  recyclerRootOf,
  spawnBackgroundDelete,
  sweepRecycler,
} from './recycler.js';
import { runProcess } from './stages.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** Working trees git lists, by path. */
function listed(): string[] {
  return git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

function addWorktree(name: string): string {
  const at = path.join(tmp, 'wt', name);
  git(repo, 'worktree', 'add', '-q', '-b', name, at);
  return at;
}

async function eventually(check: () => boolean, ms: number = 15_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    // eslint-disable-next-line no-await-in-loop -- polling: each check follows the last wait.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

let tmp: string;
let repo: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-recycler-')));
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('recycleWorktree', () => {
  it('moves the tree into .git, deregisters only it, and leaves the files for a delete', () => {
    const target = addWorktree('target');
    fs.writeFileSync(path.join(target, 'big.bin'), 'x'.repeat(1024));
    const sibling = addWorktree('sibling');
    const stale = addWorktree('stale');
    fs.rmSync(stale, { recursive: true, force: true });

    const recycled = recycleWorktree(repo, target, runProcess);

    expect(recycled.ok).toBe(true);
    if (!recycled.ok) return;
    expect(recycled.recyclerRoot).toBe(path.join(repo, '.git', RECYCLER_DIR));
    expect(path.dirname(recycled.entry)).toBe(recycled.recyclerRoot);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(path.join(recycled.entry, 'big.bin'), 'utf8')).toHaveLength(1024);
    // only the target's registration went: no repo-wide prune ran
    expect(listed().toSorted()).toEqual([repo, sibling, stale].toSorted());
    expect(git(repo, 'branch', '--list', 'target')).not.toBe('');
    // invisible to the source checkout
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('a locked worktree is refused by git before anything changes', () => {
    const target = addWorktree('locked');
    git(repo, 'worktree', 'lock', target);

    const recycled = recycleWorktree(repo, target, runProcess);

    expect(recycled.ok).toBe(false);
    if (recycled.ok) return;
    expect(recycled.movedTo).toBeUndefined();
    expect(recycled.detail).toContain('locked');
    expect(fs.existsSync(path.join(target, 'README.md'))).toBe(true);
    expect(listed()).toContain(target);
  });

  it('refuses a path that is not a linked worktree of this checkout', () => {
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    const recycled = recycleWorktree(repo, plain, runProcess);
    expect(recycled).toEqual({ ok: false, detail: 'its registration did not authenticate' });
    expect(fs.existsSync(plain)).toBe(true);
  });
});

describe('spawnBackgroundDelete', () => {
  it('deletes the named entries in a detached process', async () => {
    const target = addWorktree('gone');
    const recycled = recycleWorktree(repo, target, runProcess);
    if (!recycled.ok) throw new Error(recycled.detail);

    spawnBackgroundDelete(recycled.recyclerRoot, [recycled.name]);

    expect(await eventually(() => !fs.existsSync(recycled.entry))).toBe(true);
    expect(fs.existsSync(recycled.recyclerRoot)).toBe(true);
  });

  it('skips any name that is not one path segment', async () => {
    const root = path.join(tmp, 'bin-root');
    fs.mkdirSync(path.join(root, 'last'), { recursive: true });
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);

    // Names are handled in order, so once `last` is gone the others were
    // already skipped.
    spawnBackgroundDelete(root, ['../outside', '.', '..', '', 'last']);

    expect(await eventually(() => !fs.existsSync(path.join(root, 'last')))).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
    expect(fs.existsSync(root)).toBe(true);
  });
});

describe('sweepRecycler', () => {
  it('finds entries left by an earlier run, and only old ones with its own names', () => {
    const now = Date.now();
    const root = path.join(repo, '.git', RECYCLER_DIR);
    const old = `wt-${now - RECYCLER_SWEEP_MIN_AGE_MS - 1}-1-0123abcd`;
    const young = `wt-${now - 1000}-1-0123abcd`;
    for (const name of [old, young, 'notes', 'wt-123-1-zz']) {
      fs.mkdirSync(path.join(root, name), { recursive: true });
    }

    expect(sweepRecycler(repo, now)).toEqual({ recyclerRoot: root, names: [old], deregistered: 0 });
  });

  it('deregisters a tree a stopped run moved but never deregistered', () => {
    const now = Date.now();
    const target = addWorktree('half');
    const root = recyclerRootOf(repo)!;
    fs.mkdirSync(root);
    const name = `half-${now - RECYCLER_SWEEP_MIN_AGE_MS - 1}-1-0123abcd`;
    git(repo, 'worktree', 'move', target, path.join(root, name));
    expect(listed()).toContain(path.join(root, name));

    const sweep = sweepRecycler(repo, now);

    expect(sweep).toEqual({ recyclerRoot: root, names: [name], deregistered: 1 });
    expect(listed()).toEqual([repo]);
  });

  it('is undefined when there is no recycler yet', () => {
    expect(sweepRecycler(repo)).toBeUndefined();
  });
});

describe('deregisterBlocking (the scoped prune)', () => {
  it("deletes the target path's stale registration and leaves every other", () => {
    const target = addWorktree('target');
    const unrelated = addWorktree('unrelated');
    const present = addWorktree('present');
    fs.rmSync(target, { recursive: true, force: true });
    fs.rmSync(unrelated, { recursive: true, force: true });

    const result = deregisterBlocking(repo, target, undefined, runProcess);

    expect(result).toEqual({ removed: [target], kept: [] });
    expect(listed().toSorted()).toEqual([repo, unrelated, present].toSorted());
  });

  it('deletes a stale registration elsewhere that still holds the branch', () => {
    const elsewhere = addWorktree('held');
    fs.rmSync(elsewhere, { recursive: true, force: true });

    const result = deregisterBlocking(
      repo,
      path.join(tmp, 'new-path'),
      'refs/heads/held',
      runProcess,
    );

    expect(result.removed).toEqual([elsewhere]);
    git(repo, 'worktree', 'add', '-q', path.join(tmp, 'new-path'), 'held');
  });

  it('keeps a locked registration, as git prune does', () => {
    const target = addWorktree('locked');
    git(repo, 'worktree', 'lock', target);
    fs.rmSync(target, { recursive: true, force: true });

    const result = deregisterBlocking(repo, target, 'refs/heads/locked', runProcess);

    expect(result.removed).toEqual([]);
    expect(result.kept).toEqual([`${target} (locked)`]);
    expect(listed()).toContain(target);
  });

  it('never touches a registration whose tree is still there', () => {
    const present = addWorktree('present');
    const result = deregisterBlocking(repo, present, 'refs/heads/present', runProcess);
    expect(result).toEqual({ removed: [], kept: [] });
    expect(listed()).toContain(present);
  });
});
