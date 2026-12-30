import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cliMain, run } from './cliMain.js';
import { realTmpDir } from './testing/realTmpDir.js';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(pkgDir, 'dist', 'cli.mjs');

/** Captures writes into a string instead of a real stream — lets tests drive
 * `cliMain` in-process, no dist build and no child process required. */
function captureWriter(): { stream: Writable; text: () => string } {
  let text = '';
  const stream = new Writable({
    write(chunk, _enc, callback) {
      text += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => text };
}

function runCliInProcess(
  args: string[],
  cwd?: string,
): { status: number; stdout: string; stderr: string } {
  const stdout = captureWriter();
  const stderr = captureWriter();
  const folder = cwd ?? process.cwd();
  const status = cliMain(args, {
    invokedFolder: folder,
    cwd: folder,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  return { status, stdout: stdout.text(), stderr: stderr.text() };
}

function initRepo(repo: string): void {
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'rush.json'), '{}');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
    cwd: repo,
  });
}

describe('cli contract (in-process, no build required)', () => {
  it.each([false, true])('prints a thrown error with --json (file: %s)', (withFile) => {
    const tmp = realTmpDir('cli-json-');
    try {
      const file = path.join(tmp, 'result.json');
      const result = runCliInProcess(
        ['list', '--json', '--from', 'missing', ...(withFile ? ['--json-file', file] : [])],
        tmp,
      );
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('is not inside a git repository');
      const data = JSON.parse(result.stdout);
      expect(data).toEqual({ error: expect.stringContaining('is not inside a git repository') });
      expect(result.stderr).toBe(`worktree-rush: ${data.error}\n`);
      if (withFile) expect(JSON.parse(fs.readFileSync(file, 'utf8')).data).toEqual(data);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each([['--unknown'], ['--base', 'main', '--base', 'other'], ['--layout', 'nested'], []])(
    'prints a usage error with --json: %j',
    (...args) => {
      const result = runCliInProcess(['create', ...args, '--json']);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('Usage');
      expect(JSON.parse(result.stdout)).toEqual({ error: result.stderr.split('\n\n')[0] });
    },
  );

  it('--help exits 0 and documents every flag', () => {
    const { status, stdout } = runCliInProcess(['--help']);
    expect(status).toBe(0);
    for (const flag of [
      '--branch',
      '--from',
      '--start-point',
      '--base',
      '--detach',
      '--name',
      '--offline',
      '--merged-into',
      '--no-install',
      '--no-share-store',
      '--no-warm-claude',
      '--json',
    ]) {
      expect(stdout).toContain(flag);
    }
  });

  it('missing branch exits 2 with usage', () => {
    const { status, stderr } = runCliInProcess(['create']);
    expect(status).toBe(2);
    expect(stderr).toContain('branch name is required');
  });

  it('an unknown --layout exits 2 and names the choices', () => {
    const { status, stderr } = runCliInProcess(['create', 'x', '--layout', 'nested']);
    expect(status).toBe(2);
    expect(stderr).toContain('layout must be one of sibling, in-repo');
  });

  it('unknown flags exit 2', () => {
    expect(runCliInProcess(['create', 'x', '--nope']).status).toBe(2);
  });

  it('--start-point takes exactly one non-empty value', () => {
    const missing = runCliInProcess(['create', 'x', '--start-point']);
    expect(missing.status).toBe(2);

    const empty = runCliInProcess(['create', 'x', '--start-point=']);
    expect(empty.status).toBe(2);

    const duplicate = runCliInProcess([
      'create',
      'x',
      '--start-point',
      'HEAD',
      '--start-point',
      'main',
    ]);
    expect(duplicate.status).toBe(2);
    expect(duplicate.stderr).toContain('only once');
  });

  it('--merged-into takes one non-empty value and is remove-only', () => {
    expect(runCliInProcess(['remove', 'x', '--merged-into']).status).toBe(2);
    expect(runCliInProcess(['remove', 'x', '--merged-into=']).status).toBe(2);
    const duplicate = runCliInProcess([
      'remove',
      'x',
      '--merged-into',
      'HEAD',
      '--merged-into',
      'main',
    ]);
    expect(duplicate.status).toBe(2);
    expect(duplicate.stderr).toContain('only once');
    const createOnly = runCliInProcess(['create', 'x', '--merged-into', 'HEAD']);
    expect(createOnly.status).toBe(2);
    expect(createOnly.stderr).toContain('valid only for remove');
  });

  it('--merged-into and --force are mutually exclusive', () => {
    const result = runCliInProcess(['remove', 'x', '--merged-into', 'HEAD', '--force']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('mutually exclusive');
  });

  it('standalone and Rush help describe the same proof-bearing removal contract', () => {
    const { stdout } = runCliInProcess(['--help']);
    const commandLine = JSON.parse(
      fs.readFileSync(path.join(pkgDir, 'command-line.json'), 'utf8'),
    ) as {
      parameters: Array<{ longName: string; description: string }>;
    };
    const rushDescription = commandLine.parameters.find(
      (parameter) => parameter.longName === '--merged-into',
    )?.description;

    const contract = 'ancestry, tree equality, or a no-op merge';
    expect(stdout).toContain(contract);
    expect(rushDescription).toContain(contract);
  });

  it('--base takes one non-empty value, is create-only, and excludes --start-point', () => {
    expect(runCliInProcess(['create', 'x', '--base']).status).toBe(2);
    expect(runCliInProcess(['create', 'x', '--base=']).status).toBe(2);
    const duplicate = runCliInProcess(['create', 'x', '--base', 'HEAD', '--base', 'main']);
    expect(duplicate.status).toBe(2);
    expect(duplicate.stderr).toContain('only once');
    const removeOnly = runCliInProcess(['remove', 'x', '--base', 'HEAD']);
    expect(removeOnly.status).toBe(2);
    expect(removeOnly.stderr).toContain('valid only for create');
    const both = runCliInProcess(['create', 'x', '--base', 'HEAD', '--start-point', 'HEAD']);
    expect(both.status).toBe(2);
    expect(both.stderr).toContain('mutually exclusive');
  });

  it('standalone and Rush help describe the same base and offline contract', () => {
    const { stdout } = runCliInProcess(['--help']);
    const commandLine = JSON.parse(
      fs.readFileSync(path.join(pkgDir, 'command-line.json'), 'utf8'),
    ) as {
      parameters: Array<{ longName: string; description: string; associatedCommands: string[] }>;
    };
    const base = commandLine.parameters.find((p) => p.longName === '--base');
    const offline = commandLine.parameters.find((p) => p.longName === '--offline');

    expect(stdout).toContain("the upstream remote's default branch, fetched first");
    expect(base?.description).toContain("the upstream remote's default branch, fetched first");
    expect(base?.associatedCommands).toEqual(['worktree-create']);
    expect(offline?.associatedCommands).toEqual([
      'worktree-create',
      'worktree-remove',
      'worktree-template',
      'worktree-list',
    ]);
  });

  it('documents the template verb and the hydrate flags in both helps', () => {
    const { stdout } = runCliInProcess(['--help']);
    const commandLine = JSON.parse(
      fs.readFileSync(path.join(pkgDir, 'command-line.json'), 'utf8'),
    ) as { parameters: Array<{ longName: string; associatedCommands: string[] }> };
    for (const flag of [
      '--hydrate',
      '--no-hydrate',
      '--no-pre-create',
      '--no-post-create',
      '--refresh',
      '--remove',
    ]) {
      expect(stdout, flag).toContain(`  ${flag} `);
      expect(
        commandLine.parameters.some((p) => p.longName === flag),
        flag,
      ).toBe(true);
    }
    expect(stdout).toContain('worktree-rush template [--refresh | --remove]');
  });

  it.each([
    [['template', '--branch', 'x'], '--branch is valid only for create and remove'],
    [['template', '--to', '@a/b'], '--to is valid only for create and remove'],
    [['create', 'x', '--refresh'], '--refresh is valid only for template'],
    [['remove', 'x', '--hydrate'], '--hydrate is valid only for create'],
    [['remove', 'x', '--no-post-create'], '--no-post-create is valid only for create'],
    [['list', '--no-post-create'], '--no-post-create is not valid for list'],
    [['remove', 'x', '--no-pre-create'], '--no-pre-create is valid only for create'],
    [['list', '--no-pre-create'], '--no-pre-create is not valid for list'],
    [
      ['create', 'x', '--hydrate', '--no-hydrate'],
      '--hydrate and --no-hydrate are mutually exclusive',
    ],
    [['template', '--refresh', '--remove'], '--refresh and --remove are mutually exclusive'],
    [['template', '--layout', 'in-repo'], '--layout is valid only for create, remove and list'],
    [['list', '--branch', 'x'], '--branch is not valid for list'],
    [['list', '--force'], '--force is not valid for list'],
    [['list', '--refresh'], '--refresh is not valid for list'],
    [['list', 'feat/x'], "Unexpected argument 'feat/x'"],
    [['create', '--detach', 'HEAD'], '--detach needs --name <name> for the worktree directory'],
    [['create', '--name', 'r/x'], '--name is valid only with --detach'],
    [
      ['create', 'x', '--detach', 'HEAD', '--name', 'r/x'],
      '--detach and --branch are mutually exclusive',
    ],
    [
      ['create', '--detach', 'HEAD', '--name', 'r/x', '--base', 'main'],
      '--detach and --base are mutually exclusive',
    ],
    [
      ['create', '--detach', 'HEAD', '--name', 'r/x', '--start-point', 'HEAD'],
      '--detach and --start-point are mutually exclusive',
    ],
    [['create', '--detach=', '--name', 'r/x'], '--detach requires one non-empty value'],
    [['create', '--name', 'a', '--name', 'b'], '--name may be specified only once'],
    [['remove', '--detach', 'HEAD'], '--detach is valid only for create'],
    [['remove', 'x', '--name', 'r/x'], '--name and --branch are mutually exclusive'],
    [
      ['remove', '--name', 'r/x', '--merged-into', 'main'],
      '--name and --merged-into are mutually exclusive',
    ],
    [['list', '--name', 'r/x'], '--name is not valid for list'],
  ])('rejects %j with exit 2', (args, message) => {
    const { status, stderr } = runCliInProcess(args);
    expect(status).toBe(2);
    expect(stderr).toContain(message);
  });

  it('documents the list verb in both helps, with the flags it takes', () => {
    const { stdout } = runCliInProcess(['--help']);
    expect(stdout).toContain('rush worktree-list [options]');
    expect(stdout).toContain('worktree-rush list [options]');
    const commandLine = JSON.parse(
      fs.readFileSync(path.join(pkgDir, 'command-line.json'), 'utf8'),
    ) as { parameters: Array<{ longName: string; associatedCommands: string[] }> };
    expect(
      commandLine.parameters
        .filter((p) => p.associatedCommands.includes('worktree-list'))
        .map((p) => p.longName),
    ).toEqual(['--from', '--offline', '--layout', '--json', '--json-file']);
  });

  it('list prints the worktrees of a repo, as text and as JSON, and exits 0', () => {
    const tmp = realTmpDir('cli-list-');
    const repo = path.join(tmp, 'repo');
    try {
      initRepo(repo);
      expect(runCliInProcess(['create', 'feat/listed', '--no-install'], repo).status).toBe(0);
      const json = runCliInProcess(['list', '--json'], repo);
      expect(json.status).toBe(0);
      const listed = JSON.parse(json.stdout) as {
        ok: boolean;
        worktrees: Array<{ branch: string; removal: { removable: boolean; proof: string } }>;
      };
      expect(listed.ok).toBe(true);
      expect(listed.worktrees).toMatchObject([
        { branch: 'feat/listed', removal: { removable: true, proof: 'ancestry' } },
      ]);
      const text = runCliInProcess(['list'], repo);
      expect(text.status).toBe(0);
      expect(text.stdout).toMatch(
        /^1 worktree under .*\(layout sibling\)\n {2}options: defaults \(no .*\)\n✓ feat\/listed {2}/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('list --json-file writes the list as { status, exitCode, data } and prints its path', () => {
    const tmp = realTmpDir('cli-list-');
    const repo = path.join(tmp, 'repo');
    try {
      initRepo(repo);
      expect(runCliInProcess(['create', 'feat/listed', '--no-install'], repo).status).toBe(0);
      const file = path.join(tmp, 'list.json');
      const { status, stdout } = runCliInProcess(['list', '--json-file', file], repo);
      expect(status).toBe(0);
      expect(stdout).toMatch(/^1 worktree under /);
      expect(stdout.endsWith(`Result: ${file}\n`)).toBe(true);
      const envelope = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        status: string;
        exitCode: number;
        data: { ok: boolean; worktrees: Array<{ branch: string }> };
      };
      expect(envelope).toMatchObject({ status: 'success', exitCode: 0, data: { ok: true } });
      expect(envelope.data.worktrees.map((w) => w.branch)).toEqual(['feat/listed']);
      expect(runCliInProcess(['list', '--json-file', file], repo).status).toBe(2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('template with no flag prints the status of a repo without one', () => {
    const repo = realTmpDir('cli-template-');
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
      const { status, stdout } = runCliInProcess(['template', '--json'], repo);
      expect(status).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({
        templatePath: path.join(repo, '.git', 'rush-worktree-template', 'template'),
        exists: false,
        lock: { held: false },
      });
      expect(runCliInProcess(['template'], repo).stdout).toContain(
        'none yet: `rush worktree-template --refresh` builds it',
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('standalone and Rush help describe the same creation-only start-point contract', () => {
    const { stdout } = runCliInProcess(['--help']);
    const commandLine = JSON.parse(
      fs.readFileSync(path.join(pkgDir, 'command-line.json'), 'utf8'),
    ) as {
      parameters: Array<{ longName: string; description: string }>;
    };
    const rushDescription = commandLine.parameters.find(
      (parameter) => parameter.longName === '--start-point',
    )?.description;

    expect(stdout).toContain('only when creating a new local branch');
    expect(rushDescription).toContain('only when creating a new local branch');
  });

  it('an invalid start point exits 2 without creating a branch or directory', () => {
    const tmp = realTmpDir('worktree-cli-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);

      const result = runCliInProcess(
        [
          'create',
          'feat/invalid-start',
          '--start-point',
          'missing-ref',
          '--no-install',
          '--no-warm-claude',
        ],
        repo,
      );

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('does not resolve to one unambiguous commit');
      expect(fs.existsSync(path.join(tmp, '.worktrees', 'demo', 'feat/invalid-start'))).toBe(false);
      expect(
        execFileSync('git', ['branch', '--list', 'feat/invalid-start'], {
          cwd: repo,
          encoding: 'utf8',
        }).trim(),
      ).toBe('');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('creates a worktree end-to-end (positional form, no install, json report)', () => {
    const tmp = realTmpDir('worktree-cli-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);

      const { status, stdout } = runCliInProcess(
        ['create', 'feat/cli', '--no-install', '--no-warm-claude', '--json'],
        repo,
      );
      expect(status).toBe(0);
      const report = JSON.parse(stdout) as {
        ok: boolean;
        worktreePath: string;
        stages: Array<{ name: string }>;
      };
      expect(report.ok).toBe(true);
      expect(report.worktreePath).toBe(path.join(tmp, '.worktrees', 'demo', 'feat/cli'));
      expect(fs.existsSync(path.join(report.worktreePath, 'rush.json'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // Finding #12: exit code 1 (a stage failed) was never asserted anywhere in
  // this package's tests. Converge-by-default means a duplicate create is
  // exit 0 now, so the stage-failure scenario is a path that exists but is
  // NOT a worktree — which must map to exit 1 (a stage failure), not exit 2
  // (usage).
  it('a stage failure exits 1, not 2', () => {
    const tmp = realTmpDir('worktree-cli-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);

      const junk = path.join(tmp, '.worktrees', 'demo', 'feat/dup');
      fs.mkdirSync(junk, { recursive: true });
      fs.writeFileSync(path.join(junk, 'stray.txt'), 'not a worktree');

      const result = runCliInProcess(
        ['create', 'feat/dup', '--no-install', '--no-warm-claude'],
        repo,
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('not a git worktree');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a failing pre-create check exits 1 with nothing created; --no-pre-create skips it', () => {
    const tmp = realTmpDir('worktree-cli-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);
      const options = path.join(repo, 'common', 'config', 'rush-plugins');
      fs.mkdirSync(options, { recursive: true });
      fs.writeFileSync(
        path.join(options, 'rush-worktree-plugin.json'),
        JSON.stringify({
          preCreate: {
            command: [process.execPath, '-e', "console.error('token rejected'); process.exit(4)"],
          },
        }),
      );
      const worktreePath = path.join(tmp, '.worktrees', 'demo', 'feat/checked');

      const failed = runCliInProcess(
        ['create', 'feat/checked', '--no-install', '--no-warm-claude', '--json'],
        repo,
      );
      expect(failed.status).toBe(1);
      const report = JSON.parse(failed.stdout) as {
        ok: boolean;
        stages: Array<{ name: string; ok: boolean; detail: string }>;
        preCreate: { command: string[]; log: string; status: number };
      };
      expect(report.ok).toBe(false);
      expect(report.stages.map((s) => s.name)).toEqual(['pre-create']);
      expect(report.stages[0]!.detail).toContain('token rejected');
      expect(report.preCreate.status).toBe(4);
      expect(report.preCreate.log).toBe(
        path.join(repo, 'common', 'temp', 'rush-worktree-plugin', 'pre-create', 'feat~checked.log'),
      );
      expect(fs.existsSync(worktreePath)).toBe(false);

      const skipped = runCliInProcess(
        ['create', 'feat/checked', '--no-install', '--no-warm-claude', '--no-pre-create'],
        repo,
      );
      expect(skipped.status).toBe(0);
      expect(skipped.stdout).not.toContain('pre-create');
      expect(fs.existsSync(path.join(worktreePath, 'rush.json'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a duplicate create converges and exits 0', () => {
    const tmp = realTmpDir('worktree-cli-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);
      const first = runCliInProcess(
        ['create', 'feat/again', '--no-install', '--no-warm-claude'],
        repo,
      );
      expect(first.status).toBe(0);
      const second = runCliInProcess(
        ['create', 'feat/again', '--no-install', '--no-warm-claude'],
        repo,
      );
      expect(second.status).toBe(0);
      expect(second.stdout).toContain('converged');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('remove is the symmetric inverse (worktree gone, branch gone, exit 0; re-run still 0)', () => {
    const tmp = realTmpDir('worktree-cli-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);
      const created = runCliInProcess(
        ['create', 'feat/gone', '--no-install', '--no-warm-claude'],
        repo,
      );
      expect(created.status).toBe(0);
      const wt = path.join(tmp, '.worktrees', 'demo', 'feat/gone');
      expect(fs.existsSync(wt)).toBe(true);

      const removed = runCliInProcess(['remove', 'feat/gone'], repo);
      expect(removed.status).toBe(0);
      expect(fs.existsSync(wt)).toBe(false);
      const branches = execFileSync('git', ['branch', '--list', 'feat/gone'], {
        cwd: repo,
        encoding: 'utf8',
      });
      expect(branches.trim()).toBe('');

      // converge-flavored: removing what's already gone is success
      const again = runCliInProcess(['remove', 'feat/gone'], repo);
      expect(again.status).toBe(0);
      expect(again.stdout).toContain('already absent');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a detached worktree round-trips: made at a commit with no branch, removed by name', () => {
    const tmp = realTmpDir('worktree-cli-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);
      const head = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repo,
        encoding: 'utf8',
      }).trim();

      const created = runCliInProcess(
        ['create', '--detach', head, '--name', 'review/head', '--no-install', '--json'],
        repo,
      );
      expect(created.status).toBe(0);
      const result = JSON.parse(created.stdout) as {
        worktreePath: string;
        branch?: string;
        detached?: unknown;
      };
      expect(result.worktreePath).toBe(path.join(tmp, '.worktrees', 'demo', 'review/head'));
      expect(result.branch).toBeUndefined();
      expect(result.detached).toEqual({
        name: 'review/head',
        commit: head,
        oid: head,
        baseRecorded: false,
      });
      const ref = spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: result.worktreePath });
      expect(ref.status).toBe(1);
      const branches = execFileSync('git', ['for-each-ref', '--format=%(refname)'], {
        cwd: repo,
        encoding: 'utf8',
      });
      expect(branches.trim()).toBe('refs/heads/main');

      const removed = runCliInProcess(['remove', '--name', 'review/head', '--json'], repo);
      expect(removed.status).toBe(0);
      expect(JSON.parse(removed.stdout)).toMatchObject({
        name: 'review/head',
        removalProof: 'reachable',
        ok: true,
      });
      expect(fs.existsSync(result.worktreePath)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('invalid removal targets exit 2 without mutating worktree or branch', () => {
    const tmp = realTmpDir('worktree-cli-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);
      expect(
        runCliInProcess(['create', 'feat/keep', '--no-install', '--no-warm-claude'], repo).status,
      ).toBe(0);
      const worktreePath = path.join(tmp, '.worktrees', 'demo', 'feat/keep');

      const result = runCliInProcess(
        ['remove', 'feat/keep', '--merged-into', 'missing-target'],
        repo,
      );

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('merge target');
      expect(fs.existsSync(worktreePath)).toBe(true);
      expect(
        execFileSync('git', ['branch', '--list', 'feat/keep'], {
          cwd: repo,
          encoding: 'utf8',
        }).trim(),
      ).not.toBe('');

      execFileSync('git', ['branch', 'collision'], { cwd: repo });
      execFileSync('git', ['tag', 'collision'], { cwd: repo });
      const ambiguous = runCliInProcess(
        ['remove', 'feat/keep', '--merged-into', 'collision'],
        repo,
      );
      expect(ambiguous.status).toBe(2);

      const blobOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
        cwd: repo,
        encoding: 'utf8',
        input: 'not a commit',
      }).trim();
      const nonCommit = runCliInProcess(['remove', 'feat/keep', '--merged-into', blobOid], repo);
      expect(nonCommit.status).toBe(2);

      const forceAndTarget = runCliInProcess(
        ['remove', 'feat/keep', '--merged-into', 'HEAD', '--force'],
        repo,
      );
      expect(forceAndTarget.status).toBe(2);
      expect(forceAndTarget.stderr).toContain('mutually exclusive');
      expect(fs.existsSync(worktreePath)).toBe(true);
      expect(
        execFileSync('git', ['branch', '--list', 'feat/keep'], {
          cwd: repo,
          encoding: 'utf8',
        }).trim(),
      ).not.toBe('');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('JSON removal reports the proof and resolved target OID', () => {
    const tmp = realTmpDir('worktree-cli-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);
      expect(
        runCliInProcess(['create', 'feat/proof', '--no-install', '--no-warm-claude'], repo).status,
      ).toBe(0);
      const targetOid = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repo,
        encoding: 'utf8',
      }).trim();

      const result = runCliInProcess(
        ['remove', 'feat/proof', '--merged-into', 'HEAD', '--json'],
        repo,
      );
      const report = JSON.parse(result.stdout) as {
        ok: boolean;
        removalProof: string;
        resolvedTargetOid: string;
      };

      expect(result.status).toBe(0);
      expect(report.ok).toBe(true);
      expect(report.removalProof).toBe('ancestry');
      expect(report.resolvedTargetOid).toBe(targetOid);
      expect(result.stdout).not.toContain('README.md');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('help documents the remove verb, --to, and --force', () => {
    const { status, stdout } = runCliInProcess(['--help']);
    expect(status).toBe(0);
    expect(stdout).toContain('worktree-rush remove');
    expect(stdout).toContain('--to');
    expect(stdout).toContain('--force');
  });

  describe('run takes its folders from the context', () => {
    async function createJson(
      args: string[],
      context: { invokedFolder: string; cwd: string; repoRoot?: string },
    ): Promise<{ status: number; report: { worktreePath: string } }> {
      const stdout = captureWriter();
      const stderr = captureWriter();
      const status = await run(
        ['create', 'feat/ctx', '--no-install', '--no-warm-claude', '--json', ...args],
        { ...context, stdout: stdout.stream, stderr: stderr.stream },
      );
      if (status !== 0) throw new Error(`exit ${status}: ${stderr.text()}`);
      return { status, report: JSON.parse(stdout.text()) as { worktreePath: string } };
    }

    it('discovers the repo around invokedFolder, from a subfolder as from the root', async () => {
      const tmp = realTmpDir('worktree-cli-');
      try {
        const repo = path.join(tmp, 'demo');
        initRepo(repo);
        const sub = path.join(repo, 'projects', 'app');
        fs.mkdirSync(sub, { recursive: true });
        const expected = path.join(tmp, '.worktrees', 'demo', 'feat/ctx');

        const fromRoot = await createJson([], { invokedFolder: repo, cwd: tmp });
        expect(fromRoot.report.worktreePath).toBe(expected);
        const fromSub = await createJson([], { invokedFolder: sub, cwd: tmp });
        expect(fromSub.report.worktreePath).toBe(expected);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('resolves a relative --from against repoRoot when given, else against cwd', async () => {
      const tmp = realTmpDir('worktree-cli-');
      try {
        const repo = path.join(tmp, 'demo');
        initRepo(repo);
        const sub = path.join(repo, 'projects', 'app');
        fs.mkdirSync(sub, { recursive: true });
        const expected = path.join(tmp, '.worktrees', 'demo', 'feat/ctx');

        // Under Rush: relative to the repo root wherever the command was typed.
        const underRush = await createJson(['--from', '.'], {
          repoRoot: repo,
          invokedFolder: sub,
          cwd: sub,
        });
        expect(underRush.report.worktreePath).toBe(expected);
        // Standalone: relative to the working directory, not the invoked folder.
        const standalone = await createJson(['--from', 'demo'], {
          invokedFolder: sub,
          cwd: tmp,
        });
        expect(standalone.report.worktreePath).toBe(expected);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  // One dist smoke per plugin, proving the built bin still works end to end.
  // Skips (rather than fails) when dist/ hasn't been built, so a build-free
  // `vitest run` still passes — see plan 004/005.
  describe.skipIf(!fs.existsSync(cliPath))('dist smoke', () => {
    function runCliDist(
      args: string[],
      cwd: string = pkgDir,
    ): { status: number | null; stdout: string; stderr: string } {
      const result = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: 'utf8' });
      return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    }

    it('--help exits 0 via the built dist/cli.mjs', () => {
      const { status, stdout } = runCliDist(['--help']);
      expect(status).toBe(0);
      expect(stdout).toContain('--no-share-store');
    });
  });
});

describe('--json-file', () => {
  interface Envelope {
    status: string;
    exitCode: number;
    data: Record<string, unknown>;
  }
  const readEnvelope = (file: string): Envelope =>
    JSON.parse(fs.readFileSync(file, 'utf8')) as Envelope;

  it('writes { status, exitCode, data } and prints its path after the report', () => {
    const repo = realTmpDir('cli-json-file-');
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
      const file = path.join(repo, 'result.json');
      const { status, stdout } = runCliInProcess(['template', '--json-file', file], repo);
      expect(status).toBe(0);
      expect(stdout).toContain('none yet: `rush worktree-template --refresh` builds it');
      expect(stdout.endsWith(`Result: ${file}\n`)).toBe(true);
      const envelope = readEnvelope(file);
      expect(envelope).toMatchObject({ status: 'success', exitCode: 0, data: { exists: false } });
      expect(Object.keys(envelope)).toEqual(['status', 'exitCode', 'data']);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('with --json too, stdout stays one JSON document and the file holds the same data', () => {
    const repo = realTmpDir('cli-json-file-');
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
      const file = path.join(repo, 'result.json');
      const { status, stdout } = runCliInProcess(['template', '--json', '--json-file', file], repo);
      expect(status).toBe(0);
      expect(readEnvelope(file).data).toEqual(JSON.parse(stdout));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('a relative path is from the folder the command was typed in, not the repo root', () => {
    const tmp = realTmpDir('cli-json-file-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);
      const typedIn = path.join(tmp, 'elsewhere');
      fs.mkdirSync(typedIn);
      const status = cliMain(['template', '--from', '.', '--json-file', 'result.json'], {
        invokedFolder: typedIn,
        cwd: typedIn,
        repoRoot: repo,
        stdout: captureWriter().stream,
        stderr: captureWriter().stream,
      });
      expect(status).toBe(0);
      expect(fs.existsSync(path.join(typedIn, 'result.json'))).toBe(true);
      expect(fs.existsSync(path.join(repo, 'result.json'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a stage failure writes status failure with exit 1 and the report', () => {
    const tmp = realTmpDir('cli-json-file-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);
      const junk = path.join(tmp, '.worktrees', 'demo', 'feat/dup');
      fs.mkdirSync(junk, { recursive: true });
      fs.writeFileSync(path.join(junk, 'stray.txt'), 'not a worktree');
      const file = path.join(tmp, 'result.json');
      const result = runCliInProcess(
        ['create', 'feat/dup', '--no-install', '--no-warm-claude', '--json-file', file],
        repo,
      );
      expect(result.status).toBe(1);
      expect(readEnvelope(file)).toMatchObject({
        status: 'failure',
        exitCode: 1,
        data: { ok: false },
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a usage error found while running writes exit 2 and the error', () => {
    const tmp = realTmpDir('cli-json-file-');
    try {
      const file = path.join(tmp, 'result.json');
      const missing = path.join(tmp, 'missing');
      const result = runCliInProcess(['create', 'b', '--from', missing, '--json-file', file], tmp);
      expect(result.status).toBe(2);
      const envelope = readEnvelope(file);
      expect(envelope).toMatchObject({ status: 'failure', exitCode: 2 });
      expect(envelope.data.error).toContain(`"${missing}" is not inside a git repository`);
      expect(result.stdout).toBe(`Result: ${file}\n`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('an error in the command line writes no file and exits 2', () => {
    const tmp = realTmpDir('cli-json-file-');
    try {
      const file = path.join(tmp, 'result.json');
      const cases: Array<[string[], string]> = [
        [['create', '--json-file', file], 'a branch name is required'],
        [['create', 'b', '--json-file', ''], '--json-file requires one non-empty value'],
        [['create', 'b', '--json-file', file, '--json-file', file], 'only once'],
        [['create', 'b', '--json-file', path.join(tmp, 'gone', 'r.json')], 'does not exist'],
        [['create', 'b', '--layout', 'nested', '--json-file', file], 'layout must be one of'],
      ];
      for (const [args, message] of cases) {
        const result = runCliInProcess(args, tmp);
        expect(result.status, args.join(' ')).toBe(2);
        expect(result.stderr, args.join(' ')).toContain(message);
        expect(fs.readdirSync(tmp), args.join(' ')).toEqual([]);
      }
      expect(runCliInProcess(['--help', '--json-file', file], tmp).status).toBe(0);
      expect(fs.readdirSync(tmp)).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses a path that exists before doing anything, and leaves it as it was', () => {
    const tmp = realTmpDir('cli-json-file-');
    try {
      const repo = path.join(tmp, 'demo');
      initRepo(repo);
      const file = path.join(tmp, 'result.json');
      fs.writeFileSync(file, 'kept\n');
      const result = runCliInProcess(
        ['create', 'feat/kept', '--no-install', '--no-warm-claude', '--json-file', file],
        repo,
      );
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`--json-file ${file} already exists`);
      expect(fs.readFileSync(file, 'utf8')).toBe('kept\n');
      expect(fs.existsSync(path.join(tmp, '.worktrees'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('both helps document it with the same contract', () => {
    const { stdout } = runCliInProcess(['--help']);
    const commandLine = JSON.parse(
      fs.readFileSync(path.join(pkgDir, 'command-line.json'), 'utf8'),
    ) as {
      parameters: Array<{
        longName: string;
        parameterKind: string;
        argumentName?: string;
        description: string;
        associatedCommands: string[];
      }>;
    };
    const json = commandLine.parameters.find((p) => p.longName === '--json');
    const jsonFile = commandLine.parameters.find((p) => p.longName === '--json-file');
    expect(json?.parameterKind).toBe('flag');
    expect(jsonFile).toMatchObject({ parameterKind: 'string', argumentName: 'FILE' });
    expect(jsonFile?.associatedCommands).toEqual(json?.associatedCommands);
    for (const contract of ['{ status, exitCode, data }', 'never overwritten']) {
      expect(stdout).toContain(contract);
      expect(jsonFile?.description).toContain(contract);
    }
  });
});
