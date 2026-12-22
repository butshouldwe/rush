import fs from 'node:fs';
import path from 'node:path';
import { bench, describe } from 'vitest';
import { Git, parseRawDiff } from './git.js';
import { compileGlobs } from './glob.js';
import { Oxfmt } from './oxfmt.js';
import { runOxfmt } from './run.js';
import { realTmpDir } from './testing/realTmpDir.js';
import { ExitCode, RUSH_MANAGED_GLOBS, type ProcessResult, type ProcessRunner } from './types.js';

// Speed of the plugin's own work, sized like a large Rush monorepo: 40,000 tracked files, a
// 2,000-file branch diff, a 520-file staged pre-commit write (500 16 KiB .tsx files + 20 partial
// index blobs), and 25 exclude globs matched across 80,000 paths. Every child process (git, oxfmt)
// is a fake that answers from memory, so this measures only what runs inside the Rush process.
// Each workload is run once at collection and its result checked, so a change that turned one into
// a no-op fails here instead of reporting a fast benchmark.

const TRACKED = 40_000;
const CHANGED = 2_000;
const STAGED_CLEAN = 500;
const STAGED_PARTIAL = 20;
const STAGED_FILE_BYTES = 16 * 1024;
const GLOB_PATHS = 80_000;
const UNFORMATTED_EVERY = 10;
/** The path oxfmt's configuration preflight asks about (`Oxfmt.preflight`): it matches no file. */
const PREFLIGHT_PATH = '.rush-oxfmt-plugin-preflight.no-such-file.ts';

function repoPath(i: number): string {
  if (i % 100 === 0) return `common/config/rush/generated-${i}.json`; // Rush-managed: excluded
  if (i % 101 === 0) return `packages/pkg-${i % 400}/pnpm-lock.yaml`; // Rush-managed: excluded
  return `packages/pkg-${i % 400}/src/dir-${i % 7}/file-${i}.ts`;
}

const tracked = Array.from({ length: TRACKED }, (_, i) => repoPath(i));
const managed = tracked.filter(
  (p) => p.startsWith('common/config/') || p.endsWith('pnpm-lock.yaml'),
);
const changed = Array.from(
  { length: CHANGED },
  (_, i) => `packages/pkg-${i % 400}/src/changed-${i}.ts`,
);
const stagedWorktree = Array.from(
  { length: STAGED_CLEAN },
  (_, i) => `packages/pkg-${i % 400}/src/staged/Component${i}.tsx`,
);
const stagedPartial = Array.from(
  { length: STAGED_PARTIAL },
  (_, i) => `packages/pkg-${i % 400}/src/staged/Partial${i}.tsx`,
);
const allStaged = [...stagedWorktree, ...stagedPartial];

const CUSTOM_EXCLUDE_GLOBS: readonly string[] = [
  ...RUSH_MANAGED_GLOBS,
  '**/dist/**',
  '**/build/**',
  '**/coverage/**',
  '**/__snapshots__/**',
  '**/__generated__/**',
  '**/*.generated.ts',
  '**/*.min.js',
  '**/*.snap',
  'packages/*/temp/**',
  'packages/*/storybook-static/**',
  'packages/*/public/vendor/**',
  'tools/legacy-codegen/**',
  'docs/api-reference/**',
  '**/*.d.ts',
  '**/fixtures/**/*.json',
  '**/golden/**',
  '**/.next/**',
  '**/.astro/**',
  '**/out/**',
];

const globCorpus = Array.from({ length: GLOB_PATHS }, (_, i) => {
  if (i % 40 === 0) return `packages/pkg-${i % 400}/dist/index.js`;
  if (i % 45 === 0) return `packages/pkg-${i % 400}/src/__generated__/types-${i}.ts`;
  return repoPath(i);
});

