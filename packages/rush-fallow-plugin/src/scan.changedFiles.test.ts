import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { baseScope, changedFiles, type ProcessRunner } from './scan.js';
import type { RushRepo } from './types.js';
import { realTmpDir } from './testing/realTmpDir.js';

/**
 * The files an introduced-only run reads as changed, from a real git repository: what each of
 * git's three listings contributes, a rename on both sides, and a Rush root below the git root.
 */

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync(
    'git',
    ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, files: Record<string, string>): void {
  for (const [relative, text] of Object.entries(files)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

/** The plugin's own runner shape, on real git. */
const run: ProcessRunner = (bin, args, cwd) => {
  const result = spawnSync(bin, args, { cwd, encoding: 'utf8' });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
};

/** A git repository whose first commit holds `files`, with hooks and the user's git config
 * left out of the way. Returns its folder and the commit. */
function repoWith(files: Record<string, string>): { dir: string; base: string } {
  const dir = realTmpDir('fallow-changed-files-');
  tmpDirs.push(dir);
  git(dir, ['init', '-q']);
  git(dir, ['config', 'core.hooksPath', path.join(dir, '.no-hooks')]);
  write(dir, files);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'base']);
  return { dir, base: git(dir, ['rev-parse', 'HEAD']) };
}

describe('changedFiles (real git)', () => {
  it('counts commits since the merge base, staged and unstaged edits, untracked files, and both sides of a rename', () => {
    const { dir, base } = repoWith({
      'projects/app/src/committed.js': 'a\n',
      'projects/app/src/staged.js': 'b\n',
      'projects/app/src/unstaged.js': 'c\n',
      'projects/lib/src/moved.js': 'export const moved = 1;\n'.repeat(20),
      'projects/lib/src/deleted.js': 'd\n',
      '.gitignore': 'ignored/\n',
    });
    write(dir, { 'projects/app/src/committed.js': 'a2\n' });
    git(dir, ['mv', 'projects/lib/src/moved.js', 'projects/app/src/moved.js']);
    git(dir, ['rm', '-q', 'projects/lib/src/deleted.js']);
    git(dir, ['commit', '-qam', 'change']);
    write(dir, { 'projects/app/src/staged.js': 'b2\n' });
    git(dir, ['add', 'projects/app/src/staged.js']);
    write(dir, {
      'projects/app/src/unstaged.js': 'c2\n',
      'tools/untracked.js': 'u\n',
      'ignored/skip.js': 'i\n',
    });

    expect(changedFiles(run, dir, base)).toEqual([
      'projects/app/src/committed.js',
      'projects/app/src/moved.js',
      'projects/app/src/staged.js',
      'projects/app/src/unstaged.js',
      'projects/lib/src/deleted.js',
      'projects/lib/src/moved.js',
      'tools/untracked.js',
    ]);
    // Control: git's default rename detection names only the new path, which would leave lib out.
    expect(git(dir, ['diff', '--name-only', '-M', base, 'HEAD'])).not.toContain(
      'projects/lib/src/moved.js',
    );

    const repo: RushRepo = {
      rushJsonFolder: dir,
      projects: [
        { packageName: 'app', projectFolder: 'projects/app' },
        { packageName: 'lib', projectFolder: 'projects/lib' },
      ],
    };
    expect(baseScope(repo, repo.projects, changedFiles(run, dir, base))).toEqual({
      changedFiles: 7,
      projectPasses: ['app', 'lib'],
      unclaimedFiles: ['tools/untracked.js'],
    });
  });

  it('a file reverted in the working tree still counts: the commit changed it', () => {
    const { dir, base } = repoWith({ 'projects/app/src/a.js': 'a\n' });
    write(dir, { 'projects/app/src/a.js': 'a2\n' });
    git(dir, ['commit', '-qam', 'change']);
    write(dir, { 'projects/app/src/a.js': 'a\n' });
    expect(changedFiles(run, dir, base)).toEqual(['projects/app/src/a.js']);
  });

  it('with the Rush root below the git root, paths are Rush-root-relative and files outside it are left out', () => {
    const { dir, base } = repoWith({
      'monorepo/projects/app/src/a.js': 'a\n',
      'elsewhere/b.js': 'b\n',
    });
    write(dir, {
      'monorepo/projects/app/src/a.js': 'a2\n',
      'elsewhere/b.js': 'b2\n',
      'monorepo/tools/new.js': 'n\n',
      'elsewhere/new.js': 'n\n',
    });
    expect(changedFiles(run, path.join(dir, 'monorepo'), base)).toEqual([
      'projects/app/src/a.js',
      'tools/new.js',
    ]);
  });

  it('a name git would quote is read as written', () => {
    const { dir, base } = repoWith({ 'projects/app/src/a.js': 'a\n' });
    write(dir, { 'projects/app/src/with space\tand "quote" ü.js': 'x\n' });
    expect(changedFiles(run, dir, base)).toEqual(['projects/app/src/with space\tand "quote" ü.js']);
  });

  it('a merge base git does not have fails the run, naming git', () => {
    const { dir } = repoWith({ 'a.js': 'a\n' });
    expect(() => changedFiles(run, dir, 'f'.repeat(40))).toThrow(
      /no project pass could be chosen\. No report was written\. git: fatal/,
    );
  });
});
