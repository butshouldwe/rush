import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deleteBranchAtomically,
  removeWorktree,
  formatRemoveReport,
  type RemoveOptions,
} from './remove.js';
import { runProcess, UsageError, type ProcessRunner } from './stages.js';
import { createWorktree } from './worktree.js';
import { SEEDABLE_KEYS } from './claudeState.js';
import { realTmpDir } from './testing/realTmpDir.js';

/** Opt in to every agent-state copy, as a repo's options file can. */
const ALL_CLAUDE_STATE = { seedKeys: [...SEEDABLE_KEYS], copySettingsLocal: true };

function gitOid(ref: string = 'HEAD', cwd: string = repo): string {
  return execFileSync('git', ['rev-parse', '--verify', ref], { cwd, encoding: 'utf8' }).trim();
}

function commitFile(cwd: string, name: string, contents: string, message: string): string {
  fs.writeFileSync(path.join(cwd, name), contents);
  execFileSync('git', ['add', name], { cwd });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', message], {
    cwd,
  });
  return gitOid('HEAD', cwd);
}

function branchExists(branch: string): boolean {
  return (
    execFileSync('git', ['branch', '--list', branch], { cwd: repo, encoding: 'utf8' }).trim() !== ''
  );
}

/** git with a throwaway identity, output trimmed. */
function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

