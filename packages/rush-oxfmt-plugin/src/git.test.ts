// Real git, not the process seam. `-c core.preloadIndex=false` must change how git stats the
// working tree, never what a diff reports: uncommitted edits still have to reach the check.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Git } from './git.js';
import { TestRepo } from './testRepo.js';
import { realTmpDir } from './testing/realTmpDir.js';
import type { ProcessResult, ProcessRunner } from './types.js';

// git's preload-index.c starts one thread per 500 index entries and none below two, so a fixture
// under 1,000 tracked files would compare the one-thread path with itself.
const TRACKED = 1200;
const ONE_THREAD = ['-c', 'core.preloadIndex=false'];
const PRELOAD = ['-c', 'core.preloadIndex=true'];

// Every git child in this file, TestRepo's included, reads an empty global config instead of the
// user's (fsmonitor, a global preloadIndex), and runs no automatic maintenance: after a commit of
// this size git starts `git maintenance run --auto --detach`, whose background repack races the
// fixture's removal.
const GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'maintenance.auto',
  GIT_CONFIG_VALUE_0: 'false',
};

/** Points every git child at an empty global config with `GIT_ENV`. Returns the undo. */
function isolateGitConfig(): () => void {
  const configDir = realTmpDir('rush-oxfmt-gitconfig-');
  const globalConfig = path.join(configDir, 'config');
  fs.writeFileSync(globalConfig, '');
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries({ ...GIT_ENV, GIT_CONFIG_GLOBAL: globalConfig })) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    fs.rmSync(configDir, { recursive: true, force: true });
  };
}

describe('working-tree diffs on one stat thread (real git)', () => {
  let repo: TestRepo;
  let base: string;
  let restoreConfig: () => void;

  const runGit = (args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}): ProcessResult => {
    const result = spawnSync('git', args, {
      cwd: repo.root,
      env: { ...process.env, ...extraEnv },
    });
    return {
      status: result.status,
      stdout: result.stdout ?? Buffer.alloc(0),
      stderr: result.stderr ?? Buffer.alloc(0),
      error: result.error,
    };
  };

  /** Runs the plugin's own commands through real git and records each argument list. */
  const recordingGit = (): { git: Git; calls: string[][] } => {
    const calls: string[][] = [];
    const runner: ProcessRunner = (bin, args) => {
      expect(bin).toBe('git');
      calls.push([...args]);
      return runGit(args);
    };
    return { git: new Git(runner, repo.root), calls };
  };

  /** Every path in the index. */
  const tracked = (): string[] =>
    repo
      .git('ls-files', '-z')
      .split('\0')
      .filter((p) => p.length > 0);

  /** Whether git entered its threaded index preload while running `args`. */
  const preloadThreadsRan = (args: readonly string[]): boolean => {
    const trace = path.join(repo.root, '.git', `trace-${Math.random().toString(36).slice(2)}.json`);
    expect(runGit(args, { GIT_TRACE2_EVENT: trace }).status).toBe(0);
    const events = fs
      .readFileSync(trace, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { event: string; category?: string; label?: string });
    fs.rmSync(trace);
    return events.some(
      (e) => e.event === 'region_enter' && e.category === 'index' && e.label === 'preload',
    );
  };

  beforeAll(() => {
    restoreConfig = isolateGitConfig();
    repo = TestRepo.init();
    for (let i = 0; i < TRACKED; i++) {
      repo.write(`pkg-${i % 40}/f${i}.ts`, `export const v${i} = ${i};\n`);
    }
    repo.commitAll('base');
    base = repo.git('rev-parse', 'HEAD').trim();

    // Committed since base: edits, an addition, a deletion, a mode change, a rename.
    for (const i of [1, 2, 3])
      repo.write(`pkg-${i % 40}/f${i}.ts`, `export const v${i} = -${i};\n`);
    repo.write('added/committed.ts', 'export const c = 1;\n');
    repo.git('rm', '-q', 'pkg-4/f4.ts');
    fs.chmodSync(path.join(repo.root, 'pkg-5/f5.ts'), 0o755);
    fs.mkdirSync(path.join(repo.root, 'moved'));
    repo.git('mv', 'pkg-6/f6.ts', 'moved/f6.ts');
    repo.commitAll('feature');

    // Not committed: worktree edits, a staged edit edited again, a staged addition, a worktree
    // deletion, an untracked file, and a file whose stat changed but whose content did not.
    repo.write('pkg-1/f1.ts', 'export const v1 = 100;\n');
    repo.write('pkg-9/f9.ts', 'export const v9 = 900;\n');
    repo.write('pkg-10/f10.ts', 'export const v10 = 1000;\n');
    repo.git('add', 'pkg-10/f10.ts');
    repo.write('pkg-10/f10.ts', 'export const v10 = 1001;\n');
    repo.write('added/staged.ts', 'export const s = 1;\n');
    repo.git('add', 'added/staged.ts');
    fs.rmSync(path.join(repo.root, 'pkg-11/f11.ts'));
    repo.write('untracked.ts', 'export const u = 1;\n');
    const touched = path.join(repo.root, 'pkg-12/f12.ts');
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(touched, later, later);
  });

  afterAll(() => {
    repo.dispose();
    restoreConfig();
  });

  it('runs git’s threaded preload by default on this fixture, and not with the flag', () => {
    const diff = ['diff', '--raw', '-z', '--no-renames', base, '--'];
    expect(preloadThreadsRan([...PRELOAD, ...diff])).toBe(true);
    expect(preloadThreadsRan([...ONE_THREAD, ...diff])).toBe(false);
  });

  it('reports byte-identical output to the preloaded diff, for all three working-tree diffs', () => {
    const { git, calls } = recordingGit();
    git.changedEntries(base);
    git.unstagedPaths(tracked());
    git.missingWorktreeFiles();
    const oneThread = calls.filter((args) => args[0] === '-c' && args[1] === ONE_THREAD[1]);
    expect(oneThread).toHaveLength(3);
    for (const args of oneThread) {
      const preloaded = [...PRELOAD, ...args.slice(2)];
      // Alternate the order: a diff may refresh the index's stat data, and neither run may
      // depend on which ran first.
      const outputs = [args, preloaded, preloaded, args].map((a) => runGit(a));
      for (const out of outputs) expect(out.status).toBe(0);
      expect(outputs[0]!.stdout.length).toBeGreaterThan(0);
      for (const out of outputs.slice(1)) expect(out.stdout.equals(outputs[0]!.stdout)).toBe(true);
    }
  });

  it('still reports committed and uncommitted changes against the base', () => {
    const { git } = recordingGit();
    expect(
      git
        .changedEntries(base)
        .map((e) => e.path)
        .toSorted(),
    ).toEqual([
      'added/committed.ts',
      'added/staged.ts',
      'moved/f6.ts',
      'pkg-1/f1.ts',
      'pkg-10/f10.ts',
      'pkg-2/f2.ts',
      'pkg-3/f3.ts',
      'pkg-5/f5.ts',
      'pkg-9/f9.ts',
    ]);
    expect([...git.unstagedPaths(tracked())].toSorted()).toEqual([
      'pkg-1/f1.ts',
      'pkg-10/f10.ts',
      'pkg-11/f11.ts',
      'pkg-9/f9.ts',
    ]);
  });

  // Failure class: limiting the unstaged check to the staged paths changes its answer for them.
  it('answers for the given paths exactly as the whole-tree diff does', () => {
    const { git } = recordingGit();
    const all = git.unstagedPaths(tracked());
    const subsets = [
      ['pkg-1/f1.ts', 'pkg-2/f2.ts', 'pkg-11/f11.ts', 'pkg-12/f12.ts', 'added/staged.ts'],
      ['pkg-10/f10.ts'],
      tracked().filter((_, i) => i % 7 === 0),
    ];
    for (const subset of subsets) {
      const expected = subset.filter((file) => all.has(file)).toSorted();
      expect([...git.unstagedPaths(subset)].toSorted()).toEqual(expected);
    }
    // Literal: `pkg-1/*` is a file name, not a glob over pkg-1's unstaged f1.ts.
    expect(git.unstagedPaths(['pkg-1/*', 'pkg-1/f*.ts'])).toEqual(new Set());
  });
});

