import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultRunner, runOxfmt, type RunRequest } from './run.js';
import { MESSY_TS, OXFMT_INSTALLS, TIDY_TS, TestRepo, captureIo } from './testRepo.js';
import { ExitCode, type ProcessResult, type ProcessRunner } from './types.js';

// Behaviour against real git and real oxfmt, at the supported floor and at
// the current pin. Each test names the failure it prevents.

const repos: TestRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

/** The commit `ref` points at. */
function tip(repo: TestRepo, ref: string): string {
  return repo.git('rev-parse', ref).trim();
}

function newRepo(): TestRepo {
  const repo = TestRepo.init();
  repos.push(repo);
  repo.write('.oxfmtrc.json', '{ "ignorePatterns": ["*.api.json", "vendor/**"] }\n');
  repo.commitAll('config');
  return repo;
}

/** A process runner that records every call and runs it for real. */
function spy(): { exec: ProcessRunner; calls: Array<{ bin: string; args: readonly string[] }> } {
  const calls: Array<{ bin: string; args: readonly string[] }> = [];
  const exec: ProcessRunner = (bin, args, options) => {
    calls.push({ bin, args });
    return defaultRunner(bin, args, options);
  };
  return { exec, calls };
}

/** The mode flag of each oxfmt launch, in order. */
function oxfmtModes(calls: ReadonlyArray<{ bin: string; args: readonly string[] }>): string[] {
  const modes = ['--write', '--list-different', '--stdin-filepath'];
  return calls
    .filter((call) => call.bin !== 'git')
    .map((call) => call.args.find((arg) => modes.includes(arg)) ?? '?');
}

/** The paths of each `git add`. */
function gitAdds(calls: ReadonlyArray<{ bin: string; args: readonly string[] }>): string[][] {
  return calls
    .filter((call) => call.bin === 'git' && call.args.includes('add'))
    .map((call) => call.args.slice(call.args.indexOf('--') + 1));
}

