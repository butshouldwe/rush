import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { argBudget, chunkArgs } from './chunk.js';
import { Git, parseRawDiff } from './git.js';
import { compileGlobs, globToRegExp } from './glob.js';
import { Oxfmt } from './oxfmt.js';
import { realTmpDir } from './testing/realTmpDir.js';
import { RUSH_MANAGED_GLOBS, type ProcessRunner } from './types.js';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function scratchRepo(regularFiles: readonly string[]): string {
  const dir = realTmpDir('rush-oxfmt-unit-');
  tmpDirs.push(dir);
  for (const file of regularFiles) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '');
  }
  return dir;
}

describe('globToRegExp', () => {
  const cases: Array<[string, string, boolean]> = [
    ['common/config/**', 'common/config', true],
    ['common/config/**', 'common/config/rush/command-line.json', true],
    ['common/config/**', 'common/configs/x.json', false],
    ['**/pnpm-lock.yaml', 'pnpm-lock.yaml', true],
    ['**/pnpm-lock.yaml', 'common/autoinstallers/x/pnpm-lock.yaml', true],
    ['**/pnpm-lock.yaml', 'pnpm-lock.yaml.bak', false],
    ['a/**/b.ts', 'a/b.ts', true],
    ['a/**/b.ts', 'a/x/y/b.ts', true],
    ['a/**/b.ts', 'ab.ts', false],
    ['src/*.ts', 'src/a.ts', true],
    ['src/*.ts', 'src/deep/a.ts', false],
    ['src/?.ts', 'src/a.ts', true],
    ['src/?.ts', 'src/ab.ts', false],
    ['**', 'anything/at/all', true],
    ['./docs/**', 'docs/a.md', true],
    ['x+(y).ts', 'x+(y).ts', true],
    ['x+(y).ts', 'xx(y).ts', false],
  ];
  it.each(cases)('%s vs %s → %s', (glob, file, expected) => {
    expect(globToRegExp(glob).test(file)).toBe(expected);
  });

  it('matches any of several globs', () => {
    const excluded = compileGlobs(['a/**', 'b/*.ts']);
    expect(['a/x', 'b/y.ts', 'c/z.ts'].map(excluded)).toEqual([true, true, false]);
  });

  it('matches nothing when given no globs', () => {
    expect(compileGlobs([])('a/b.ts')).toBe(false);
  });

  it("answers as each glob's regular expression does", () => {
    // compileGlobs joins the globs into one regular expression. For every path here, each glob
    // alone and all of them together must answer as the globs' own expressions do.
    const globs = [
      ...cases.map(([glob]) => glob),
      ...RUSH_MANAGED_GLOBS,
      'README.md',
      'docs/',
      'a\\b/*.md',
      '/abs/*',
      '**/x/**',
      'a**b',
      'ab*b',
      '?',
      '*',
      'x/?/y',
    ];
    const files = [
      ...cases.map(([, file]) => file),
      '',
      'a',
      'ab',
      'abb',
      'a/b',
      'a/b/c.md',
      'b',
      'x',
      'x/y',
      'x/a/y',
      'docs',
      'docs/',
      'docs/a.md',
      'README.md',
      'abs/x',
      '/abs/x',
      'common/autoinstallers/rush-plugins/x',
      'common/autoinstallers/a/rush-plugins',
      'common/autoinstallers/a/rush-plugins/b/command-line.json',
      'common/autoinstallers/a/package.json',
      'common/autoinstallers/a/b/rush-plugins/x',
    ];
    for (const glob of globs) {
      const pattern = globToRegExp(glob);
      const matches = compileGlobs([glob]);
      for (const file of files) {
        expect([glob, file, matches(file)]).toEqual([glob, file, pattern.test(file)]);
      }
    }
    const all = compileGlobs(globs);
    for (const file of files) {
      const expected = globs.some((glob) => globToRegExp(glob).test(file));
      expect([file, all(file)]).toEqual([file, expected]);
    }
  });
});

describe('chunkArgs', () => {
  it('keeps every argument, in order, within the budget', () => {
    const args = Array.from({ length: 1000 }, (_, i) => `packages/p${i}/src/file-${i}.ts`);
    const chunks = chunkArgs(args, 2000);
    expect(chunks.flat()).toEqual(args);
    for (const chunk of chunks) {
      expect(chunk.reduce((sum, arg) => sum + arg.length + 3, 0)).toBeLessThanOrEqual(2000);
    }
    expect(chunks.length).toBeGreaterThan(1);
  });

  it('gives an over-long single argument its own chunk instead of dropping it', () => {
    const long = 'x'.repeat(500);
    expect(chunkArgs(['a', long, 'b'], 100)).toEqual([['a'], [long], ['b']]);
  });

  it('returns no chunks for no arguments', () => {
    expect(chunkArgs([])).toEqual([]);
  });

  it('uses a smaller budget on Windows, whose command line is capped at 32,767 characters', () => {
    expect(argBudget('win32')).toBeLessThan(32_767);
    expect(argBudget('linux')).toBeGreaterThan(argBudget('win32'));
  });
});

