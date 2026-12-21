import fs from 'node:fs';
import path from 'node:path';
import { bench, describe } from 'vitest';
import { Git, parseRawDiff } from './git.js';
import { compileGlobs } from './glob.js';
import { Oxfmt } from './oxfmt.js';
import { runOxfmt } from './run.js';
import { realTmpDir } from './testing/realTmpDir.js';
import { ExitCode, RUSH_MANAGED_GLOBS, type ProcessResult, type ProcessRunner } from './types.js';

// Speed of the plugin's own work, sized like a large Rush monorepo: 40,000 tracked files and a
// 2,000-file change. Every child process (git, oxfmt) is a fake that answers from memory, so this
// measures only what runs inside the Rush process. The time git and oxfmt take is theirs, and
// CodSpeed's simulation mode does not count subprocesses unless asked to. Speed is reported,
// never enforced. Each workload is run once at collection and its result checked, so a change
// that turned one into a no-op fails here instead of reporting a fast benchmark.

const TRACKED = 40_000;
const CHANGED = 2_000;
const STAGED = 500;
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
const staged = Array.from(
  { length: STAGED },
  (_, i) => `packages/pkg-${i % 50}/src/staged-${i}.tsx`,
);

const OID = 'a'.repeat(40);
const lsFiles = Buffer.from(tracked.map((p) => `100644 ${OID} 0\t${p}\0`).join(''));
const rawDiff = Buffer.from(
  changed.map((p) => `:100644 100644 ${OID} ${'b'.repeat(40)} M\0${p}\0`).join(''),
);
const stagedDiff = Buffer.from(
  staged.map((p) => `:100644 100644 ${OID} ${OID} M\0${p}\0`).join(''),
);
const stagedDirtyAfterWrite = Buffer.from(
  staged
    .filter((_, i) => i % UNFORMATTED_EVERY === 0)
    .map((p) => `${p}\0`)
    .join(''),
);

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

let oxfmtSpawns = 0;
let stagedWriteRan = false;
const fakeExec: ProcessRunner = (bin, args) => {
  if (bin !== 'git') {
    oxfmtSpawns++;
    if (args.includes('--write')) {
      stagedWriteRan = true;
      return ok();
    }
    return args[args.length - 1] === PREFLIGHT_PATH ? ok() : listDifferent(args);
  }
  if (args[0] === 'rev-parse') return ok('true\n');
  if (args[0] === 'merge-base') return ok(`${OID}\n`);
  if (args[0] === 'ls-files') return args.includes('--others') ? ok() : ok(lsFiles);
  if (args.includes('diff-files')) return ok();
  if (args.includes('--cached')) return ok(stagedDiff);
  if (args.includes('--name-only')) return stagedWriteRan ? ok(stagedDirtyAfterWrite) : ok();
  if (args.includes('add')) return ok();
  if (args.includes('diff') || args.includes('diff-index')) return ok(rawDiff);
  throw new Error(`unexpected process: ${bin} ${args.join(' ')}`);
};

const install = { bin: 'oxfmt-bin', version: 'bench' };
const quiet = { out: () => {}, err: () => {} };

// The end-to-end run checks that each changed file exists, so they do, empty, in a scratch repo.
const root = realTmpDir('rush-oxfmt-bench-');
for (const file of changed) {
  fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), '');
}
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const excluded = compileGlobs(RUSH_MANAGED_GLOBS);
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

function runAll(): ExitCode {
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
  stagedWriteRan = false;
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

expectEqual(parseRawDiff(rawDiff).length, CHANGED, 'raw diff entries');
expectEqual(git.allFiles().length, TRACKED, 'tracked files');
expectEqual(tracked.filter(excluded).length, managed.length, 'Rush-managed paths');
expectEqual(
  oxfmt.listDifferent(changed).unformatted.length,
  CHANGED / UNFORMATTED_EVERY,
  'unformatted files',
);
oxfmtSpawns = 0;
expectEqual(runChanged(), ExitCode.Unformatted, '--changed exit code');
expectEqual(oxfmtSpawns, 1, '--changed oxfmt spawns (no eager preflight)');
expectEqual(runAll(), ExitCode.Unformatted, '--all exit code');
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
});

describe('check', () => {
  bench(`read oxfmt's report for ${CHANGED} files`, () => {
    oxfmt.listDifferent(changed);
  });

  bench(`--changed end to end, ${CHANGED} files`, () => {
    runChanged();
  });

  bench(`--all end to end, ${TRACKED} tracked files`, () => {
    runAll();
  });
});

describe('write', () => {
  bench(`--staged write end to end, ${STAGED} staged files`, () => {
    runStagedWrite();
  });
});