let tmp: string;
let repo: string;
beforeEach(() => {
  tmp = realTmpDir('worktree-remove-');
  repo = path.join(tmp, 'myrepo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
    cwd: repo,
  });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('removeWorktree (real git)', () => {
  it('canonicalizes a relative --from to the create path before removal', () => {
    const branch = 'feat/relative-from';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    const originalCwd = process.cwd();
    let removed;
    try {
      process.chdir(repo);
      removed = removeWorktree(repo, { branch, from: '.' });
    } finally {
      process.chdir(originalCwd);
    }

    expect(removed.worktreePath).toBe(created.worktreePath);
    expect(removed.ok).toBe(true);
    expect(fs.existsSync(created.worktreePath)).toBe(false);
    expect(branchExists(branch)).toBe(false);
  });

  it('refuses atomic branch deletion when the expected oid is stale', () => {
    const branch = 'feat/stale-delete';
    execFileSync('git', ['branch', branch], { cwd: repo });
    const staleOid = gitOid(branch);
    const movedOid = commitFile(repo, 'moved.txt', 'moved', 'move branch target');
    execFileSync('git', ['update-ref', `refs/heads/${branch}`, movedOid], { cwd: repo });

    const deleted = deleteBranchAtomically(repo, branch, staleOid);

    expect(deleted.ok).toBe(false);
    expect(deleted.detail).toContain('refusing to delete');
    expect(branchExists(branch)).toBe(true);
    expect(gitOid(branch)).toBe(movedOid);
  });

  it('refuses to delete a branch checked out in another linked worktree', () => {
    const branch = 'feat/checked-out-elsewhere';
    const otherWorktree = path.join(tmp, 'other-worktree');
    execFileSync('git', ['branch', branch], { cwd: repo });
    execFileSync('git', ['worktree', 'add', '-q', otherWorktree, branch], { cwd: repo });

    const refused = removeWorktree(repo, { branch });

    expect(refused.ok).toBe(false);
    expect(refused.stages.at(-1)?.name).toBe('branch-delete');
    expect(refused.stages.at(-1)?.detail).toContain('checked out in a worktree');
    expect(branchExists(branch)).toBe(true);
    expect(gitOid('HEAD', otherWorktree)).toBe(gitOid(branch));
  });

  it('removes worktree, deletes the merged branch, prunes state, sweeps empty parents', () => {
    const claudeJson = path.join(tmp, 'claude.json');
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }),
    );
    const created = createWorktree(repo, {
      branch: 'feat/x',
      install: false,
      claudeJsonPath: claudeJson,
      claude: ALL_CLAUDE_STATE,
    });
    expect(created.ok).toBe(true);
    expect(
      JSON.parse(fs.readFileSync(claudeJson, 'utf8')).projects[created.worktreePath],
    ).toBeDefined();

    commitFile(created.worktreePath, 'feature.txt', 'merged', 'feature work');
    execFileSync(
      'git',
      [
        '-c',
        'user.email=t@t',
        '-c',
        'user.name=t',
        'merge',
        '--no-ff',
        '-qm',
        'merge feature',
        'feat/x',
      ],
      { cwd: repo },
    );
    const targetOid = gitOid();

    const removed = removeWorktree(repo, {
      branch: 'feat/x',
      mergedInto: targetOid,
      claudeJsonPath: claudeJson,
    });
    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('ancestry');
    expect(removed.resolvedTargetOid).toBe(targetOid);
    expect(removed.stages.map((s) => s.name)).toEqual([
      'removal-preflight',
      'git-worktree-remove',
      'branch-delete',
      'state-prune',
    ]);
    expect(fs.existsSync(created.worktreePath)).toBe(false);
    // merged branch deleted
    const branches = execFileSync('git', ['branch', '--list', 'feat/x'], {
      cwd: repo,
      encoding: 'utf8',
    });
    expect(branches.trim()).toBe('');
    // seeded entry pruned
    expect(removed.claudePrune?.action).toBe('pruned');
    expect(
      JSON.parse(fs.readFileSync(claudeJson, 'utf8')).projects[created.worktreePath],
    ).toBeUndefined();
    // the empty feat/ parent dir was swept; .worktrees/myrepo itself remains
    expect(fs.existsSync(path.join(tmp, '.worktrees', 'myrepo', 'feat'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, '.worktrees', 'myrepo'))).toBe(true);
    expect(formatRemoveReport(removed)).toContain('✓ removed feat/x');
  });

  it('is converge-flavored: removing an already-absent worktree/branch succeeds', () => {
    const result = removeWorktree(repo, {
      branch: 'feat/never-existed',
      claudeJsonPath: path.join(tmp, 'missing-claude.json'),
    });
    expect(result.ok).toBe(true);
    expect(result.removalProof).toBe('not-needed');
    expect(result.stages[0]!.name).toBe('removal-preflight');
    expect(result.stages[0]!.detail).toContain('not needed');
    for (const s of result.stages.slice(1, 3)) expect(s.detail).toContain('already absent');
    expect(result.stages.at(-1)?.detail).toContain('does not exist');
  });

  it('refuses a dirty worktree without --force, with a hint; --force removes it', () => {
    const created = createWorktree(repo, {
      branch: 'feat/dirty',
      install: false,
      warmClaude: false,
    });
    expect(created.ok).toBe(true);
    fs.writeFileSync(path.join(created.worktreePath, 'untracked.txt'), 'wip');

    const refused = removeWorktree(repo, { branch: 'feat/dirty', mergedInto: 'HEAD' });
    expect(refused.ok).toBe(false);
    const stage = refused.stages.find((s) => s.name === 'removal-preflight');
    expect(stage?.ok).toBe(false);
    expect(stage?.detail).toContain('--force');
    expect(fs.existsSync(created.worktreePath)).toBe(true); // untouched
    expect(branchExists('feat/dirty')).toBe(true);

    const forced = removeWorktree(repo, { branch: 'feat/dirty', force: true });
    expect(forced.ok).toBe(true);
    expect(forced.removalProof).toBe('forced');
    expect(fs.existsSync(created.worktreePath)).toBe(false);
  });

  it('refuses an unmerged branch before mutation; re-run with --force removes it', () => {
    const created = createWorktree(repo, {
      branch: 'feat/ahead',
      install: false,
      warmClaude: false,
    });
    expect(created.ok).toBe(true);
    fs.writeFileSync(path.join(created.worktreePath, 'new.txt'), 'ahead of main');
    execFileSync('git', ['add', '-A'], { cwd: created.worktreePath });
    execFileSync(
      'git',
      ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'unmerged work'],
      { cwd: created.worktreePath },
    );

    const refused = removeWorktree(repo, { branch: 'feat/ahead' });
    expect(refused.ok).toBe(false);
    expect(refused.stages).toHaveLength(1);
    expect(refused.stages[0]!.name).toBe('removal-preflight');
    expect(fs.existsSync(created.worktreePath)).toBe(true);
    expect(branchExists('feat/ahead')).toBe(true);

    const forced = removeWorktree(repo, { branch: 'feat/ahead', force: true });
    expect(forced.ok).toBe(true);
    const branches = execFileSync('git', ['branch', '--list', 'feat/ahead'], {
      cwd: repo,
      encoding: 'utf8',
    });
    expect(branches.trim()).toBe('');
  });

  it('refuses a detached worktree with an unproven commit', () => {
    const created = createWorktree(repo, {
      branch: 'feat/detached-unproven',
      install: false,
      warmClaude: false,
    });
    execFileSync('git', ['switch', '--detach', '-q'], { cwd: created.worktreePath });
    const detachedOid = commitFile(
      created.worktreePath,
      'detached.txt',
      'unproven',
      'detached work',
    );

    const refused = removeWorktree(repo, { branch: 'feat/detached-unproven' });

    expect(refused.ok).toBe(false);
    expect(refused.removalProof).toBeUndefined();
    expect(refused.stages).toHaveLength(1);
    expect(refused.stages[0]!.detail).toContain('detached HEAD');
    expect(refused.stages[0]!.detail).toContain('unproven commits');
    expect(fs.existsSync(created.worktreePath)).toBe(true);
    expect(branchExists('feat/detached-unproven')).toBe(true);
    expect(() =>
      execFileSync('git', ['cat-file', '-e', `${detachedOid}^{commit}`], { cwd: repo }),
    ).not.toThrow();
  });

  it('refuses an unproven detached worktree when the branch is already absent', () => {
    const branch = 'feat/detached-branch-absent';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    execFileSync('git', ['switch', '--detach', '-q'], { cwd: created.worktreePath });
    const detachedOid = commitFile(
      created.worktreePath,
      'detached.txt',
      'unproven',
      'detached work',
    );
    execFileSync('git', ['update-ref', '-d', `refs/heads/${branch}`], { cwd: repo });

    const refused = removeWorktree(repo, { branch });

    expect(refused.ok).toBe(false);
    expect(refused.removalProof).toBeUndefined();
    expect(refused.stages).toHaveLength(1);
    expect(refused.stages[0]!.detail).toContain('detached HEAD');
    expect(refused.stages[0]!.detail).toContain('unproven commits');
    expect(fs.existsSync(created.worktreePath)).toBe(true);
    expect(branchExists(branch)).toBe(false);
    expect(() =>
      execFileSync('git', ['cat-file', '-e', `${detachedOid}^{commit}`], { cwd: repo }),
    ).not.toThrow();
  });

  it('allows --force to remove a detached worktree with an explicit warning', () => {
    const branch = 'feat/detached-forced';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    execFileSync('git', ['switch', '--detach', '-q'], { cwd: created.worktreePath });
    const detachedOid = commitFile(created.worktreePath, 'detached.txt', 'forced', 'detached work');

    const removed = removeWorktree(repo, { branch, force: true });

    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('forced');
    expect(removed.stages[0]!.detail).toContain(
      `warning: forced; detached HEAD ${detachedOid} carries no merge proof`,
    );
    expect(fs.existsSync(created.worktreePath)).toBe(false);
    expect(branchExists(branch)).toBe(false);
  });

  it('removes a detached worktree whose HEAD is contained in the proof target', () => {
    const created = createWorktree(repo, {
      branch: 'feat/detached-contained',
      install: false,
      warmClaude: false,
    });
    execFileSync('git', ['switch', '--detach', '-q'], { cwd: created.worktreePath });

    const removed = removeWorktree(repo, { branch: 'feat/detached-contained' });

    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('ancestry');
    expect(fs.existsSync(created.worktreePath)).toBe(false);
    expect(branchExists('feat/detached-contained')).toBe(false);
  });

  it('refuses a worktree switched to a different branch even with --force', () => {
    const created = createWorktree(repo, {
      branch: 'feat/requested',
      install: false,
      warmClaude: false,
    });
    execFileSync('git', ['switch', '-qc', 'feat/different'], { cwd: created.worktreePath });

    const refused = removeWorktree(repo, { branch: 'feat/requested', force: true });

    expect(refused.ok).toBe(false);
    expect(refused.removalProof).toBeUndefined();
    expect(refused.stages).toHaveLength(1);
    expect(refused.stages[0]!.detail).toContain('different branch');
    expect(refused.stages[0]!.detail).toContain('refusing to remove');
    expect(fs.existsSync(created.worktreePath)).toBe(true);
    expect(branchExists('feat/requested')).toBe(true);
    expect(branchExists('feat/different')).toBe(true);
  });

  it('refuses when the worktree HEAD changes after preflight', () => {
    const branch = 'feat/head-race';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    let symbolicRefCalls = 0;
    const detachBeforeRemoval: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git' && cwd === created.worktreePath && args[0] === 'symbolic-ref') {
        symbolicRefCalls += 1;
        if (symbolicRefCalls === 2) {
          execFileSync('git', ['switch', '--detach', '-q'], { cwd: created.worktreePath });
        }
      }
      return runProcess(bin, args, cwd);
    };

    const refused = removeWorktree(repo, { branch }, detachBeforeRemoval);

    expect(refused.ok).toBe(false);
    expect(refused.stages).toHaveLength(2);
    expect(refused.stages[1]!.name).toBe('git-worktree-remove');
    expect(refused.stages[1]!.detail).toContain('moved after preflight');
    expect(refused.stages[1]!.detail).toContain('refusing to remove');
    expect(fs.existsSync(created.worktreePath)).toBe(true);
    expect(branchExists(branch)).toBe(true);
  });

  it('restores the ref when a checkout appears between the guard and deletion', () => {
    const branch = 'feat/checkout-race';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    commitFile(created.worktreePath, 'race.txt', 'x', 'race commit');
    execFileSync('git', ['merge', '--no-edit', '-q', branch], { cwd: repo });
    execFileSync('git', ['switch', '--detach', '-q'], { cwd: created.worktreePath });

    const calls: string[] = [];
    let sawDelete = false;
    const racingRunner: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git' && args[0] === 'update-ref' && args[1] === '-d') sawDelete = true;
      if (bin === 'git' && args[0] === 'worktree' && args[1] === 'list' && sawDelete) {
        return {
          status: 0,
          stdout: `worktree ${repo}\nHEAD ${'1'.repeat(40)}\n\nworktree ${created.worktreePath}\nHEAD ${'2'.repeat(40)}\nbranch refs/heads/${branch}\n`,
          stderr: '',
          error: undefined,
        };
      }
      calls.push(`${bin} ${args.join(' ')}`);
      return runProcess(bin, args, cwd);
    };

    const refused = removeWorktree(repo, { branch }, racingRunner);

    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('ref restored');
    expect(branchExists(branch)).toBe(true);
    expect(calls.some((c) => c === `git update-ref refs/heads/${branch} `)).toBe(false);
    expect(
      calls.some(
        (c) => c.startsWith(`git update-ref refs/heads/${branch} `) && !c.includes(' -d '),
      ),
    ).toBe(true);
  });

  it('refuses to restore over a branch recreated by another actor', () => {
    const branch = 'feat/recreate-race';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    commitFile(created.worktreePath, 'race3.txt', 'x', 'race commit 3');
    execFileSync('git', ['merge', '--no-edit', '-q', branch], { cwd: repo });
    execFileSync('git', ['switch', '--detach', '-q'], { cwd: created.worktreePath });
    const replacementOid = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo })
      .toString()
      .trim();

    let recreated = false;
    const runner: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git' && args[0] === 'update-ref' && args[1] === '-d') {
        const out = runProcess(bin, args, cwd);
        if (!recreated) {
          recreated = true;
          execFileSync('git', ['update-ref', `refs/heads/${branch}`, replacementOid], {
            cwd: repo,
          });
        }
        return out;
      }
      if (bin === 'git' && args[0] === 'worktree' && args[1] === 'list' && recreated) {
        return {
          status: 0,
          stdout: `worktree ${repo}\nHEAD ${'1'.repeat(40)}\n\nworktree ${created.worktreePath}\nHEAD ${'2'.repeat(40)}\nbranch refs/heads/${branch}\n`,
          stderr: '',
          error: undefined,
        };
      }
      return runProcess(bin, args, cwd);
    };

    const refused = removeWorktree(repo, { branch }, runner);

    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('left untouched');
    const now = execFileSync('git', ['rev-parse', `refs/heads/${branch}`], { cwd: repo })
      .toString()
      .trim();
    expect(now).toBe(replacementOid);
  });

  it('restores the ref when the post-deletion state cannot be verified', () => {
    const branch = 'feat/unverifiable-race';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    commitFile(created.worktreePath, 'race2.txt', 'x', 'race commit 2');
    execFileSync('git', ['merge', '--no-edit', '-q', branch], { cwd: repo });
    execFileSync('git', ['switch', '--detach', '-q'], { cwd: created.worktreePath });

    let sawDelete = false;
    const failingRunner: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git' && args[0] === 'update-ref' && args[1] === '-d') sawDelete = true;
      if (bin === 'git' && args[0] === 'worktree' && args[1] === 'list' && sawDelete) {
        return { status: 1, stdout: '', stderr: 'inspection failed', error: undefined };
      }
      return runProcess(bin, args, cwd);
    };

    const refused = removeWorktree(repo, { branch }, failingRunner);

    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('could not verify post-deletion state');
    expect(branchExists(branch)).toBe(true);
  });

  it('removes a multi-commit squash-merged branch with a tree-equivalent proof', () => {
    const created = createWorktree(repo, {
      branch: 'feat/squashed',
      install: false,
      warmClaude: false,
    });
    commitFile(created.worktreePath, 'one.txt', 'one', 'feature one');
    commitFile(created.worktreePath, 'two.txt', 'two', 'feature two');

    execFileSync('git', ['merge', '--squash', 'feat/squashed'], { cwd: repo });
    execFileSync(
      'git',
      ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'squash feature'],
      { cwd: repo },
    );
    const exactSquashOid = gitOid();
    expect(gitOid('feat/squashed^{tree}')).toBe(gitOid(`${exactSquashOid}^{tree}`));

    const removed = removeWorktree(repo, {
      branch: 'feat/squashed',
      mergedInto: exactSquashOid,
    });

    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('tree-equivalent');
    expect(removed.resolvedTargetOid).toBe(exactSquashOid);
    expect(fs.existsSync(created.worktreePath)).toBe(false);
    expect(branchExists('feat/squashed')).toBe(false);
  });

  it('uses an explicit ancestry proof when the source checkout HEAD is stale', () => {
    const created = createWorktree(repo, {
      branch: 'feat/stale-source',
      install: false,
      warmClaude: false,
    });
    commitFile(created.worktreePath, 'feature.txt', 'merged elsewhere', 'feature work');

    execFileSync('git', ['switch', '-qc', 'integration'], { cwd: repo });
    execFileSync(
      'git',
      [
        '-c',
        'user.email=t@t',
        '-c',
        'user.name=t',
        'merge',
        '--no-ff',
        '-qm',
        'merge feature',
        'feat/stale-source',
      ],
      { cwd: repo },
    );
    const targetOid = gitOid();
    execFileSync('git', ['switch', '-q', 'main'], { cwd: repo });

    const removed = removeWorktree(repo, {
      branch: 'feat/stale-source',
      mergedInto: targetOid,
    });

    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('ancestry');
    expect(removed.resolvedTargetOid).toBe(targetOid);
    expect(branchExists('feat/stale-source')).toBe(false);
  });

  it('a mismatched target refuses without touching worktree, branch, or seeded state', () => {
    const claudeJson = path.join(tmp, 'mismatch-claude.json');
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }),
    );
    const created = createWorktree(repo, {
      branch: 'feat/mismatch',
      install: false,
      claudeJsonPath: claudeJson,
      claude: ALL_CLAUDE_STATE,
    });
    commitFile(created.worktreePath, 'feature.txt', 'unmerged', 'unmerged feature');
    const stateBefore = fs.readFileSync(claudeJson, 'utf8');

    const refused = removeWorktree(repo, {
      branch: 'feat/mismatch',
      mergedInto: 'main',
      claudeJsonPath: claudeJson,
    });

    expect(refused.ok).toBe(false);
    expect(refused.removalProof).toBeUndefined();
    expect(refused.stages).toHaveLength(1);
    expect(refused.stages[0]!.detail).toContain('unproven');
    expect(refused.stages[0]!.detail).toContain('not an ancestor');
    expect(fs.existsSync(created.worktreePath)).toBe(true);
    expect(branchExists('feat/mismatch')).toBe(true);
    expect(fs.readFileSync(claudeJson, 'utf8')).toBe(stateBefore);
  });

  it('proves an up-to-date squash merge after main advances, through first-parent history', () => {
    const created = createWorktree(repo, {
      branch: 'feat/exact-squash',
      install: false,
      warmClaude: false,
    });
    commitFile(created.worktreePath, 'feature.txt', 'feature', 'feature');
    execFileSync('git', ['merge', '--squash', 'feat/exact-squash'], { cwd: repo });
    execFileSync(
      'git',
      ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'squash feature'],
      { cwd: repo },
    );
    const exactSquashOid = gitOid();
    const advanced = commitFile(repo, 'later.txt', 'later mainline work', 'later mainline work');

    // Before the ladder, an advanced main refused here and only the exact
    // squash OID proved it. The squash's tree is still in main's history.
    const removed = removeWorktree(repo, {
      branch: 'feat/exact-squash',
      mergedInto: 'main',
    });
    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('tree-equivalent');
    expect(removed.resolvedTargetOid).toBe(advanced);
    expect(removed.stages[0]!.detail).toContain(exactSquashOid);
    expect(branchExists('feat/exact-squash')).toBe(false);
  });

  it('reports a resolved target with not-needed proof for already-absent state', () => {
    const targetOid = gitOid();
    const result = removeWorktree(repo, {
      branch: 'feat/absent-with-target',
      mergedInto: 'HEAD',
    });

    expect(result.ok).toBe(true);
    expect(result.removalProof).toBe('not-needed');
    expect(result.resolvedTargetOid).toBe(targetOid);
  });

  it('rejects invalid branch names before touching anything', () => {
    expect(() => removeWorktree(repo, { branch: '../evil' })).toThrow(/traversal|not a valid/);
  });
});

