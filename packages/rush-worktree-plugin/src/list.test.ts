import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatListReport, listWorktrees, listWorktreesAsync, parseWorktreeList } from './list.js';
import { removeWorktree } from './remove.js';
import {
  runProcess,
  runProcessAsync,
  type AsyncProcessRunner,
  type ProcessRunner,
} from './stages.js';
import { realTmpDir } from './testing/realTmpDir.js';
import { createWorktree } from './worktree.js';

/** git with a throwaway identity, output trimmed. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitIn(cwd: string, name: string): string {
  fs.writeFileSync(path.join(cwd, name), name);
  git(cwd, 'add', name);
  git(cwd, 'commit', '-qm', name);
  return git(cwd, 'rev-parse', 'HEAD');
}

function create(branch: string, extra: { base?: string } = {}): string {
  const result = createWorktree(repo, { branch, install: false, warmClaude: false, ...extra });
  expect(result.ok, JSON.stringify(result.stages)).toBe(true);
  return result.worktreePath;
}

/** Real git, except that `git worktree …` fails as it does outside a repository. */
const cannotListWorktrees: ProcessRunner = (bin, args, cwd, options) =>
  bin === 'git' && args[0] === 'worktree'
    ? { status: 128, stdout: '', stderr: 'fatal: not a git repository' }
    : runProcess(bin, args, cwd, options);