/** Real git through the plugin's process seam, in the caller's environment. */
const realGit: ProcessRunner = (bin, args, { cwd, input }) => {
  const result = spawnSync(bin, args, { cwd, input });
  return {
    status: result.status,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr ?? Buffer.alloc(0),
    error: result.error,
  };
};

// Failure class: the changed scope reads a file's blob at the merge base. In a partial clone that
// blob may be missing, and git before 2.53.0 can crash fetching it (git commit 56d388e6ad9e, "diff:
// avoid segfault with freed entries"). The scope must still give porcelain `git diff <base>`'s
// answer, without reading a blob or writing the index.
describe('changed files without reading a blob (real git)', () => {
  const BASE: Readonly<Record<string, string>> = {
    '.gitattributes': 'crlf.ts text eol=crlf\n',
    'crlf.ts': 'export const crlf = 1;\r\n',
    'edited.ts': 'export const edited = 1;\n',
    'mode.ts': 'export const mode = 1;\n',
    'reverted.ts': 'export const reverted = 1;\n',
    'same.ts': 'export const same = 1;\n',
    'touched-edited.ts': 'export const touchedEdited = 1;\n',
    'worktree.ts': 'export const worktree = 1;\n',
  };
  /**
   * Left out: same.ts, crlf.ts and .gitattributes changed only their stat data, and reverted.ts
   * is back to its base content. crlf.ts matches its blob only after end-of-line conversion.
   */
  const CHANGED = [
    'added.ts',
    'edited.ts',
    'intent.ts',
    'mode.ts',
    'touched-edited.ts',
    'worktree.ts',
  ];
  const dirs: string[] = [];
  let restoreConfig: () => void;

  beforeAll(() => {
    restoreConfig = isolateGitConfig();
  });

  afterAll(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    restoreConfig();
  });

  /** A base commit and a branch commit on top. Returns the base. */
  const commitHistory = (repo: TestRepo): string => {
    for (const [file, content] of Object.entries(BASE)) repo.write(file, content);
    repo.commitAll('base');
    const base = repo.git('rev-parse', 'HEAD').trim();
    repo.write('edited.ts', 'export const edited = 2;\n');
    repo.write('touched-edited.ts', 'export const touchedEdited = 2;\n');
    repo.write('reverted.ts', 'export const reverted = 2;\n');
    repo.write('added.ts', 'export const added = 1;\n');
    repo.commitAll('branch');
    return base;
  };

  /**
   * Uncommitted: one edit, one file put back to its base content, one mode change, one
   * intent-to-add file, and new stat data on every tracked file, as a checkout or a build that
   * rewrites files unchanged leaves them.
   */
  const dirtyWorktree = (repo: TestRepo): void => {
    repo.write('worktree.ts', 'export const worktree = 2;\n');
    repo.write('reverted.ts', BASE['reverted.ts']!);
    fs.chmodSync(path.join(repo.root, 'mode.ts'), 0o755);
    repo.write('intent.ts', 'export const intent = 1;\n');
    repo.git('add', '-N', 'intent.ts');
    const later = new Date(Date.now() + 60_000);
    for (const file of repo
      .git('ls-files', '-z')
      .split('\0')
      .filter((f) => f.length > 0)) {
      fs.utimesSync(path.join(repo.root, file), later, later);
    }
  };

  const changed = (repo: TestRepo, base: string): string[] =>
    new Git(realGit, repo.root)
      .changedEntries(base)
      .map((entry) => entry.path)
      .toSorted();

  const porcelain = (repo: TestRepo, base: string): ProcessResult =>
    realGit(
      'git',
      ['diff', '--name-only', '-z', '--relative', '--no-renames', '--diff-filter=AM', base, '--'],
      { cwd: repo.root },
    );

  it('reports what porcelain git diff reports, and leaves the index as it was', () => {
    const repo = TestRepo.init();
    dirs.push(repo.root);
    const base = commitHistory(repo);
    dirtyWorktree(repo);
    const indexFile = path.join(repo.root, '.git', 'index');
    const index = fs.readFileSync(indexFile);

    expect(changed(repo, base)).toEqual(CHANGED);
    // Porcelain rewrites the index when it drops a stat-only change. A check must not.
    expect(fs.readFileSync(indexFile).equals(index)).toBe(true);

    // Last, because it rewrites the index: porcelain's own answer on the same tree.
    const out = porcelain(repo, base);
    expect(out.status).toBe(0);
    expect(
      out.stdout
        .toString('utf8')
        .split('\0')
        .filter((f) => f.length > 0)
        .toSorted(),
    ).toEqual(CHANGED);
  });

  it('needs no blob from the promisor remote of a partial clone', () => {
    const server = TestRepo.init();
    const gone = `${server.root}-gone`;
    dirs.push(server.root, gone);
    const base = commitHistory(server);
    server.git('config', 'uploadpack.allowFilter', 'true');
    server.git('config', 'uploadpack.allowAnySHA1InWant', 'true');
    const parent = realTmpDir('rush-oxfmt-partial-');
    dirs.push(parent);
    const client = new TestRepo(path.join(parent, 'client'));
    const clone = realGit(
      'git',
      ['clone', '-q', '--filter=blob:none', pathToFileURL(server.root).href, client.root],
      { cwd: parent },
    );
    expect(clone.status, clone.stderr.toString('utf8')).toBe(0);
    dirtyWorktree(client);
    // With the remote gone, a blob the clone lacks can no longer be fetched.
    fs.renameSync(server.root, gone);

    expect(changed(client, base)).toEqual(CHANGED);

    // The fixture's trip state: porcelain needs base blobs the clone lacks, the fetch that crashes
    // git before 2.53.0 (status === null on git 2.43.0) or fails naming the missing promisor remote.
    const out = porcelain(client, base);
    expect(out.status).not.toBe(0);
    if (out.status !== null) {
      expect(out.stderr.toString('utf8')).toMatch(/promisor remote/);
    }
  });

  it('drops modified tracked paths replaced on disk by a directory or symlink, and lists them in missingWorktreeFiles', () => {
    const repo = TestRepo.init();
    dirs.push(repo.root);
    const base = commitHistory(repo);
    dirtyWorktree(repo);
    fs.rmSync(path.join(repo.root, 'edited.ts'));
    fs.mkdirSync(path.join(repo.root, 'edited.ts'));
    fs.rmSync(path.join(repo.root, 'touched-edited.ts'));
    fs.symlinkSync('same.ts', path.join(repo.root, 'touched-edited.ts'));
    if (process.platform !== 'win32') {
      spawnSync('mkfifo', [path.join(repo.root, 'worktree.ts')]);
    }

    const git = new Git(realGit, repo.root);
    expect([...git.missingWorktreeFiles()].toSorted()).toEqual(
      expect.arrayContaining(['edited.ts', 'touched-edited.ts']),
    );
    const remaining = git
      .changedEntries(base)
      .map((entry) => entry.path)
      .toSorted();
    expect(remaining).not.toContain('edited.ts');
    expect(remaining).not.toContain('touched-edited.ts');
  });
});