// Failure class: in a squash-merging repo the branch is never an ancestor of
// the default branch, and the source checkout lags the remote, so a proof
// against the local HEAD never succeeds without --force.
describe('removeWorktree (remote-aware target, squash merges)', () => {
  let writer: string;
  function configGet(key: string): string | undefined {
    try {
      return gitIn(repo, 'config', '--local', '--get', key);
    } catch {
      return undefined;
    }
  }
  /** Squash-merge the pushed branch on the remote from a second clone, the
   * way a hosted "squash and merge" button does, after main has moved on,
   * then land unrelated work on top. The source checkout sees none of it. */
  function squashOnRemote(branch: string): void {
    gitIn(repo, 'push', '-q', 'origin', branch);
    gitIn(writer, 'pull', '-q', '--ff-only');
    commitFile(writer, 'mainline.txt', 'mainline moved on', 'mainline moved on');
    gitIn(writer, 'fetch', '-q', 'origin', branch);
    gitIn(writer, 'merge', '--squash', '-q', `origin/${branch}`);
    gitIn(writer, 'commit', '-qm', `squash ${branch}`);
    commitFile(writer, 'later.txt', 'later', 'unrelated later work');
    gitIn(writer, 'push', '-q', 'origin', 'main');
  }

  beforeEach(() => {
    const remote = path.join(tmp, 'remote.git');
    gitIn(tmp, 'clone', '-q', '--bare', repo, remote);
    gitIn(repo, 'remote', 'add', 'origin', remote);
    gitIn(repo, 'fetch', '-q', 'origin');
    gitIn(repo, 'remote', 'set-head', 'origin', 'main');
    writer = path.join(tmp, 'writer');
    gitIn(tmp, 'clone', '-q', remote, writer);
    const options = path.join(
      repo,
      'common',
      'config',
      'rush-plugins',
      'rush-worktree-plugin.json',
    );
    fs.mkdirSync(path.dirname(options), { recursive: true });
    fs.writeFileSync(options, JSON.stringify({ base: { fetchMaxAgeSeconds: 0 } }));
  });

  it('proves a branch squash-merged on the remote without --merged-into or --force', () => {
    const created = createWorktree(repo, { branch: 'feat/sq', install: false, warmClaude: false });
    commitFile(created.worktreePath, 'feature.txt', 'feature', 'feature work');
    squashOnRemote('feat/sq');

    const removed = removeWorktree(repo, { branch: 'feat/sq' });

    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('merge-tree-noop');
    expect(removed.resolvedTargetOid).toBe(gitIn(writer, 'rev-parse', 'HEAD'));
    expect(removed.mergeTarget).toMatchObject({ ref: 'origin/main', fetch: 'fetched' });
    expect(fs.existsSync(created.worktreePath)).toBe(false);
    expect(branchExists('feat/sq')).toBe(false);
    // the base record goes with the branch
    expect(configGet('branch.feat/sq.worktreeBase')).toBeUndefined();
    expect(configGet('branch.feat/sq.worktreeBaseOid')).toBeUndefined();
  });

  it('--offline proves against the last-known ref, so an unseen squash stays unproven', () => {
    const created = createWorktree(repo, { branch: 'feat/off', install: false, warmClaude: false });
    commitFile(created.worktreePath, 'feature.txt', 'feature', 'feature work');
    squashOnRemote('feat/off');

    const refused = removeWorktree(repo, { branch: 'feat/off', offline: true });

    expect(refused.ok).toBe(false);
    expect(refused.stages[0]!.detail).toContain('unproven');
    expect(refused.stages[0]!.detail).toContain('--force');
    expect(fs.existsSync(created.worktreePath)).toBe(true);
    expect(branchExists('feat/off')).toBe(true);
    expect(configGet('branch.feat/off.worktreeBase')).toBe('origin/main');
  });

  it('prefers the base recorded at create over the remote default', () => {
    const created = createWorktree(repo, {
      branch: 'feat/local-base',
      base: 'main',
      install: false,
      warmClaude: false,
    });
    commitFile(created.worktreePath, 'feature.txt', 'feature', 'feature work');
    // merged into the LOCAL main only; origin/main never sees it
    gitIn(repo, 'merge', '-q', '--no-ff', '-m', 'merge locally', 'feat/local-base');

    const removed = removeWorktree(repo, { branch: 'feat/local-base' });

    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('ancestry');
    expect(removed.mergeTarget).toMatchObject({ ref: 'main', selectedBy: 'recorded-base' });
  });

  it('keeps refusing a branch with work the target does not contain', () => {
    const created = createWorktree(repo, {
      branch: 'feat/live',
      install: false,
      warmClaude: false,
    });
    commitFile(created.worktreePath, 'feature.txt', 'feature', 'feature work');
    squashOnRemote('feat/live');
    commitFile(created.worktreePath, 'more.txt', 'more', 'work after the squash');

    const refused = removeWorktree(repo, { branch: 'feat/live' });

    expect(refused.ok).toBe(false);
    expect(refused.removalProof).toBeUndefined();
    expect(fs.existsSync(created.worktreePath)).toBe(true);
    expect(branchExists('feat/live')).toBe(true);
  });
});

