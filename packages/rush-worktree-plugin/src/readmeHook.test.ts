import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realTmpDir } from './testing/realTmpDir.js';

/**
 * The SessionStart command documented in the README, run as written: it may
 * start `hook.mjs` from the session's own folder or from the source checkout
 * git reports, and from no other folder.
 */

const HOOK =
  'common/autoinstallers/rush-plugins/node_modules/@butshouldwe/rush-worktree-plugin/dist/hook.mjs';

function documentedCommand(): string {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const block = /```jsonc\n\/\/ \.claude\/settings\.json\n([\s\S]*?)\n```/.exec(readme)?.[1];
  if (block === undefined) throw new Error('README has no .claude/settings.json hook snippet');
  const settings = JSON.parse(block.replace(/^\s*\/\/.*$/gm, '')) as {
    hooks: { SessionStart: { hooks: { command: string }[] }[] };
  };
  return settings.hooks.SessionStart[0]!.hooks[0]!.command;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function plantHook(folder: string, label: string): void {
  const file = path.join(folder, HOOK);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `console.log(${JSON.stringify(label)});\n`);
}

function runCommand(projectDir: string): string {
  const result = spawnSync('sh', ['-c', documentedCommand()], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: projectDir,
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
    },
  });
  return result.stdout.trim();
}

let tmp: string;
let source: string;
beforeEach(() => {
  tmp = realTmpDir('worktree-readme-hook-');
  source = path.join(tmp, 'myrepo');
  fs.mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  git(
    source,
    '-c',
    'user.email=t@t',
    '-c',
    'user.name=t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  );
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe.skipIf(process.platform === 'win32')('README SessionStart command', () => {
  it('runs the source checkout hook for a sibling-layout worktree, never the parent directory', () => {
    plantHook(tmp, 'parent-directory');
    plantHook(source, 'source-checkout');
    const worktree = path.join(tmp, '.worktrees', 'myrepo', 'feature');
    git(source, 'worktree', 'add', '-q', '-b', 'feature', worktree);
    expect(runCommand(worktree)).toBe('source-checkout');
  });

  it('runs nothing when only the parent directory holds a hook', () => {
    plantHook(tmp, 'parent-directory');
    const worktree = path.join(tmp, '.worktrees', 'myrepo', 'feature');
    git(source, 'worktree', 'add', '-q', '-b', 'feature', worktree);
    expect(runCommand(worktree)).toBe('');
  });

  it('runs the source checkout hook for an in-repo worktree', () => {
    plantHook(source, 'source-checkout');
    const worktree = path.join(source, '.worktrees', 'feature');
    git(source, 'worktree', 'add', '-q', '-b', 'feature', worktree);
    expect(runCommand(worktree)).toBe('source-checkout');
  });

  it("prefers the session folder's own copy", () => {
    plantHook(source, 'source-checkout');
    const worktree = path.join(tmp, '.worktrees', 'myrepo', 'feature');
    git(source, 'worktree', 'add', '-q', '-b', 'feature', worktree);
    plantHook(worktree, 'own-copy');
    expect(runCommand(worktree)).toBe('own-copy');
  });

  it('runs nothing outside a git checkout, whatever sits in the parent directory', () => {
    plantHook(tmp, 'parent-directory');
    const lone = path.join(tmp, '.worktrees', 'myrepo', 'feature');
    fs.mkdirSync(lone, { recursive: true });
    expect(runCommand(lone)).toBe('');
  });
});