let tmp: string;
let repo: string;
let root: string;
beforeEach(() => {
  tmp = realTmpDir('worktree-list-');
  repo = path.join(tmp, 'myrepo');
  root = path.join(tmp, '.worktrees', 'myrepo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commitIn(repo, 'README.md');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('parseWorktreeList', () => {
  it('reads every record git prints, flags with and without a reason', () => {
    const porcelain = [
      'worktree /r',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /w/a',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
      'locked',
      '',
      'worktree /w/b',
      'HEAD 3333333333333333333333333333333333333333',
      'branch refs/heads/feat/b',
      'locked on a removable disk',
      'prunable gitdir file points to non-existent location',
      '',
      'worktree /bare.git',
      'bare',
      '',
    ].join('\n');
    expect(parseWorktreeList(porcelain)).toEqual([
      {
        path: '/r',
        head: '1111111111111111111111111111111111111111',
        branch: 'refs/heads/main',
        detached: false,
        bare: false,
      },
      {
        path: '/w/a',
        head: '2222222222222222222222222222222222222222',
        detached: true,
        bare: false,
        locked: {},
      },
      {
        path: '/w/b',
        head: '3333333333333333333333333333333333333333',
        branch: 'refs/heads/feat/b',
        detached: false,
        bare: false,
        locked: { reason: 'on a removable disk' },
        prunable: 'gitdir file points to non-existent location',
      },
      { path: '/bare.git', detached: false, bare: true },
    ]);
  });
});

describe('listWorktrees (real git)', () => {
  it('lists nothing when no worktree exists, and says where it looked', () => {
    const result = listWorktrees(repo);
    expect(result).toMatchObject({ ok: true, layout: 'sibling', root, worktrees: [] });
    expect(formatListReport(result)).toBe(
      `0 worktrees under ${root} (layout sibling)\n  options: defaults (no ${path.join(repo, 'common', 'config', 'rush-plugins', 'rush-worktree-plugin.json')})\n`,
    );
  });

  it('gives each worktree its recorded base and the verdict remove would reach', () => {
    const main = git(repo, 'rev-parse', 'HEAD');
    const mergedPath = create('feat/merged');
    const aheadPath = create('feat/ahead');
    const ahead = commitIn(aheadPath, 'work.txt');
    const dirtyPath = create('feat/dirty');
    fs.writeFileSync(path.join(dirtyPath, 'scratch.txt'), 'not committed');
    create('feat/stacked', { base: 'feat/ahead' });

    const result = listWorktrees(repo);
    expect(result.ok).toBe(true);
    const byBranch = new Map(result.worktrees.map((w) => [w.branch, w]));
    expect([...byBranch.keys()].toSorted()).toEqual([
      'feat/ahead',
      'feat/dirty',
      'feat/merged',
      'feat/stacked',
    ]);

    expect(byBranch.get('feat/merged')).toMatchObject({
      path: mergedPath,
      head: main,
      base: { ref: 'HEAD', oid: main },
      removal: { removable: true, proof: 'ancestry', target: { selectedBy: 'recorded-base' } },
    });
    expect(byBranch.get('feat/ahead')).toMatchObject({
      head: ahead,
      removal: { removable: false },
    });
    expect(byBranch.get('feat/ahead')!.removal.detail).toMatch(
      /^branch is unproven against HEAD @ /,
    );
    expect(byBranch.get('feat/ahead')!.removal).not.toHaveProperty('proof');
    expect(byBranch.get('feat/dirty')!.removal).toMatchObject({
      removable: false,
      detail: 'worktree is dirty; commit or stash changes, or re-run with --force',
    });
    // Stacked on feat/ahead, at its tip: proven against its own base.
    expect(byBranch.get('feat/stacked')).toMatchObject({
      base: { ref: 'feat/ahead', oid: ahead },
      removal: { removable: true, proof: 'ancestry' },
    });

    const text = formatListReport(result);
    expect(text).toContain(
      `✓ feat/merged  ${mergedPath}\n    base      HEAD @ ${main}\n    removable proof ancestry`,
    );
    expect(text).toContain(`· feat/dirty  ${dirtyPath}\n`);
    expect(text).toContain('    kept      worktree is dirty');
  });

  it('changes nothing: every worktree, branch, file and recorded base stays', () => {
    const merged = create('feat/merged');
    const dirty = create('feat/dirty');
    fs.writeFileSync(path.join(dirty, 'scratch.txt'), 'not committed');
    const before = {
      branches: git(repo, 'branch', '--list', '--format=%(refname) %(objectname)'),
      worktrees: git(repo, 'worktree', 'list', '--porcelain'),
      config: git(repo, 'config', '--local', '--list'),
    };

    listWorktrees(repo);
    listWorktrees(repo, { offline: true });

    expect(git(repo, 'branch', '--list', '--format=%(refname) %(objectname)')).toBe(
      before.branches,
    );
    expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before.worktrees);
    expect(git(repo, 'config', '--local', '--list')).toBe(before.config);
    expect(fs.existsSync(merged)).toBe(true);
    expect(fs.readFileSync(path.join(dirty, 'scratch.txt'), 'utf8')).toBe('not committed');
    expect(fs.existsSync(path.join(repo, '.git', 'rush-worktree-recycler'))).toBe(false);
  });

  it('leaves out the source checkout and worktrees outside the layout root', () => {
    create('feat/inside');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/outside', path.join(tmp, 'elsewhere'));
    git(
      repo,
      'worktree',
      'add',
      '-q',
      '--detach',
      path.join(repo, '.git', 'rush-worktree-template', 'template'),
    );

    const result = listWorktrees(repo);
    expect(result.worktrees.map((w) => w.branch)).toEqual(['feat/inside']);
  });

  it('names a detached, a misplaced, a locked and a hand-deleted worktree', () => {
    const detached = path.join(root, 'detached');
    git(repo, 'worktree', 'add', '-q', '--detach', detached);
    const misplaced = path.join(root, 'somewhere', 'else');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/misplaced', misplaced);
    const locked = create('feat/locked');
    git(repo, 'worktree', 'lock', '--reason', 'on a removable disk', locked);
    const deleted = create('feat/deleted');
    fs.rmSync(deleted, { recursive: true, force: true });

    const byPath = new Map(listWorktrees(repo).worktrees.map((w) => [w.path, w]));

    expect(byPath.get(detached)).toMatchObject({ removal: { removable: false } });
    expect(byPath.get(detached)).not.toHaveProperty('branch');
    expect(byPath.get(detached)!.removal.detail).toBe(
      'detached HEAD: worktree-remove --name detached removes it once it is clean and its commits are on a branch (not checked here)',
    );

    expect(byPath.get(misplaced)!.removal).toEqual({
      removable: false,
      detail: `not at the sibling path for feat/misplaced (${path.join(root, 'feat', 'misplaced')}), where worktree-remove looks`,
    });

    expect(byPath.get(locked)).toMatchObject({
      branch: 'feat/locked',
      locked: { reason: 'on a removable disk' },
      removal: {
        removable: false,
        detail: `worktree is locked (on a removable disk); run \`git worktree unlock ${locked}\` first (--force does not override a lock)`,
      },
    });

    // Its directory is gone and git would prune it; remove still converges.
    expect(byPath.get(deleted)).toMatchObject({
      branch: 'feat/deleted',
      prunable: expect.any(String),
      removal: { removable: true, proof: 'ancestry' },
    });
    const text = formatListReport(listWorktrees(repo));
    expect(text).toContain(`(detached at ${git(repo, 'rev-parse', 'HEAD').slice(0, 12)})`);
    expect(text).toContain('(locked: on a removable disk)');
    expect(text).toContain('directory gone: ');
  });

  it('agrees with worktree-remove: a removable worktree removes, a kept one is refused', () => {
    create('feat/merged');
    commitIn(create('feat/ahead'), 'work.txt');
    fs.writeFileSync(path.join(create('feat/dirty'), 'scratch.txt'), 'not committed');
    git(repo, 'worktree', 'lock', create('feat/locked'));
    fs.rmSync(create('feat/deleted'), { recursive: true, force: true });
    const verdicts = new Map(
      listWorktrees(repo).worktrees.map((w) => [w.branch, w.removal.removable]),
    );
    expect(Object.fromEntries(verdicts)).toEqual({
      'feat/merged': true,
      'feat/ahead': false,
      'feat/dirty': false,
      'feat/locked': false,
      'feat/deleted': true,
    });

    for (const [branch, removable] of verdicts) {
      expect(removeWorktree(repo, { branch: branch! }).ok, branch).toBe(removable);
    }
  });

  it('reads the layout from the options file, and lists in-repo worktrees', () => {
    fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-qm', 'ignore worktrees');
    const optionsFile = path.join(
      repo,
      'common',
      'config',
      'rush-plugins',
      'rush-worktree-plugin.json',
    );
    fs.mkdirSync(path.dirname(optionsFile), { recursive: true });
    fs.writeFileSync(optionsFile, JSON.stringify({ layout: 'in-repo' }));

    const inRepo = create('feat/in-repo');
    const result = listWorktrees(repo);
    expect(result).toMatchObject({ layout: 'in-repo', root: path.join(repo, '.worktrees') });
    expect(result.worktrees.map((w) => w.path)).toEqual([inRepo]);
    // The other layout's root holds nothing.
    expect(listWorktrees(repo, { layout: 'sibling' }).worktrees).toEqual([]);
  });

  it('a git that cannot list the worktrees is a failed list, not an empty one', () => {
    const result = listWorktrees(repo, {}, cannotListWorktrees);
    expect(result).toMatchObject({
      ok: false,
      detail: 'fatal: not a git repository',
      worktrees: [],
    });
    expect(formatListReport(result).split('\n')[0]).toBe(
      `✗ cannot list the worktrees of ${repo}: fatal: not a git repository`,
    );
  });

  it('memoizes git log history and bulk-reads git config once across N worktrees (sync & bounded async)', async () => {
    for (let i = 0; i < 8; i++) {
      const wt = create(`feat/w-${i}`);
      if (i % 2 === 1) commitIn(wt, `file-${i}.txt`);
    }

    let syncGitLogs = 0;
    let syncGitConfigs = 0;
    const countingSync: ProcessRunner = (bin, args, cwd, opts) => {
      if (bin === 'git' && args[0] === 'log') syncGitLogs += 1;
      if (bin === 'git' && args[0] === 'config') syncGitConfigs += 1;
      return runProcess(bin, args, cwd, opts);
    };
    const syncResult = listWorktrees(repo, {}, countingSync);
    expect(syncResult.ok).toBe(true);
    expect(syncResult.worktrees).toHaveLength(8);
    expect(syncGitLogs).toBe(1);
    expect(syncGitConfigs).toBe(1);

    let asyncGitLogs = 0;
    let asyncGitConfigs = 0;
    let activeCalls = 0;
    let peakActiveCalls = 0;
    const countingAsync: AsyncProcessRunner = async (bin, args, cwd, opts) => {
      if (bin === 'git' && args[0] === 'log') asyncGitLogs += 1;
      if (bin === 'git' && args[0] === 'config') asyncGitConfigs += 1;
      activeCalls += 1;
      if (activeCalls > peakActiveCalls) peakActiveCalls = activeCalls;
      try {
        return await runProcessAsync(bin, args, cwd, opts);
      } finally {
        activeCalls -= 1;
      }
    };
    const asyncResult = await listWorktreesAsync(
      repo,
      { concurrency: 3 },
      countingAsync,
      countingSync,
    );
    expect(asyncResult).toEqual(syncResult);
    expect(asyncGitLogs).toBe(1);
    expect(asyncGitConfigs).toBe(1);
    expect(peakActiveCalls).toBeLessThanOrEqual(3);
  });
});

describe('removeWorktree dryRun', () => {
  it('reports the verdict and the proof, and removes nothing', () => {
    const worktree = create('feat/merged');
    const result = removeWorktree(repo, { branch: 'feat/merged', dryRun: true });
    expect(result).toMatchObject({ ok: true, removalProof: 'ancestry' });
    expect(result.stages.map((s) => s.name)).toEqual(['removal-preflight']);
    expect(fs.existsSync(worktree)).toBe(true);
    expect(git(repo, 'branch', '--list', 'feat/merged')).not.toBe('');
    expect(git(repo, 'config', '--get', 'branch.feat/merged.worktreeBaseOid')).not.toBe('');
  });

  it('a refused removal is ok: false, with the preflight reason', () => {
    const worktree = create('feat/ahead');
    commitIn(worktree, 'work.txt');
    const result = removeWorktree(repo, { branch: 'feat/ahead', dryRun: true });
    expect(result.ok).toBe(false);
    expect(result.stages[0]?.detail).toMatch(/^branch is unproven against HEAD @ /);
    expect(fs.existsSync(worktree)).toBe(true);
  });
});