const OID = 'a'.repeat(40);
const NEW_OID = 'b'.repeat(40);
const REWRITTEN_OID = 'c'.repeat(40);
const lsFiles = Buffer.from(tracked.map((p) => `100644 ${OID} 0\t${p}\0`).join(''));
const rawDiff = Buffer.from(
  changed.map((p) => `:100644 100644 ${OID} ${NEW_OID} M\0${p}\0`).join(''),
);
const stagedRawDiff = Buffer.from(
  allStaged.map((p) => `:100644 100644 ${OID} ${NEW_OID} M\0${p}\0`).join(''),
);
const unstagedPartialNul = Buffer.from(stagedPartial.map((p) => `${p}\0`).join(''));

const unformattedTsxA = Buffer.alloc(STAGED_FILE_BYTES, ' ');
unformattedTsxA.write('export const View = () => <div>alpha</div>;\n', 0, 'utf8');
const unformattedTsxB = Buffer.alloc(STAGED_FILE_BYTES, ' ');
unformattedTsxB.write('export const View = () => <div>bravo</div>;\n', 0, 'utf8');
const formattedIndexBlob = Buffer.alloc(STAGED_FILE_BYTES, ' ');
formattedIndexBlob.write('export const PartialView = () => <main />;\n', 0, 'utf8');

