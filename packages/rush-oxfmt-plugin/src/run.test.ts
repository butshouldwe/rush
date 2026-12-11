import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultRunner, runOxfmt, type RunRequest } from './run.js';
import { MESSY_TS, OXFMT_INSTALLS, TIDY_TS, TestRepo, captureIo } from './testRepo.js';
import { ExitCode, type ProcessRunner } from './types.js';

// Behaviour against real git and real oxfmt, at the supported floor and at
// the current pin. Each test names the failure it prevents.

const repos: TestRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

function newRepo(): TestRepo {
  const repo = TestRepo.init();
  repos.push(repo);
  repo.write('.oxfmtrc.json', '{ "ignorePatterns": ["*.api.json", "vendor/**"] }\n');
  repo.commitAll('config');
  return repo;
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
      expect(run(repo, {}).code).toBe(ExitCode.Ok);
      const included = run(repo, { options: { excludeRushManaged: false } });
      expect(included.code).toBe(ExitCode.Unformatted);
      expect(included.io.errLines).toContain('  common/config/rush/command-line.json');
    });

    it('applies extra exclude globs', () => {
      const repo = newRepo();
      repo.write('generated/deep/api.ts', MESSY_TS);
      expect(run(repo, { options: { exclude: ['generated/**'] } }).code).toBe(ExitCode.Ok);
    });

    it('does not follow symlinks', () => {
      const repo = newRepo();
      repo.write('real/messy.ts', MESSY_TS);
      repo.commitAll();
      fs.symlinkSync('real/messy.ts', path.join(repo.root, 'link.ts'));
      repo.git('add', 'link.ts');
      const { code, io } = run(repo, { options: { exclude: ['real/**'] } });
      expect(code).toBe(ExitCode.Ok);
      expect(io.text()).not.toContain('link.ts');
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
});