// Failure class: remove derives a different path than create did, or its
// empty-parent sweep climbs past the worktrees root into the checkout.
describe('removeWorktree (in-repo layout)', () => {
  it('removes an in-repo worktree, sweeps empty parents and keeps <repo>/.worktrees', () => {
    commitFile(repo, '.gitignore', '.worktrees/\n', 'ignore worktrees');
    const created = createWorktree(repo, {
      branch: 'feat/deep/x',
      install: false,
      warmClaude: false,
      layout: 'in-repo',
    });
    expect(created.ok).toBe(true);
    const removed = removeWorktree(repo, { branch: 'feat/deep/x', force: true, layout: 'in-repo' });
    expect(removed.ok).toBe(true);
    expect(removed.worktreePath).toBe(created.worktreePath);
    expect(fs.existsSync(created.worktreePath)).toBe(false);
    const root = path.join(fs.realpathSync(repo), '.worktrees');
    expect(fs.existsSync(path.join(root, 'feat'))).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
    expect(branchExists('feat/deep/x')).toBe(false);
  });
});

/** Working trees git lists, by path. */
function listedWorktrees(): string[] {
  return gitIn(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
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

// Failure class: remove blocks on deleting the tree, or deletes anything but
// the one worktree it proved.
/** A background delete that only records what it was handed. */
function recorder(): {
  calls: Array<{ root: string; names: string[] }>;
  backgroundDelete: (root: string, names: string[]) => void;
} {
  const calls: Array<{ root: string; names: string[] }> = [];
  return { calls, backgroundDelete: (root, names) => calls.push({ root, names }) };
}

describe('removeWorktree (rename, then delete in the background)', () => {
  it('returns once the tree is moved into .git and deregistered, before it is deleted', () => {
    const branch = 'feat/fast';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    const { calls, backgroundDelete } = recorder();

    const removed = removeWorktree(repo, { branch, backgroundDelete });

    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('ancestry');
    const recyclerRoot = path.join(repo, '.git', 'rush-worktree-recycler');
    expect(path.dirname(removed.recycled!)).toBe(recyclerRoot);
    expect(fs.existsSync(created.worktreePath)).toBe(false);
    // the files wait for the background delete; git no longer knows the tree
    expect(fs.existsSync(path.join(removed.recycled!, 'README.md'))).toBe(true);
    expect(listedWorktrees()).toEqual([repo]);
    expect(branchExists(branch)).toBe(false);
    expect(calls).toEqual([{ root: recyclerRoot, names: [path.basename(removed.recycled!)] }]);
    const stage = removed.stages.find((s) => s.name === 'git-worktree-remove');
    expect(stage?.detail).toContain('deleted in the background');
    expect(gitIn(repo, 'status', '--porcelain')).toBe('');
  });

  it('the default background delete removes the recycled tree', async () => {
    const branch = 'feat/real-delete';
    createWorktree(repo, { branch, install: false, warmClaude: false });

    const removed = removeWorktree(repo, { branch });

    expect(removed.ok).toBe(true);
    expect(await eventually(() => !fs.existsSync(removed.recycled!))).toBe(true);
  });

  it('a tree that turns dirty after the preflight is removed in place, so git refuses it', () => {
    const branch = 'feat/late-edit';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    let statusCalls = 0;
    const exec: ProcessRunner = (bin, args, cwd, options) => {
      if (args[0] === 'status' && cwd === created.worktreePath && ++statusCalls === 2) {
        fs.writeFileSync(path.join(created.worktreePath, 'late.txt'), 'written mid-remove');
      }
      return runProcess(bin, args, cwd, options);
    };
    const { calls, backgroundDelete } = recorder();

    const refused = removeWorktree(repo, { branch, backgroundDelete }, exec);

    expect(statusCalls).toBe(2);
    expect(refused.ok).toBe(false);
    const stage = refused.stages.at(-1)!;
    expect(stage.name).toBe('git-worktree-remove');
    expect(stage.detail).toContain('untracked');
    expect(refused.recycled).toBeUndefined();
    expect(fs.readFileSync(path.join(created.worktreePath, 'late.txt'), 'utf8')).toBe(
      'written mid-remove',
    );
    expect(branchExists(branch)).toBe(true);
    expect(calls).toEqual([]);
  });

  it('--force recycles a dirty tree as well', () => {
    const branch = 'feat/forced-recycle';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    fs.writeFileSync(path.join(created.worktreePath, 'wip.txt'), 'wip');
    const { backgroundDelete } = recorder();

    const removed = removeWorktree(repo, { branch, force: true, backgroundDelete });

    expect(removed.ok).toBe(true);
    expect(fs.readFileSync(path.join(removed.recycled!, 'wip.txt'), 'utf8')).toBe('wip');
    expect(listedWorktrees()).toEqual([repo]);
  });

  it.each([
    ['without', false],
    ['with', true],
  ])(
    'a locked worktree is refused in the preflight, %s --force, and removes once unlocked',
    (_, force) => {
      const branch = 'feat/locked-remove';
      const created = createWorktree(repo, { branch, install: false, warmClaude: false });
      gitIn(repo, 'worktree', 'lock', '--reason', 'on a removable disk', created.worktreePath);
      const { calls, backgroundDelete } = recorder();

      const refused = removeWorktree(repo, { branch, backgroundDelete, force });

      expect(refused.ok).toBe(false);
      expect(refused.stages.map((s) => s.name)).toEqual(['removal-preflight']);
      expect(refused.stages[0]?.detail).toBe(
        `worktree is locked (on a removable disk); run \`git worktree unlock ${created.worktreePath}\` first (--force does not override a lock)`,
      );
      expect(fs.existsSync(path.join(created.worktreePath, 'README.md'))).toBe(true);
      expect(listedWorktrees()).toContain(created.worktreePath);
      expect(gitIn(repo, 'branch', '--list', branch)).not.toBe('');
      expect(calls).toEqual([]);

      gitIn(repo, 'worktree', 'unlock', created.worktreePath);
      expect(removeWorktree(repo, { branch, backgroundDelete }).ok).toBe(true);
    },
  );

  it('a locked worktree whose directory is gone keeps its registration and its branch', () => {
    const branch = 'feat/locked-unmounted';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    gitIn(repo, 'worktree', 'lock', created.worktreePath);
    fs.rmSync(created.worktreePath, { recursive: true, force: true });

    const refused = removeWorktree(repo, { branch });

    expect(refused.ok).toBe(false);
    expect(refused.stages[0]?.detail).toMatch(/^worktree is locked; run `git worktree unlock /);
    expect(listedWorktrees()).toContain(created.worktreePath);
    expect(gitIn(repo, 'branch', '--list', branch)).not.toBe('');
  });

  it('a tree deleted by hand: its stale registration goes, so the branch delete converges', () => {
    const branch = 'feat/rm-rf';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });
    fs.rmSync(created.worktreePath, { recursive: true, force: true });

    const removed = removeWorktree(repo, { branch });

    expect(removed.ok).toBe(true);
    expect(removed.stages.find((s) => s.name === 'git-worktree-remove')?.detail).toBe(
      `already absent · deregistered ${created.worktreePath}`,
    );
    expect(branchExists(branch)).toBe(false);
    expect(listedWorktrees()).toEqual([repo]);
  });

  it('leaves every other registration alone, stale or not (no repo-wide prune)', () => {
    const unreachable = path.join(tmp, 'on-an-unmounted-volume');
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'feat/elsewhere', unreachable);
    fs.rmSync(unreachable, { recursive: true, force: true });
    const branch = 'feat/only-me';
    createWorktree(repo, { branch, install: false, warmClaude: false });

    const removed = removeWorktree(repo, { branch, backgroundDelete: () => {} });

    expect(removed.ok).toBe(true);
    expect(listedWorktrees()).toEqual([repo, unreachable]);
  });

  it('hands trees an interrupted delete left behind to the same background delete', () => {
    const branch = 'feat/sweeps';
    createWorktree(repo, { branch, install: false, warmClaude: false });
    const recyclerRoot = path.join(repo, '.git', 'rush-worktree-recycler');
    const leftover = `old-${Date.now() - 60 * 60 * 1000}-1-0123abcd`;
    fs.mkdirSync(path.join(recyclerRoot, leftover), { recursive: true });
    const { calls, backgroundDelete } = recorder();

    const removed = removeWorktree(repo, { branch, backgroundDelete });

    expect(calls).toEqual([
      { root: recyclerRoot, names: [path.basename(removed.recycled!), leftover] },
    ]);
  });
});

/** A worktree detached at `commit`, created with no install; returns its path. */
function detachedAt(commit: string, name: string): string {
  const options = { detach: commit, name, install: false, warmClaude: false };
  const created = createWorktree(repo, options);
  expect(created.ok).toBe(true);
  return created.worktreePath;
}

describe('removeWorktree (a detached worktree, by name)', () => {
  it('removes a clean detached worktree whose commits are all on a branch, and deletes no branch', () => {
    const reviewed = commitFile(repo, 'second.txt', 'second', 'second');
    commitFile(repo, 'third.txt', 'third', 'third');
    const worktreePath = detachedAt(reviewed, 'review/second');
    const branches = gitIn(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads');
    const { calls, backgroundDelete } = recorder();

    const removed = removeWorktree(repo, {
      name: 'review/second',
      backgroundDelete,
      claudeJsonPath: path.join(tmp, 'claude.json'),
    });

    expect(removed.ok).toBe(true);
    expect(removed.name).toBe('review/second');
    expect(removed.branch).toBeUndefined();
    expect(removed.removalProof).toBe('reachable');
    expect(removed.stages.map((s) => s.name)).toEqual([
      'removal-preflight',
      'git-worktree-remove',
      'state-prune',
    ]);
    expect(removed.stages[0]!.detail).toBe(
      `proof reachable (detached HEAD ${reviewed} and every commit its reflog and per-worktree refs hold are on a local or remote-tracking branch)`,
    );
    expect(fs.existsSync(worktreePath)).toBe(false);
    // The empty parent directory the name's first segment made goes too.
    expect(fs.existsSync(path.dirname(worktreePath))).toBe(false);
    expect(listedWorktrees()).toEqual([repo]);
    expect(gitIn(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe(branches);
    expect(calls).toHaveLength(1);
    expect(formatRemoveReport(removed)).toContain(
      `removed detached worktree review/second (${worktreePath})`,
    );
  });

  it('refuses a detached HEAD that reaches commits on no branch, unless a branch or --force covers them', () => {
    const worktreePath = detachedAt('HEAD', 'bisect/stray');
    const stray = commitFile(worktreePath, 'stray.txt', 'stray', 'stray');

    const refused = removeWorktree(repo, { name: 'bisect/stray' });

    expect(refused.ok).toBe(false);
    expect(refused.stages.map((s) => s.name)).toEqual(['removal-preflight']);
    expect(refused.stages[0]!.detail).toBe(
      `detached HEAD ${stray}, its reflog and its per-worktree refs reach 1 commit on no local or remote-tracking branch; refusing to remove it · put a branch on what you want to keep, or re-run with --force`,
    );
    expect(fs.existsSync(path.join(worktreePath, 'stray.txt'))).toBe(true);

    const forced = removeWorktree(repo, { name: 'bisect/stray', force: true, dryRun: true });
    expect(forced.ok).toBe(true);
    expect(forced.removalProof).toBe('forced');
    expect(fs.existsSync(worktreePath)).toBe(true);

    // A remote-tracking branch counts: the remote has the commit.
    gitIn(repo, 'update-ref', 'refs/remotes/origin/stray', stray);
    const removed = removeWorktree(repo, {
      name: 'bisect/stray',
      backgroundDelete: () => {},
      claudeJsonPath: path.join(tmp, 'claude.json'),
    });
    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('reachable');
    expect(listedWorktrees()).toEqual([repo]);
  });

  it("refuses a commit that only the worktree's HEAD reflog holds, after a checkout left it", () => {
    const worktreePath = detachedAt('HEAD', 'review/left');
    const base = gitIn(worktreePath, 'rev-parse', 'HEAD');
    const left = commitFile(worktreePath, 'left.txt', 'left', 'left');
    // git warns "leaving 1 commit behind": HEAD is back on a branch commit,
    // and only this worktree's reflog still names the fixup.
    gitIn(worktreePath, 'checkout', '-q', '--detach', base);

    const refused = removeWorktree(repo, { name: 'review/left' });

    expect(refused.ok).toBe(false);
    expect(refused.stages[0]!.detail).toBe(
      `detached HEAD ${base}, its reflog and its per-worktree refs reach 1 commit on no local or remote-tracking branch; refusing to remove it · put a branch on what you want to keep, or re-run with --force`,
    );
    expect(fs.existsSync(worktreePath)).toBe(true);

    gitIn(repo, 'branch', 'keep/left', left);
    const removed = removeWorktree(repo, {
      name: 'review/left',
      backgroundDelete: () => {},
      claudeJsonPath: path.join(tmp, 'claude.json'),
    });
    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('reachable');
  });

  it('refuses a commit that only a per-worktree ref holds', () => {
    const worktreePath = detachedAt('HEAD', 'bisect/marked');
    const base = gitIn(worktreePath, 'rev-parse', 'HEAD');
    const marked = commitFile(worktreePath, 'marked.txt', 'marked', 'marked');
    gitIn(worktreePath, 'update-ref', 'refs/worktree/keep', marked);
    gitIn(worktreePath, 'checkout', '-q', '--detach', base);
    // Expire the reflog, so the per-worktree ref is all that holds it.
    gitIn(worktreePath, 'reflog', 'expire', '--expire=now', 'HEAD');

    const refused = removeWorktree(repo, { name: 'bisect/marked' });

    expect(refused.ok).toBe(false);
    expect(refused.stages[0]!.detail).toContain(
      'reach 1 commit on no local or remote-tracking branch',
    );
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  it('refuses a dirty detached worktree, and removes it with --force', () => {
    const worktreePath = detachedAt('HEAD', 'review/dirty');
    fs.writeFileSync(path.join(worktreePath, 'wip.txt'), 'wip');

    const refused = removeWorktree(repo, { name: 'review/dirty' });
    expect(refused.ok).toBe(false);
    expect(refused.stages[0]!.detail).toBe(
      'worktree is dirty; commit or stash changes, or re-run with --force',
    );
    expect(fs.existsSync(path.join(worktreePath, 'wip.txt'))).toBe(true);

    const removed = removeWorktree(repo, {
      name: 'review/dirty',
      force: true,
      backgroundDelete: () => {},
      claudeJsonPath: path.join(tmp, 'claude.json'),
    });
    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('forced');
    expect(fs.readFileSync(path.join(removed.recycled!, 'wip.txt'), 'utf8')).toBe('wip');
    expect(listedWorktrees()).toEqual([repo]);
  });

  it('refuses --name for a worktree on a branch, and names the flag that removes it', () => {
    const branch = 'feat/named';
    const created = createWorktree(repo, { branch, install: false, warmClaude: false });

    const refused = removeWorktree(repo, { name: branch });

    expect(refused.ok).toBe(false);
    expect(refused.stages[0]!.detail).toBe(
      'worktree is on branch feat/named, not detached; remove it with --branch feat/named',
    );
    expect(fs.existsSync(created.worktreePath)).toBe(true);
    expect(branchExists(branch)).toBe(true);
  });

  it('a name with no worktree is already removed', () => {
    const removed = removeWorktree(repo, {
      name: 'review/never',
      claudeJsonPath: path.join(tmp, 'claude.json'),
    });

    expect(removed.ok).toBe(true);
    expect(removed.removalProof).toBe('not-needed');
    expect(removed.stages[0]!.detail).toBe('proof not needed; worktree is already absent');
  });

  it('refuses --name with --branch or --merged-into, and a name git would refuse, before reading anything', () => {
    const cases: Array<[RemoveOptions, string]> = [
      [{ name: 'r/x', branch: 'feat/x' }, '--name and --branch are mutually exclusive'],
      [{ name: 'r/x', mergedInto: 'main' }, '--name and --merged-into are mutually exclusive'],
      [{ name: '../escape' }, 'worktree name "../escape"'],
    ];
    for (const [options, message] of cases) {
      const remove = () => removeWorktree(repo, options);
      expect(remove, message).toThrow(UsageError);
      expect(remove).toThrow(message);
    }
  });
});
