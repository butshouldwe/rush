import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { proveContained } from './proof.js';
import { runProcess, type ProcessRunner } from './stages.js';

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function write(name: string, contents: string): void {
  fs.writeFileSync(path.join(repo, name), contents);
}

function commitAll(message: string): string {
  git('add', '-A');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

/** Squash-merge `branch` into main, the way a hosted "squash and merge" does:
 * one new commit on main whose parent is main, not the branch. */
function squashInto(branch: string): string {
  git('switch', '-q', 'main');
  git('merge', '--squash', '-q', branch);
  return commitAll(`squash ${branch}`);
}

/** Every object the repository holds, loose and packed. */
function objectCount(): number {
  const stats = Object.fromEntries(
    git('count-objects', '-v')
      .split('\n')
      .map((line) => line.split(': ') as [string, string]),
  );
  return Number(stats.count) + Number(stats['in-pack']);
}

const LINES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const lines = (edit: (l: string[]) => void) => {
  const l = [...LINES];
  edit(l);
  return `${l.join('\n')}\n`;
};

/** A git older than 2.38: merge-tree has no --write-tree. */
const oldGit: ProcessRunner = (bin, args, cwd, options) =>
  args[0] === 'merge-tree'
    ? { status: 129, stdout: '', stderr: "error: unknown option `write-tree'" }
    : runProcess(bin, args, cwd, options);

/** A repository whose ancestry check fails outright. */
const broken: ProcessRunner = (bin, args, cwd, options) =>
  args[0] === 'merge-base'
    ? { status: 128, stdout: '', stderr: 'fatal: bad object' }
    : runProcess(bin, args, cwd, options);

let tmp: string;
let repo: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-proof-')));
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  write(
    'f.txt',
    lines(() => {}),
  );
  commitAll('init');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A feature branch that edits the top of f.txt and adds a file, then main
 * moves on (bottom of f.txt) BEFORE the squash, so the branch tip's tree is
 * never equal to any commit on main: only a merge can prove it. */
function featureThenDivergedSquash(): { branchOid: string; squashOid: string } {
  git('switch', '-qc', 'feat');
  write(
    'f.txt',
    lines((l) => (l[0] = 'A')),
  );
  commitAll('feat 1');
  write('new.txt', 'new\n');
  const branchOid = commitAll('feat 2');
  git('switch', '-q', 'main');
  write(
    'f.txt',
    lines((l) => (l[7] = 'H')),
  );
  commitAll('main moves on');
  const squashOid = squashInto('feat');
  return { branchOid, squashOid };
}

describe('proveContained: the proof ladder', () => {
  it('tier 1: an ancestor of the target is proven by ancestry', () => {
    git('switch', '-qc', 'feat');
    write('x.txt', 'x\n');
    const branchOid = commitAll('feat');
    git('switch', '-q', 'main');
    git('merge', '-q', '--no-ff', '-m', 'merge feat', 'feat');

    const proof = proveContained(repo, branchOid, git('rev-parse', 'HEAD'), runProcess);

    expect(proof).toMatchObject({ ok: true, proven: true, tier: 'ancestry' });
  });

  it('tier 2: an up-to-date squash merge is tree-equivalent, even after later target commits', () => {
    git('switch', '-qc', 'feat');
    write('x.txt', 'x\n');
    const branchOid = commitAll('feat');
    const squashOid = squashInto('feat');
    write('later.txt', 'later\n');
    const target = commitAll('unrelated later work');

    const proof = proveContained(repo, branchOid, target, runProcess);

    expect(proof).toMatchObject({ ok: true, proven: true, tier: 'tree-equivalent' });
    expect(proof.ok && proof.proven && proof.detail).toContain(squashOid);
  });

  it('tier 3: a squash merge of a branch that was behind main is a merge-tree no-op', () => {
    const { branchOid, squashOid } = featureThenDivergedSquash();
    expect(git('rev-parse', `${branchOid}^{tree}`)).not.toBe(
      git('rev-parse', `${squashOid}^{tree}`),
    );

    const proof = proveContained(repo, branchOid, squashOid, runProcess);

    expect(proof).toMatchObject({ ok: true, proven: true, tier: 'merge-tree-noop' });
  });

  it('tier 3: still proven after unrelated commits land on the target', () => {
    const { branchOid } = featureThenDivergedSquash();
    write('unrelated.txt', 'unrelated\n');
    const target = commitAll('unrelated');

    expect(proveContained(repo, branchOid, target, runProcess)).toMatchObject({
      proven: true,
      tier: 'merge-tree-noop',
    });
  });

  it('stays unproven when the target later edited the same hunk (conflict)', () => {
    const { branchOid } = featureThenDivergedSquash();
    write(
      'f.txt',
      lines((l) => (l[0] = 'A-edited-on-main')),
    );
    const target = commitAll('rework the same line');

    const proof = proveContained(repo, branchOid, target, runProcess);

    expect(proof).toMatchObject({ ok: true, proven: false });
    expect(proof.ok && !proof.proven && proof.detail).toMatch(/conflict/);
  });

  it('stays unproven for a branch with one commit beyond what was squashed', () => {
    const { squashOid } = featureThenDivergedSquash();
    git('switch', '-q', 'feat');
    write('extra.txt', 'extra\n');
    const branchOid = commitAll('one more commit');

    const proof = proveContained(repo, branchOid, squashOid, runProcess);

    expect(proof).toMatchObject({ ok: true, proven: false });
    expect(proof.ok && !proof.proven && proof.detail).toMatch(/would change the target/);
  });

  it('stays unproven when the squash merge was later reverted on the target', () => {
    const { branchOid } = featureThenDivergedSquash();
    git('revert', '--no-edit', 'HEAD');
    const target = git('rev-parse', 'HEAD');

    expect(proveContained(repo, branchOid, target, runProcess)).toMatchObject({
      ok: true,
      proven: false,
    });
  });

  it('writes no objects into the repository, even when the merge creates new trees', () => {
    const { squashOid } = featureThenDivergedSquash();
    git('switch', '-q', 'feat');
    write('extra.txt', 'extra\n');
    const branchOid = commitAll('one more commit');
    const before = objectCount();
    const scratch: string[] = [];
    const realMkdtemp = fs.mkdtempSync.bind(fs);
    const spy = vi.spyOn(fs, 'mkdtempSync').mockImplementation(((prefix: string) => {
      const dir = realMkdtemp(prefix);
      scratch.push(dir);
      return dir;
    }) as typeof fs.mkdtempSync);

    let proof;
    try {
      proof = proveContained(repo, branchOid, squashOid, runProcess);
    } finally {
      spy.mockRestore();
    }

    expect(proof.ok && proof.proven).toBe(false); // the merge produced a NEW tree…
    expect(objectCount()).toBe(before); // …which landed in the scratch store, not here
    expect(scratch).toHaveLength(1); // and the scratch store is gone afterwards
    expect(fs.existsSync(scratch[0]!)).toBe(false);
  });

  it('degrades to tiers 1-2 when merge-tree --write-tree is unavailable', () => {
    const { branchOid, squashOid } = featureThenDivergedSquash();

    const proof = proveContained(repo, branchOid, squashOid, oldGit);

    expect(proof).toMatchObject({ ok: true, proven: false });
    expect(proof.ok && !proof.proven && proof.detail).toMatch(/merge-tree unavailable/);
  });

  it('reports an inspection failure instead of a verdict when ancestry cannot be checked', () => {
    const head = git('rev-parse', 'HEAD');

    expect(proveContained(repo, head, head, broken)).toMatchObject({ ok: false });
  });
});