describe('Oxfmt.write', () => {
  it('keeps the original paths from successful batches on either side of a failed batch', () => {
    // Force a separate middle batch without touching the filesystem.
    const failed = 'x'.repeat(argBudget());
    const exec: ProcessRunner = (_bin, args) => ({
      status: args.includes(failed) ? null : 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });
    const oxfmt = new Oxfmt(exec, { bin: 'oxfmt', version: 'test' }, '.', undefined);
    const { written, failures } = oxfmt.write(['before.ts', failed, '-after.ts']);
    expect(failures.map((failure) => failure.status)).toEqual([null]);
    expect(written).toEqual(['before.ts', '-after.ts']);
  });
});

const record = (oldMode: string, newMode: string, status: string, file: string) =>
  `:${oldMode} ${newMode} ${'a'.repeat(40)} ${'b'.repeat(40)} ${status}\0${file}\0`;

describe('parseRawDiff', () => {
  it('keeps regular files and drops symlinks and submodules', () => {
    const raw = Buffer.from(
      record('000000', '100644', 'A', 'src/a.ts') +
        record('100644', '100755', 'M', 'bin/run.js') +
        record('000000', '120000', 'A', 'link.ts') +
        record('000000', '160000', 'A', 'vendor/sub'),
    );
    expect(parseRawDiff(raw)).toEqual([
      { path: 'src/a.ts', mode: '100644', oid: 'b'.repeat(40) },
      { path: 'bin/run.js', mode: '100755', oid: 'b'.repeat(40) },
    ]);
  });

  it('keeps paths byte for byte, including spaces, tabs, quotes and newlines', () => {
    const odd = 'dir with space/tab\there "q" \'s\'\nline.ts';
    expect(parseRawDiff(Buffer.from(record('000000', '100644', 'A', odd)))[0]?.path).toBe(odd);
  });

  it('returns nothing for empty output', () => {
    expect(parseRawDiff(Buffer.alloc(0))).toEqual([]);
  });
});

const fails: ProcessRunner = () => ({
  status: 128,
  stdout: Buffer.alloc(0),
  stderr: Buffer.from('fatal: bad revision'),
});