describe.each(OXFMT_INSTALLS)('with oxfmt $install.version ($label)', ({ install }) => {
  function run(repo: TestRepo, request: Partial<RunRequest>) {
    const io = captureIo();
    const code = runOxfmt({
      repoRoot: repo.root,
      mode: 'check',
      scope: 'all',
      io,
      oxfmt: install,
      ...request,
    });
    return { code, io };
  }

  describe('scope: all', () => {
    it('reports unformatted files with exit 1 and changes nothing', () => {
      const repo = newRepo();
      repo.write('src/messy.ts', MESSY_TS);
      repo.write('src/tidy.ts', TIDY_TS);
      const { code, io } = run(repo, {});
      expect(code).toBe(ExitCode.Unformatted);
      expect(io.errLines).toContain('  src/messy.ts');
      expect(io.text()).not.toContain('src/tidy.ts');
      expect(repo.read('src/messy.ts')).toBe(MESSY_TS);
    });

    it('formats in place and then checks clean', () => {
      const repo = newRepo();
      repo.write('src/messy.ts', MESSY_TS);
      expect(run(repo, { mode: 'write' }).code).toBe(ExitCode.Ok);
      expect(repo.read('src/messy.ts')).toBe(TIDY_TS);
      expect(run(repo, {}).code).toBe(ExitCode.Ok);
    });

    it('leaves file types oxfmt has no parser for alone', () => {
      const repo = newRepo();
      repo.write('notes.txt', 'plain   text\n');
      expect(run(repo, { mode: 'write' }).code).toBe(ExitCode.Ok);
      expect(repo.read('notes.txt')).toBe('plain   text\n');
    });

    it('respects oxfmt ignore rules for files git lists', () => {
      const repo = newRepo();
      repo.write('vendor/lib.ts', MESSY_TS);
      repo.commitAll();
      expect(run(repo, { mode: 'write' }).code).toBe(ExitCode.Ok);
      expect(repo.read('vendor/lib.ts')).toBe(MESSY_TS);
    });

    it('skips files git ignores', () => {
      const repo = newRepo();
      repo.write('.gitignore', 'out/\n');
      repo.write('out/generated.ts', MESSY_TS);
      expect(run(repo, {}).code).toBe(ExitCode.Ok);
    });

    it('skips Rush-managed paths by default and includes them on request', () => {
      const repo = newRepo();
      repo.write('common/config/rush/command-line.json', '{"a":   1}\n');
      repo.write('common/changes/pkg/x.json', '{"b":   2}\n');
      repo.write('projects/app/pnpm-lock.yaml', 'a:    1\n');
      // Rush's plugin store: `rush update` rewrites these from the plugin package.
      const cached =
        'common/autoinstallers/plugins/rush-plugins/some-plugin/rush-plugin-manifest.json';
      repo.write(cached, '{"c":   3}\n');
      expect(run(repo, {}).code).toBe(ExitCode.Ok);
      const included = run(repo, { options: { excludeRushManaged: false } });
      expect(included.code).toBe(ExitCode.Unformatted);
      expect(included.io.errLines).toContain('  common/config/rush/command-line.json');
      expect(included.io.errLines).toContain(`  ${cached}`);
    });

    it('checks an autoinstaller file outside its plugin store', () => {
      const repo = newRepo();
      repo.write('common/autoinstallers/plugins/package.json', '{"d":   4}\n');
      const { code, io } = run(repo, {});
      expect(code).toBe(ExitCode.Unformatted);
      expect(io.errLines).toContain('  common/autoinstallers/plugins/package.json');
    });

    it('applies extra exclude globs', () => {
      const repo = newRepo();
      repo.write('generated/deep/api.ts', MESSY_TS);
      expect(run(repo, { options: { exclude: ['generated/**'] } }).code).toBe(ExitCode.Ok);
    });

    it('does not follow symlinks, tracked or untracked, and skips worktree-deleted or directory-replaced files', () => {
      const repo = newRepo();
      repo.write('real/messy.ts', MESSY_TS);
      repo.write('deleted.ts', MESSY_TS);
      repo.write('became-dir.ts', MESSY_TS);
      repo.write('became-link.ts', MESSY_TS);
      repo.commitAll();
      fs.symlinkSync('real/messy.ts', path.join(repo.root, 'link.ts'));
      repo.git('add', 'link.ts');
      fs.symlinkSync('real/messy.ts', path.join(repo.root, 'untracked-link.ts'));
      fs.rmSync(path.join(repo.root, 'deleted.ts'));
      fs.rmSync(path.join(repo.root, 'became-dir.ts'));
      fs.mkdirSync(path.join(repo.root, 'became-dir.ts'));
      fs.rmSync(path.join(repo.root, 'became-link.ts'));
      fs.symlinkSync('real/messy.ts', path.join(repo.root, 'became-link.ts'));
      const { exec, calls } = spy();
      const { code, io } = run(repo, { options: { exclude: ['real/**'] }, exec });
      expect(code).toBe(ExitCode.Ok);
      expect(oxfmtModes(calls)).toEqual(['--list-different']);
      expect(io.text()).not.toContain('link.ts');
      expect(io.text()).not.toContain('untracked-link.ts');
      expect(io.text()).not.toContain('deleted.ts');
      expect(io.text()).not.toContain('became-dir.ts');
      expect(io.text()).not.toContain('became-link.ts');
    });

    it('handles paths with spaces, a leading dash, brackets and non-ASCII characters', () => {
      const repo = newRepo();
      for (const name of ['a b.ts', '-dash.ts', 'x[1].ts', 'ünï.ts'])
        repo.write(`src/${name}`, MESSY_TS);
      repo.write('-top.ts', MESSY_TS);
      const checked = run(repo, {});
      expect(checked.code).toBe(ExitCode.Unformatted);
      expect(run(repo, { mode: 'write' }).code).toBe(ExitCode.Ok);
      for (const name of ['a b.ts', '-dash.ts', 'x[1].ts', 'ünï.ts']) {
        expect(repo.read(`src/${name}`), name).toBe(TIDY_TS);
      }
      expect(repo.read('-top.ts')).toBe(TIDY_TS);
    });

    it('prints "no files in scope" for an empty repository', () => {
      const repo = TestRepo.init();
      repos.push(repo);
      const { code, io } = run(repo, {});
      expect(code).toBe(ExitCode.Ok);
      expect(io.outLines.join('\n')).toContain('no files in scope');
    });
  });

  describe('scope: staged', () => {
    it('formats staged files and re-stages them', () => {
      const repo = newRepo();
      repo.write('src/a.ts', MESSY_TS);
      repo.git('add', 'src/a.ts');
      expect(run(repo, { mode: 'write', scope: 'staged' }).code).toBe(ExitCode.Ok);
      expect(repo.staged('src/a.ts')).toBe(TIDY_TS);
      expect(repo.read('src/a.ts')).toBe(TIDY_TS);
      expect(repo.git('diff', '--name-only')).toBe('');
    });

    it('formats a partially staged file in the index only and keeps the unstaged edit', () => {
      const repo = newRepo();
      repo.write('src/p.ts', MESSY_TS);
      repo.git('add', 'src/p.ts');
      const worktree = `${MESSY_TS}const   unstaged=1\n`;
      repo.write('src/p.ts', worktree);
      const { code, io } = run(repo, { mode: 'write', scope: 'staged' });
      expect(code).toBe(ExitCode.Ok);
      expect(repo.staged('src/p.ts')).toBe(TIDY_TS);
      expect(repo.read('src/p.ts')).toBe(worktree);
      expect(io.outLines.join('\n')).toContain('index only');
    });

    it('treats a staged set that oxfmt ignores entirely as a clean no-op', () => {
      const repo = newRepo();
      // One file excluded by ignorePatterns, one oxfmt has no parser for: oxfmt
      // receives no target at all, which it reports as an error unless told not to.
      repo.write('pkg/thing.api.json', '{"a":    1}\n');
      repo.write('pkg/thing.txt', 'plain   text\n');
      repo.git('add', 'pkg');
      expect(run(repo, { mode: 'write', scope: 'staged' }).code).toBe(ExitCode.Ok);
      expect(run(repo, { scope: 'staged' }).code).toBe(ExitCode.Ok);
      expect(repo.staged('pkg/thing.api.json')).toBe('{"a":    1}\n');
    });

    it('ignores unstaged and untracked files', () => {
      const repo = newRepo();
      repo.write('tracked.ts', TIDY_TS);
      repo.commitAll();
      repo.write('tracked.ts', MESSY_TS);
      repo.write('untracked.ts', MESSY_TS);
      expect(run(repo, { mode: 'write', scope: 'staged' }).code).toBe(ExitCode.Ok);
      expect(repo.read('tracked.ts')).toBe(MESSY_TS);
      expect(repo.read('untracked.ts')).toBe(MESSY_TS);
    });

    it('checks the staged content without touching the index or the working tree', () => {
      const repo = newRepo();
      repo.write('src/full.ts', MESSY_TS);
      repo.write('src/part.ts', MESSY_TS);
      repo.git('add', 'src');
      repo.write('src/part.ts', TIDY_TS); // working tree tidy, index messy
      const { code, io } = run(repo, { scope: 'staged' });
      expect(code).toBe(ExitCode.Unformatted);
      expect(io.errLines).toEqual(expect.arrayContaining(['  src/full.ts', '  src/part.ts']));
      expect(repo.staged('src/full.ts')).toBe(MESSY_TS);
      expect(repo.staged('src/part.ts')).toBe(MESSY_TS);
      expect(repo.read('src/part.ts')).toBe(TIDY_TS);
    });

    it('treats a rename as a new file', () => {
      const repo = newRepo();
      repo.write('old.ts', MESSY_TS);
      repo.commitAll();
      repo.git('mv', 'old.ts', 'new.ts');
      expect(run(repo, { mode: 'write', scope: 'staged' }).code).toBe(ExitCode.Ok);
      expect(repo.staged('new.ts')).toBe(TIDY_TS);
    });

    // Failure class: a pre-commit hook that starts oxfmt three times (preflight, list, write)
    // where one `--write` does the job.
    it('starts oxfmt once and re-stages only the files it changed', () => {
      const repo = newRepo();
      repo.write('src/messy.ts', MESSY_TS);
      repo.write('src/tidy.ts', TIDY_TS);
      repo.git('add', 'src');
      const { exec, calls } = spy();
      const { code, io } = run(repo, { mode: 'write', scope: 'staged', exec });
      expect(code).toBe(ExitCode.Ok);
      expect(repo.staged('src/messy.ts')).toBe(TIDY_TS);
      expect(repo.git('diff', '--name-only')).toBe('');
      expect(oxfmtModes(calls)).toEqual(['--write']);
      expect(gitAdds(calls)).toEqual([['src/messy.ts']]);
      expect(io.outLines).toEqual([
        'rush-oxfmt-plugin: formatted 1 of 2 file(s):',
        '  src/messy.ts',
      ]);
    });

    it('stages nothing when every staged file is already formatted', () => {
      const repo = newRepo();
      repo.write('src/tidy.ts', TIDY_TS);
      repo.git('add', 'src');
      const { exec, calls } = spy();
      const { code, io } = run(repo, { mode: 'write', scope: 'staged', exec });
      expect(code).toBe(ExitCode.Ok);
      expect(oxfmtModes(calls)).toEqual(['--write']);
      expect(gitAdds(calls)).toEqual([]);
      expect(io.text()).toContain('all formatted');
    });

    it('skips the preflight for a partially staged file once a write has run', () => {
      const repo = newRepo();
      repo.write('src/full.ts', MESSY_TS);
      repo.write('src/part.ts', MESSY_TS);
      repo.git('add', 'src');
      repo.write('src/part.ts', `${MESSY_TS}const   unstaged=1\n`);
      const { exec, calls } = spy();
      expect(run(repo, { mode: 'write', scope: 'staged', exec }).code).toBe(ExitCode.Ok);
      expect(repo.staged('src/full.ts')).toBe(TIDY_TS);
      expect(repo.staged('src/part.ts')).toBe(TIDY_TS);
      expect(oxfmtModes(calls)).toEqual(['--write', '--stdin-filepath']);
    });
  });

  describe('scope: changed', () => {
    function branchedRepo(): TestRepo {
      const repo = newRepo();
      repo.write('base.ts', MESSY_TS); // pre-existing backlog, outside the change
      repo.commitAll('base');
      repo.git('checkout', '-q', '-b', 'feature');
      repo.write('feature.ts', MESSY_TS);
      repo.commitAll('feature');
      return repo;
    }

    it('covers files changed since the merge base, not the backlog', () => {
      const repo = branchedRepo();
      const { code, io } = run(repo, { scope: 'changed', base: 'main' });
      expect(code).toBe(ExitCode.Unformatted);
      expect(io.errLines).toContain('  feature.ts');
      expect(io.text()).not.toContain('  base.ts');
    });

    it('includes uncommitted edits to tracked files', () => {
      const repo = branchedRepo();
      repo.write('feature.ts', TIDY_TS);
      repo.commitAll();
      repo.write('base.ts', `${MESSY_TS}// edited\n`);
      const { io } = run(repo, { scope: 'changed', base: 'main' });
      expect(io.errLines).toContain('  base.ts');
    });

    it('uses baseRef from the options when --base is absent', () => {
      const repo = branchedRepo();
      expect(run(repo, { scope: 'changed', options: { baseRef: 'main' } }).code).toBe(
        ExitCode.Unformatted,
      );
    });

    it('falls back to the branch origin/HEAD points at', () => {
      const repo = branchedRepo();
      repo.git('update-ref', 'refs/remotes/origin/main', 'main');
      repo.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
      const { code, io } = run(repo, { scope: 'changed' });
      expect(code).toBe(ExitCode.Unformatted);
      expect(io.outLines.join('\n')).toContain('since origin/main');
    });

    it('fails closed with exit 2 when no base can be found', () => {
      const repo = branchedRepo();
      const { code, io } = run(repo, { scope: 'changed' });
      expect(code).toBe(ExitCode.Usage);
      expect(io.errLines.join('\n')).toContain('--base');
    });

    it('fails closed with exit 2 when the base shares no history', () => {
      const repo = branchedRepo();
      repo.git('checkout', '-q', '--orphan', 'unrelated');
      repo.commitAll('orphan');
      const { code, io } = run(repo, { scope: 'changed', base: 'main' });
      expect(code).toBe(ExitCode.Usage);
      expect(io.errLines.join('\n')).toContain('merge base');
    });

    describe('--fetch', () => {
      // A clone whose origin/main is one commit behind the remote. That commit added
      // upstream.ts, unformatted, and the feature branch is based on it, as after a rebase
      // onto a main the clone never fetched. A behind base widens the diff by that commit.
      function behindRepo(remoteName = 'origin') {
        const remote = new TestRepo();
        repos.push(remote);
        remote.git('init', '--bare', '-q', '-b', 'main');
        const repo = newRepo();
        repo.git('remote', 'add', remoteName, remote.root);
        repo.git('push', '-q', remoteName, 'main');
        const behind = repo.git('rev-parse', 'main').trim();
        repo.write('upstream.ts', MESSY_TS);
        repo.commitAll('upstream');
        repo.git('push', '-q', remoteName, 'main');
        const ahead = repo.git('rev-parse', 'main').trim();
        repo.git('update-ref', `refs/remotes/${remoteName}/main`, behind);
        repo.git('checkout', '-q', '-b', 'feature');
        repo.write('feature.ts', MESSY_TS);
        repo.commitAll('feature');
        return { repo, behind, ahead };
      }

      it('without --fetch, checks the commits a behind base lacks too', () => {
        const { repo, behind } = behindRepo();
        const { code, io } = run(repo, { scope: 'changed', base: 'origin/main' });
        expect(code).toBe(ExitCode.Unformatted);
        expect(io.errLines).toEqual(expect.arrayContaining(['  feature.ts', '  upstream.ts']));
        expect(tip(repo, 'origin/main')).toBe(behind);
      });

      it('fetches the base first, so only the branch’s own files are checked', () => {
        const { repo, ahead } = behindRepo();
        const { code, io } = run(repo, { scope: 'changed', base: 'origin/main', fetch: true });
        expect(code).toBe(ExitCode.Unformatted);
        expect(io.outLines).toContain('rush-oxfmt-plugin: fetched main from origin');
        expect(io.errLines).toContain('  feature.ts');
        expect(io.text()).not.toContain('upstream.ts');
        expect(tip(repo, 'origin/main')).toBe(ahead);
      });

      it('fetches the branch origin/HEAD points at when no base is given', () => {
        const { repo, ahead } = behindRepo();
        repo.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
        const { io } = run(repo, { scope: 'changed', fetch: true });
        expect(io.outLines).toContain('rush-oxfmt-plugin: fetched main from origin');
        expect(io.text()).not.toContain('upstream.ts');
        expect(tip(repo, 'origin/main')).toBe(ahead);
      });

      it('takes the remote from the longest name when a remote name contains a slash', () => {
        const { repo, ahead } = behindRepo('team/up');
        // A shorter remote whose namespace also covers the ref, which would read it as up/main.
        // `git remote add` refuses such a name; a hand-edited config can still hold one.
        repo.git('config', 'remote.team.url', repo.root);
        repo.git('config', 'remote.team.fetch', '+refs/heads/*:refs/remotes/team/*');
        const { io } = run(repo, { scope: 'changed', base: 'team/up/main', fetch: true });
        expect(io.outLines).toContain('rush-oxfmt-plugin: fetched main from team/up');
        expect(tip(repo, 'team/up/main')).toBe(ahead);
      });

      it('warns and checks against the local ref when the fetch fails', () => {
        const { repo, behind } = behindRepo();
        repo.git('remote', 'set-url', 'origin', path.join(repo.root, 'no-such-remote.git'));
        const { code, io } = run(repo, { scope: 'changed', base: 'origin/main', fetch: true });
        expect(code).toBe(ExitCode.Unformatted);
        const err = io.errLines.join('\n');
        expect(err).toContain('could not fetch main from origin');
        expect(err).toContain('which may be behind');
        expect(io.errLines).toEqual(expect.arrayContaining(['  feature.ts', '  upstream.ts']));
        expect(tip(repo, 'origin/main')).toBe(behind);
      });

      it('exits 2 when the base is not a remote-tracking ref', () => {
        const { repo } = behindRepo();
        for (const base of ['main', 'origin/main~1', tip(repo, 'main'), '--all']) {
          const { code, io } = run(repo, { scope: 'changed', base, fetch: true });
          expect(code, base).toBe(ExitCode.Usage);
          expect(io.errLines.join('\n'), base).toContain('--fetch needs a remote-tracking base');
        }
      });
    });
  });

  describe('failures', () => {
    it('exits 3 when a file cannot be parsed, in both modes', () => {
      const repo = newRepo();
      repo.write('broken.ts', 'const = = ;\n');
      repo.write('messy.ts', MESSY_TS);
      expect(run(repo, {}).code).toBe(ExitCode.FormatterError);
      expect(run(repo, { mode: 'write' }).code).toBe(ExitCode.FormatterError);
      expect(repo.read('messy.ts')).toBe(TIDY_TS); // the rest still got formatted
    });

    it('exits 3 when a partially staged file cannot be parsed', () => {
      const repo = newRepo();
      repo.write('broken.ts', 'const = = ;\n');
      repo.git('add', 'broken.ts');
      repo.write('broken.ts', 'const ok = 1;\n');
      expect(run(repo, { mode: 'write', scope: 'staged' }).code).toBe(ExitCode.FormatterError);
    });

    it('exits 3 and names the configuration when a staged write cannot load it', () => {
      const repo = newRepo();
      repo.write('.oxfmtrc.json', '{ not json');
      repo.write('a.ts', MESSY_TS);
      repo.git('add', 'a.ts');
      const { code, io } = run(repo, { mode: 'write', scope: 'staged' });
      expect(code).toBe(ExitCode.FormatterError);
      expect(io.errLines).toContain('rush-oxfmt-plugin: oxfmt could not load its configuration.');
      expect(repo.read('a.ts')).toBe(MESSY_TS);
      expect(repo.staged('a.ts')).toBe(MESSY_TS);
      expect(io.outLines).toEqual([]);
    });

    it('leaves a failed staged batch unstaged and names what oxfmt formatted on disk', () => {
      const repo = newRepo();
      repo.write('broken.ts', 'const = = ;\n');
      repo.write('messy.ts', MESSY_TS);
      repo.git('add', 'broken.ts', 'messy.ts');
      const { code, io } = run(repo, { mode: 'write', scope: 'staged' });
      expect(code).toBe(ExitCode.FormatterError);
      expect(repo.staged('messy.ts')).toBe(MESSY_TS);
      const formattedOnDisk = repo.read('messy.ts') !== MESSY_TS;
      expect(io.errLines.includes('  messy.ts')).toBe(formattedOnDisk);
      expect(io.outLines).toEqual([]);
    });

    it('exits 3 when the oxfmt configuration cannot be loaded', () => {
      const repo = newRepo();
      repo.write('.oxfmtrc.json', '{ not json');
      repo.write('a.ts', MESSY_TS);
      const { code, io } = run(repo, {});
      expect(code).toBe(ExitCode.FormatterError);
      expect(io.errLines.join('\n')).toContain('configuration');
    });

    it('passes options.config to oxfmt', () => {
      const repo = newRepo();
      repo.write('tools/fmt.json', '{ "semi": false }\n');
      repo.write('a.ts', 'const x = "a"\n');
      expect(run(repo, { options: { config: 'tools/fmt.json' } }).code).toBe(ExitCode.Ok);
      expect(run(repo, {}).code).toBe(ExitCode.Unformatted);
    });

    it('exits 2 outside a git working tree', () => {
      const dir = new TestRepo();
      repos.push(dir);
      expect(run(dir, {}).code).toBe(ExitCode.Usage);
    });
  });

  it('reports paths relative to rush.json when the Rush repo is a git subfolder', () => {
    const repo = newRepo();
    repo.write('outside.ts', MESSY_TS);
    repo.write('monorepo/rush.json', '{}\n');
    repo.write('monorepo/apps/a.ts', MESSY_TS);
    const io = captureIo();
    const code = runOxfmt({
      repoRoot: path.join(repo.root, 'monorepo'),
      mode: 'check',
      scope: 'all',
      io,
      oxfmt: install,
    });
    expect(code).toBe(ExitCode.Unformatted);
    expect(io.errLines).toContain('  apps/a.ts');
    expect(io.text()).not.toContain('outside.ts');
  });
});

