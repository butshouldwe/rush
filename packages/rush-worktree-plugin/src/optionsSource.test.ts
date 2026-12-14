import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cliMain } from './cliMain.js';
import { formatListReport, listWorktrees } from './list.js';
import { describeOptionsSource, optionsSourceLines } from './optionsSource.js';
import { PLUGIN_OPTIONS_FILE } from './pluginOptions.js';
import { removeWorktree, formatRemoveReport } from './remove.js';
import { realTmpDir } from './testing/realTmpDir.js';
import { createWorktree, formatReport } from './worktree.js';

let tmp: string;
beforeEach(() => {
  tmp = realTmpDir('options-source-');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeOptions(root: string, text: string): string {
  const file = path.join(root, PLUGIN_OPTIONS_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function checkouts(): { main: string; linked: string } {
  const main = path.join(tmp, 'main');
  const linked = path.join(tmp, 'linked');
  fs.mkdirSync(main);
  fs.mkdirSync(linked);
  return { main, linked };
}

describe('describeOptionsSource', () => {
  it('names the main checkout file, and says when it is missing', () => {
    const { main } = checkouts();
    const file = path.join(main, PLUGIN_OPTIONS_FILE);
    expect(describeOptionsSource(main, main)).toEqual({ file, exists: false });
    expect(optionsSourceLines(describeOptionsSource(main, main))).toEqual([
      `options: defaults (no ${file})`,
    ]);
    writeOptions(main, '{"layout":"in-repo"}');
    expect(describeOptionsSource(main, main)).toEqual({ file, exists: true });
    expect(optionsSourceLines(describeOptionsSource(main, main))).toEqual([`options: ${file}`]);
  });

  it('warns, naming both files, when a linked worktree has a file the main checkout lacks', () => {
    const { main, linked } = checkouts();
    const own = writeOptions(linked, '{"layout":"in-repo"}');
    const file = path.join(main, PLUGIN_OPTIONS_FILE);
    const source = describeOptionsSource(linked, main);
    expect(source.exists).toBe(false);
    expect(source.warning).toBe(
      `${own} is not applied: options are read from the main checkout, which has no ${file}, so the defaults apply; for this run, pass the setting as a flag (such as --layout); to change it for every worktree, update the main checkout`,
    );
    expect(optionsSourceLines(source)).toEqual([
      `options: defaults (no ${file})`,
      `warning: ${source.warning}`,
    ]);
  });

  it('warns when the two files differ', () => {
    const { main, linked } = checkouts();
    const file = writeOptions(main, '{"layout":"sibling"}');
    const own = writeOptions(linked, '{"layout":"in-repo"}');
    expect(describeOptionsSource(linked, main).warning).toBe(
      `${own} is not applied: options are read from the main checkout, and ${file} differs from it; for this run, pass the setting as a flag (such as --layout); to change it for every worktree, update the main checkout`,
    );
  });

  it('is silent when the files match, or when the worktree has none (control)', () => {
    const { main, linked } = checkouts();
    writeOptions(main, '{"layout":"in-repo"}\n');
    expect(describeOptionsSource(linked, main).warning).toBeUndefined();
    writeOptions(linked, '{"layout":"in-repo"}\n');
    expect(describeOptionsSource(linked, main).warning).toBeUndefined();
  });

  it("warns when the worktree's file cannot be read", () => {
    const { main, linked } = checkouts();
    const own = path.join(linked, PLUGIN_OPTIONS_FILE);
    fs.mkdirSync(own, { recursive: true });
    expect(describeOptionsSource(linked, main).warning).toMatch(
      new RegExp(
        `^${escape(own)} cannot be read \\(.+\\); options are read from the main checkout`,
      ),
    );
  });
});

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

/** A main checkout on main, and a linked worktree of it on feat/adopt. */
function repoWithLinkedWorktree(): { main: string; linked: string } {
  const main = path.join(tmp, 'repo');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(main, 'rush.json'), '{"projects": []}');
  fs.writeFileSync(path.join(main, '.gitignore'), '.worktrees/\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-qm', 'init');
  const linked = path.join(tmp, 'adopt');
  git(main, 'worktree', 'add', '-q', linked, '-b', 'feat/adopt');
  return { main, linked };
}

describe('create, remove and list from a linked worktree', () => {
  it('report the main checkout as the options source and warn about the ignored file', () => {
    // A branch that adopts the plugin adds the options file; the main
    // checkout is still on a commit without it.
    const { main, linked } = repoWithLinkedWorktree();
    const own = writeOptions(linked, '{"layout":"in-repo"}\n');
    const file = path.join(main, PLUGIN_OPTIONS_FILE);

    const created = createWorktree(linked, { branch: 'feat/x', install: false });
    expect(created.ok).toBe(true);
    // The main checkout's (absent) file applied: the default sibling layout.
    expect(created.worktreePath).toBe(path.join(tmp, '.worktrees', 'repo', 'feat/x'));
    expect(created.options.exists).toBe(false);
    expect(created.options.warning).toContain(own);
    expect(created.options.warning).toContain(file);
    const report = formatReport(created).split('\n');
    expect(report[1]).toBe(`  options: defaults (no ${file})`);
    expect(report[2]).toBe(`  warning: ${created.options.warning}`);

    const removed = removeWorktree(linked, { branch: 'feat/x', force: true });
    expect(removed.ok).toBe(true);
    expect(removed.options).toEqual(created.options);
    expect(formatRemoveReport(removed).split('\n').slice(1, 3)).toEqual(report.slice(1, 3));
  });

  it('warn through the command line too, typed inside the linked worktree', () => {
    // The command line finds the repository from the folder it was typed
    // in, which here is a subfolder of the linked worktree.
    const { main, linked } = repoWithLinkedWorktree();
    const own = writeOptions(linked, '{"layout":"in-repo"}\n');
    const typedIn = path.join(linked, 'common');
    let stdout = '';
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        stdout += String(chunk);
        callback();
      },
    });
    const status = cliMain(['create', 'feat/cli', '--no-install'], {
      invokedFolder: typedIn,
      cwd: typedIn,
      stdout: stream,
      stderr: stream,
    });
    expect(status).toBe(0);
    const file = path.join(main, PLUGIN_OPTIONS_FILE);
    const lines = stdout.split('\n');
    expect(lines[1]).toBe(`  options: defaults (no ${file})`);
    expect(lines[2]).toMatch(new RegExp(`^  warning: ${escape(own)} is not applied`));
  });

  // F-12: list read the main checkout's options too, but said nothing when
  // the linked worktree's own file differed, so a list typed there showed a
  // layout root the user did not expect, with no reason given.
  it('list warns the same way, from the API and from the command line', () => {
    const { main, linked } = repoWithLinkedWorktree();
    const own = writeOptions(linked, '{"layout":"in-repo"}\n');
    const file = path.join(main, PLUGIN_OPTIONS_FILE);

    const listed = listWorktrees(linked);
    expect(listed.ok).toBe(true);
    expect(listed.root).toBe(path.join(tmp, '.worktrees', 'repo'));
    expect(listed.options).toEqual(describeOptionsSource(linked, main));
    expect(listed.options.warning).toContain(own);
    const report = formatListReport(listed).split('\n');
    expect(report[1]).toBe(`  options: defaults (no ${file})`);
    expect(report[2]).toBe(`  warning: ${listed.options.warning}`);

    let stdout = '';
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        stdout += String(chunk);
        callback();
      },
    });
    const typedIn = path.join(linked, 'common');
    const status = cliMain(['list'], {
      invokedFolder: typedIn,
      cwd: typedIn,
      stdout: stream,
      stderr: stream,
    });
    expect(status).toBe(0);
    expect(stdout.split('\n').slice(1, 3)).toEqual(report.slice(1, 3));
  });

  it('print the options file and no warning when both checkouts hold the same file (control)', () => {
    const { main, linked } = repoWithLinkedWorktree();
    const file = writeOptions(main, '{"layout":"in-repo"}\n');
    writeOptions(linked, '{"layout":"in-repo"}\n');

    const created = createWorktree(linked, { branch: 'feat/y', install: false });
    expect(created.ok).toBe(true);
    expect(created.worktreePath).toBe(path.join(main, '.worktrees', 'feat', 'y'));
    expect(created.options).toEqual({ file, exists: true });
    const report = formatReport(created).split('\n');
    expect(report[1]).toBe(`  options: ${file}`);
    expect(report.some((line) => line.includes('warning:'))).toBe(false);

    const listed = listWorktrees(linked);
    expect(listed.options).toEqual({ file, exists: true });
    const listReport = formatListReport(listed).split('\n');
    expect(listReport[1]).toBe(`  options: ${file}`);
    expect(listReport.some((line) => line.includes('warning:'))).toBe(false);
  });
});