describe('Git', () => {
  // Failure class: a config prefix before the subcommand makes the error name `-c` instead of
  // the command that failed.
  it('names the subcommand when a working-tree diff fails', () => {
    expect(() => new Git(fails, '/repo').changedEntries('abc')).toThrow(
      'git diff-index failed (exit 128): fatal: bad revision',
    );
    expect(() => new Git(fails, '/repo').unstagedPaths(['a.ts'])).toThrow(
      'git diff failed (exit 128)',
    );
    expect(() => new Git(fails, '/repo').missingWorktreeFiles()).toThrow(
      'git diff-files failed (exit 128)',
    );
    expect(() => new Git(fails, '/repo').add(['a.ts'])).toThrow('git add failed (exit 128)');
  });

  it('runs the working-tree diffs on one stat thread, and the index-only diff without it', () => {
    const calls: (readonly string[])[] = [];
    const ok: ProcessRunner = (_bin, args) => {
      calls.push(args);
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };
    const git = new Git(ok, '/repo');
    git.changedEntries('abc');
    git.unstagedPaths(['a.ts']);
    git.missingWorktreeFiles();
    git.stagedEntries();
    expect(calls.map((args) => args.slice(0, 3))).toEqual([
      ['-c', 'core.preloadIndex=false', 'diff-index'],
      ['-c', 'core.preloadIndex=false', '--literal-pathspecs'],
      ['-c', 'core.preloadIndex=false', 'diff-files'],
      ['diff', '--cached', '--raw'],
    ]);
  });

  // Failure class: a stat-only change reaches the changed scope, or a real change is dropped
  // because its bytes were never compared with the base.
  it('hashes only the same-mode modifications git did not hash, and drops those matching base', () => {
    const repo = scratchRepo(['same.ts', 'edited.ts']);
    const zero = '0'.repeat(40);
    const raw =
      `:100644 100644 ${'1'.repeat(40)} ${zero} M\0same.ts\0` +
      `:100644 100644 ${'2'.repeat(40)} ${zero} M\0edited.ts\0` +
      `:100644 100644 ${'3'.repeat(40)} ${'4'.repeat(40)} M\0committed.ts\0` +
      `:100644 100755 ${'5'.repeat(40)} ${zero} M\0mode.ts\0` +
      `:000000 100644 ${zero} ${zero} A\0intent.ts\0`;
    const calls: (readonly string[])[] = [];
    const runner: ProcessRunner = (_bin, args) => {
      calls.push(args);
      // hash-object: same.ts still matches its base blob, edited.ts does not.
      const stdout = args.includes('diff-index') ? raw : `${'1'.repeat(40)}\n${'9'.repeat(40)}\n`;
      return { status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
    };
    const entries = new Git(runner, repo).changedEntries('abc');
    expect(entries.map((entry) => entry.path)).toEqual([
      'edited.ts',
      'committed.ts',
      'mode.ts',
      'intent.ts',
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(['hash-object', '--', 'same.ts', 'edited.ts']);
  });

  // Failure class: an unhashed modification replaced on disk by a directory, FIFO or raced
  // deletion reaches `git hash-object` and aborts the command with exit 128.
  it('filters non-file unhashed entries before git hash-object, and skips hash-object when none remain', () => {
    const repo = scratchRepo(['edited.ts']);
    fs.mkdirSync(path.join(repo, 'now-a-dir.ts'));
    const zero = '0'.repeat(40);
    const raw =
      `:100644 100644 ${'1'.repeat(40)} ${zero} M\0now-a-dir.ts\0` +
      `:100644 100644 ${'2'.repeat(40)} ${zero} M\0missing.ts\0` +
      `:100644 100644 ${'3'.repeat(40)} ${zero} M\0edited.ts\0`;
    const calls: (readonly string[])[] = [];
    const runner: ProcessRunner = (_bin, args) => {
      calls.push(args);
      const stdout = args.includes('diff-index') ? raw : `${'9'.repeat(40)}\n`;
      return { status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
    };
    expect(new Git(runner, repo).changedEntries('abc').map((entry) => entry.path)).toEqual([
      'edited.ts',
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(['hash-object', '--', 'edited.ts']);

    const onlyNonFiles = scratchRepo([]);
    fs.mkdirSync(path.join(onlyNonFiles, 'dir.ts'));
    const noHashCalls: (readonly string[])[] = [];
    const noHashRunner: ProcessRunner = (_bin, args) => {
      noHashCalls.push(args);
      return {
        status: 0,
        stdout: Buffer.from(`:100644 100644 ${'1'.repeat(40)} ${zero} M\0dir.ts\0`),
        stderr: Buffer.alloc(0),
      };
    };
    expect(new Git(noHashRunner, onlyNonFiles).changedEntries('abc')).toEqual([]);
    expect(noHashCalls).toHaveLength(1);
  });

  it('refuses a hash-object answer that does not name every file', () => {
    const repo = scratchRepo(['a.ts', 'b.ts']);
    const zero = '0'.repeat(40);
    const runner: ProcessRunner = (_bin, args) => ({
      status: 0,
      stdout: Buffer.from(
        args.includes('diff-index')
          ? `:100644 100644 ${'1'.repeat(40)} ${zero} M\0a.ts\0` +
              `:100644 100644 ${'2'.repeat(40)} ${zero} M\0b.ts\0`
          : `${'1'.repeat(40)}\n`,
      ),
      stderr: Buffer.alloc(0),
    });
    expect(() => new Git(runner, repo).changedEntries('abc')).toThrow(
      'git hash-object returned 1 object id(s) for 2 file(s).',
    );
  });

  // Failure class: the staged path's unstaged check stats every tracked file to answer for a
  // handful, or a path such as `*.ts` widens into a glob.
  it('asks about the given paths only, as literal pathspecs, in budget-sized batches', () => {
    const calls: (readonly string[])[] = [];
    const ok: ProcessRunner = (_bin, args) => {
      calls.push(args);
      return { status: 0, stdout: Buffer.from('b.ts\0'), stderr: Buffer.alloc(0) };
    };
    const git = new Git(ok, '/repo');
    expect(git.unstagedPaths([])).toEqual(new Set());
    expect(calls).toHaveLength(0);
    const paths = Array.from({ length: 30_000 }, (_, i) => `packages/p${i}/src/file-${i}.ts`);
    expect(git.unstagedPaths(['*.ts', ...paths])).toEqual(new Set(['b.ts']));
    expect(calls.length).toBeGreaterThan(1);
    const asked: string[] = [];
    for (const args of calls) {
      expect(args.slice(0, 4)).toEqual([
        '-c',
        'core.preloadIndex=false',
        '--literal-pathspecs',
        'diff',
      ]);
      asked.push(...args.slice(args.indexOf('--') + 1));
    }
    expect(asked).toEqual(['*.ts', ...paths]);
  });
});