function result(status: number | null, stdout = '', stderr = ''): ProcessResult {
  return { status, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
}

function checkStaged({ stdin, list }: { stdin?: ProcessResult; list?: ProcessResult }) {
  return runStaged('check', { stdin, list });
}

// p.ts is partially staged and read from the index. a.ts, staged when `list` is given, is
// formatted by path: `writeStaged` asks `git diff --name-only` which staged paths `--write`
// modified on disk without buffering their contents in memory.
function runStaged(
  mode: RunRequest['mode'],
  { stdin, list, write }: { stdin?: ProcessResult; list?: ProcessResult; write?: ProcessResult },
) {
  const original = mode === 'write' ? MESSY_TS : TIDY_TS;
  const dir = new TestRepo();
  repos.push(dir);
  let formattedA = false;
  const gitWrites: (readonly string[])[] = [];
  const exec: ProcessRunner = (bin, args, { input }) => {
    if (bin === 'git') {
      if (args[0] === 'rev-parse') return result(0, 'true');
      if (args.includes('--name-only')) {
        const out = [
          ...(stdin && args.includes('p.ts') ? ['p.ts'] : []),
          ...(formattedA && args.includes('a.ts') ? ['a.ts'] : []),
        ];
        return result(0, out.map((file) => `${file}\0`).join(''));
      }
      if (args.includes('--cached')) {
        const partial = stdin ? ':100644 100644 aaa bbb M\0p.ts\0' : '';
        const full = list ? ':100644 100644 ccc ddd M\0a.ts\0' : '';
        return result(0, partial + full);
      }
      if (args[0] === 'cat-file') return result(0, original);
      if (mode === 'write' && args[0] === 'hash-object') {
        expect(input).toEqual(stdin?.stdout);
        gitWrites.push(args);
        return result(0, 'eee\n');
      }
      if (mode === 'write' && (args[0] === 'update-index' || args.includes('add'))) {
        gitWrites.push(args);
        return result(0);
      }
    } else if (args.includes('--list-different')) {
      return list && args.includes('a.ts') ? list : result(0); // preflight
    } else if (stdin && args.includes('--stdin-filepath')) {
      expect(input?.toString()).toBe(original);
      return stdin;
    } else if (write && args.includes('--write')) {
      expect(args.slice(1)).toEqual(['--write', '--no-error-on-unmatched-pattern', 'a.ts']);
      if (write.status === 0) formattedA = true;
      return write;
    }
    throw new Error('Unexpected process call: ' + args.join(' '));
  };
  const io = captureIo();
  const code = runOxfmt({
    repoRoot: dir.root,
    mode,
    scope: 'staged',
    io,
    exec,
    oxfmt: { bin: 'oxfmt', version: 'test' },
  });
  return { code, io, gitWrites };
}

describe('staged formatter results', () => {
  it('fails when oxfmt terminates without an exit code on a partially staged file', () => {
    const { code, io } = checkStaged({ stdin: result(null) });
    expect(code).toBe(ExitCode.FormatterError);
    expect(io.text()).toContain('without an exit code');
    expect(io.text()).not.toContain('all formatted');
  });

  it('accepts an empty staged set or unchanged stdin', () => {
    expect(checkStaged({}).code).toBe(ExitCode.Ok);
    expect(checkStaged({ stdin: result(0, TIDY_TS) }).code).toBe(ExitCode.Ok);
  });

  it('distinguishes an unsupported file type from a parse error on stdin', () => {
    expect(checkStaged({ stdin: result(1) }).code).toBe(ExitCode.Ok);
    expect(checkStaged({ stdin: result(2) }).code).toBe(ExitCode.FormatterError);
  });

  it('keeps a launch error with null status as a usage error', () => {
    const stdin = { ...result(null), error: new Error('spawn failed') };
    const { code, io } = checkStaged({ stdin });
    expect(code).toBe(ExitCode.Usage);
    expect(io.text()).toContain('spawn failed');
  });

  it('gives stdin termination precedence over a listed unformatted file', () => {
    const list = result(1, 'a.ts\n');
    expect(checkStaged({ list }).code).toBe(ExitCode.Unformatted);
    const { code, io } = checkStaged({ list, stdin: result(null, 'partial file contents') });
    expect(code).toBe(ExitCode.FormatterError);
    expect(io.errLines.filter((line) => line.startsWith('  '))).toEqual(['  a.ts']);
    expect(io.text()).not.toContain('partial file contents');
  });

  it('reports a path once if the batch terminates after listing it', () => {
    const { code, io } = checkStaged({ list: result(null, './a.ts\nbatch detail\n', 'warning\n') });
    expect(code).toBe(ExitCode.FormatterError);
    expect(io.errLines).toContain('  a.ts');
    expect(io.text().match(/a\.ts/g)).toHaveLength(1);
    expect(io.text()).toContain('without an exit code');
    expect(io.text()).toContain('batch detail');
    expect(io.text()).toContain('warning');
  });

  it.each([null, 2])('avoids a clean write report for failed stdin (status %s)', (status) => {
    const { code, io, gitWrites } = runStaged('write', {
      stdin: result(status, 'partial output', 'stdin failed\n'),
    });
    expect(code).toBe(ExitCode.FormatterError);
    expect(io.text()).toContain('stdin failed');
    if (status === null) expect(io.text()).not.toContain('partial output');
    expect(gitWrites).toEqual([]);
    expect(io.outLines).toEqual([]);
  });

  it('leaves unsupported staged input alone in write mode', () => {
    const { code, io, gitWrites } = runStaged('write', { stdin: result(1) });
    expect(code).toBe(ExitCode.Ok);
    expect(gitWrites).toEqual([]);
    expect(io.text()).toContain('all formatted');
  });

  it.each([null, 1, 2])('does not re-stage or claim a failed write (status %s)', (status) => {
    const { code, io, gitWrites } = runStaged('write', {
      list: result(1, 'a.ts\n'),
      write: result(status, 'write detail\n', 'write failed\n'),
    });
    expect(code).toBe(ExitCode.FormatterError);
    expect(io.text()).toContain('write failed');
    expect(io.text()).toContain('write detail');
    if (status === null) expect(io.text()).toContain('without an exit code');
    expect.soft(gitWrites).toEqual([]);
    expect(io.outLines).toEqual([]);
  });

  it('updates only the index for a partial file when the worktree write fails', () => {
    const { code, io, gitWrites } = runStaged('write', {
      stdin: result(0, TIDY_TS),
      list: result(1, 'a.ts\n'),
      write: result(null),
    });
    expect(code).toBe(ExitCode.FormatterError);
    expect(gitWrites).toEqual([
      ['hash-object', '-w', '--stdin', '--no-filters'],
      ['update-index', '--cacheinfo', '100644,eee,p.ts'],
    ]);
    expect(io.text()).toContain('formatted 1 of 2');
    expect(io.outLines).toContain('  p.ts');
    expect(io.text()).toContain('index only');
    expect(io.outLines).not.toContain('  a.ts');
  });

  it('re-stages a successful worktree write even when stdin terminates', () => {
    const { code, io, gitWrites } = runStaged('write', {
      stdin: result(null),
      list: result(1, 'a.ts\n'),
      write: result(0),
    });
    expect(code).toBe(ExitCode.FormatterError);
    expect(gitWrites).toEqual([['--literal-pathspecs', 'add', '--', 'a.ts']]);
    expect(io.outLines).toEqual(['rush-oxfmt-plugin: formatted 1 of 2 file(s):', '  a.ts']);
    expect(io.text()).toContain('without an exit code');
  });
});

describe('process seam', () => {
  it('passes a base ref to git as one argument, byte for byte', () => {
    const repo = newRepo();
    const calls: Array<{ bin: string; args: readonly string[] }> = [];
    const spy: ProcessRunner = (bin, args, options) => {
      calls.push({ bin, args });
      return defaultRunner(bin, args, options);
    };
    const base = `main; echo "it's" $HOME \`id\` \\`;
    const io = captureIo();
    runOxfmt({
      repoRoot: repo.root,
      mode: 'check',
      scope: 'changed',
      base,
      io,
      exec: spy,
      oxfmt: OXFMT_INSTALLS[1]!.install,
    });
    const mergeBase = calls.find((call) => call.args[0] === 'merge-base');
    expect(mergeBase?.args).toEqual(['merge-base', 'HEAD', base]);
  });

  /** A repo with a feature branch off main, origin a bare copy, and a spy on every process. */
  function seamRepo() {
    const remote = new TestRepo();
    remote.git('init', '--bare', '-q', '-b', 'main');
    const repo = newRepo();
    repo.git('remote', 'add', 'origin', remote.root);
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('feature.ts', TIDY_TS);
    repo.commitAll('feature');
    const calls: Array<{ bin: string; args: readonly string[] }> = [];
    const spy: ProcessRunner = (bin, args, options) => {
      calls.push({ bin, args });
      return defaultRunner(bin, args, options);
    };
    const runWith = (request: Partial<RunRequest>) =>
      runOxfmt({
        repoRoot: repo.root,
        mode: 'check',
        scope: 'changed',
        base: 'origin/main',
        io: captureIo(),
        exec: spy,
        oxfmt: OXFMT_INSTALLS[1]!.install,
        ...request,
      });
    // A `-c key=value` prefix is config, not the command: drop it so callers compare subcommands.
    const gitCommands = () =>
      calls
        .filter((call) => call.bin === 'git')
        .map((call) => (call.args[0] === '-c' ? call.args.slice(2) : call.args));
    return { remote, calls, runWith, gitCommands };
  }

  // Failure class: `rush oxfmt-check --changed` spawns an eager preflight oxfmt process before
  // `--list-different`, doubling oxfmt startups on every clean CI and pre-push check.
  it('runs the same git commands as without the option when --fetch is off, and spawns oxfmt once', () => {
    const { remote, calls, runWith, gitCommands } = seamRepo();
    repos.push(remote);
    expect(runWith({})).toBe(ExitCode.Ok);
    expect(gitCommands().map((args) => args[0])).toEqual(['rev-parse', 'merge-base', 'diff-index']);
    expect(oxfmtModes(calls)).toEqual(['--list-different']);
  });

  it('passes the fetch to git as separate arguments, before the merge base', () => {
    const { remote, runWith, gitCommands } = seamRepo();
    repos.push(remote);
    expect(runWith({ fetch: true })).toBe(ExitCode.Ok);
    const commands = gitCommands();
    expect(commands.map((args) => args[0])).toEqual([
      'rev-parse',
      'rev-parse',
      'remote',
      'fetch',
      'merge-base',
      'diff-index',
    ]);
    expect(commands[3]).toEqual([
      'fetch',
      '--no-tags',
      '--quiet',
      'origin',
      '+refs/heads/main:refs/remotes/origin/main',
    ]);
  });
});