function ok(stdout: Buffer | string = ''): ProcessResult {
  return { status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
}

/** oxfmt --list-different that names every tenth file it is given. */
function listDifferent(args: readonly string[]): ProcessResult {
  const files = args.filter((arg) => !arg.startsWith('-')).slice(1); // [0] is the oxfmt bin
  const listed = files.filter((_, i) => i % UNFORMATTED_EVERY === 0);
  return {
    status: listed.length > 0 ? 1 : 0,
    stdout: Buffer.from(listed.join('\n')),
    stderr: Buffer.alloc(0),
  };
}

// Scratch repository holding tracked, changed, and 16 KiB staged .tsx files on disk.
const root = realTmpDir('rush-oxfmt-bench-');
const createdDirs = new Set<string>();
function ensureParent(relPath: string): string {
  const full = path.join(root, relPath);
  const dir = path.dirname(full);
  if (!createdDirs.has(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    createdDirs.add(dir);
  }
  return full;
}

const excluded = compileGlobs(RUSH_MANAGED_GLOBS);
for (const file of tracked) {
  if (excluded(file)) continue;
  fs.closeSync(fs.openSync(ensureParent(file), 'w'));
}
for (const file of changed) {
  fs.closeSync(fs.openSync(ensureParent(file), 'w'));
}
for (const file of stagedWorktree) {
  fs.writeFileSync(ensureParent(file), unformattedTsxA);
}
for (const file of stagedPartial) {
  fs.writeFileSync(ensureParent(file), unformattedTsxA);
}
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

let writeToggle = false;

/** Fake oxfmt --write: deterministic byte change on every tenth staged file so `changedOnDisk` fires. */
function writeInPlace(args: readonly string[]): ProcessResult {
  writeToggle = !writeToggle;
  const payload = writeToggle ? unformattedTsxB : unformattedTsxA;
  const files = args.filter((arg) => !arg.startsWith('-')).slice(1);
  for (let i = 0; i < files.length; i += UNFORMATTED_EVERY) {
    fs.writeFileSync(path.join(root, files[i]!), payload);
  }
  return ok();
}

const fakeExec: ProcessRunner = (bin, args) => {
  // A readable config makes the preflight a clean no-op, as with real oxfmt.
  if (bin !== 'git') {
    if (args[args.length - 1] === PREFLIGHT_PATH) return ok();
    if (args.includes('--stdin-filepath')) return ok(formattedIndexBlob);
    if (args.includes('--write')) return writeInPlace(args);
    return listDifferent(args);
  }
  if (args[0] === 'rev-parse') return ok('true\n');
  if (args[0] === 'merge-base') return ok(`${OID}\n`);
  if (args[0] === 'ls-files') return args.includes('--others') ? ok() : ok(lsFiles);
  if (args[0] === 'cat-file') return ok(unformattedTsxA);
  if (args[0] === 'hash-object') return ok(`${REWRITTEN_OID}\n`);
  if (args[0] === 'update-index') return ok();
  if (args.includes('add')) return ok();
  if (args.includes('--cached')) return ok(stagedRawDiff);
  if (args.includes('--name-only')) return ok(unstagedPartialNul);
  if (args.includes('diff') || args.includes('diff-index')) return ok(rawDiff);
  throw new Error(`unexpected process: ${bin} ${args.join(' ')}`);
};

const install = { bin: 'oxfmt-bin', version: 'bench' };
const quiet = { out: () => {}, err: () => {} };

const git = new Git(fakeExec, root);
const oxfmt = new Oxfmt(fakeExec, install, root, undefined);

function runChanged(): ExitCode {
  return runOxfmt({
    repoRoot: root,
    mode: 'check',
    scope: 'changed',
    base: 'origin/main',
    io: quiet,
    exec: fakeExec,
    oxfmt: install,
  });
}

function runAllCheck(): ExitCode {
  return runOxfmt({
    repoRoot: root,
    mode: 'check',
    scope: 'all',
    io: quiet,
    exec: fakeExec,
    oxfmt: install,
  });
}

function runStagedWrite(): ExitCode {
  return runOxfmt({
    repoRoot: root,
    mode: 'write',
    scope: 'staged',
    io: quiet,
    exec: fakeExec,
    oxfmt: install,
  });
}

function expectEqual(actual: unknown, expected: unknown, what: string): void {
  if (actual !== expected)
    throw new Error(`${what}: expected ${String(expected)}, got ${String(actual)}`);
}

expectEqual(CUSTOM_EXCLUDE_GLOBS.length, 25, 'exclude glob count');
expectEqual(parseRawDiff(rawDiff).length, CHANGED, 'raw diff entries');
expectEqual(git.allFiles().length, TRACKED, 'tracked files');
expectEqual(tracked.filter(excluded).length, managed.length, 'Rush-managed paths');
expectEqual(
  oxfmt.listDifferent(changed).unformatted.length,
  CHANGED / UNFORMATTED_EVERY,
  'unformatted files',
);
expectEqual(runChanged(), ExitCode.Unformatted, '--changed exit code');
expectEqual(runAllCheck(), ExitCode.Unformatted, '--all exit code');
expectEqual(runStagedWrite(), ExitCode.Ok, '--staged write exit code');

describe('scope', () => {
  bench(`parse a ${CHANGED}-entry raw diff`, () => {
    parseRawDiff(rawDiff);
  });

  bench(`list ${TRACKED} tracked files`, () => {
    git.allFiles();
  });

  bench(`drop Rush-managed paths from ${TRACKED}`, () => {
    tracked.filter((file) => !excluded(file));
  });

  bench(`compile and match ${CUSTOM_EXCLUDE_GLOBS.length} exclude globs across ${GLOB_PATHS} paths`, () => {
    const match = compileGlobs(CUSTOM_EXCLUDE_GLOBS);
    let kept = 0;
    for (const candidate of globCorpus) {
      if (!match(candidate)) kept += 1;
    }
    if (kept === 0) throw new Error('excluded every path');
  });
});

describe('check', () => {
  bench(`read oxfmt's report for ${CHANGED} files`, () => {
    oxfmt.listDifferent(changed);
  });

  bench(`--changed end to end, ${CHANGED} files`, () => {
    runChanged();
  });

  bench(`--all end to end, ${TRACKED} tracked files`, () => {
    runAllCheck();
  });
});

describe('write', () => {
  bench(`--staged write end to end, ${STAGED_CLEAN} staged .tsx files (16 KiB) + ${STAGED_PARTIAL} partial index blobs`, () => {
    runStagedWrite();
  });
});
