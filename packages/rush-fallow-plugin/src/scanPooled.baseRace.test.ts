import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { run as runFallow } from './cliMain.js';
import { findRushRepo } from './rushRepo.js';
import { runProcessAsync, scanPooled, type AsyncProcessRunner } from './scan.js';
import type { RushRepo } from './types.js';
import { realTmpDir } from './testing/realTmpDir.js';

/**
 * Two pooled `--base` passes over one repository each build a base snapshot
 * with `git worktree add`. That command reads every entry under
 * `.git/worktrees/`, and another `git worktree add` leaves its entry with an
 * empty `commondir` for a moment while it registers. A reader that lands in
 * that moment exits 128 (`failed to read …/commondir`), and fallow then
 * reports "could not create a temporary worktree". On a fast machine the
 * moment is too short to hit; CI hit it.
 *
 * The `git` test double below keeps that moment open. The first `worktree add`
 * of a project pass writes the half-registered entry, waits, removes the entry,
 * and only then runs the real command. The other project pass runs at the same
 * time. fallow 3.55.0 and later serialize snapshot registration in one
 * repository, so the second pass waits for the first and the scan completes.
 * fallow 3.54.0 does not, so the second pass reads the open entry and the scan
 * fails.
 */

const PROJECTS = 2;
let tmp: string;
let root: string;
let repo: RushRepo;
let state: string;
let shimDir: string;
let realGit: string;
const savedEnv = {
  PATH: process.env.PATH,
  RACE_STATE: process.env.RACE_STATE,
  RACE_REAL_GIT: process.env.RACE_REAL_GIT,
};

function git(cwd: string, args: string[]): string {
  const result = spawnSync(
    realGit,
    [
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=race',
      '-c',
      'commit.gpgsign=false',
      '-c',
      `core.hooksPath=${path.join(tmp, 'no-hooks')}`,
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function write(file: string, content: string | Record<string, unknown>): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
  );
}

/** The `git` found on PATH before the double is put in front of it. */
function findRealGit(): string {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, 'git');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  throw new Error('no git on PATH');
}

/**
 * The `git` double. The first `worktree add` after the root pass has returned
 * (the `armed` marker) takes the hold: it writes the half-registered entry,
 * marks it `planted`, and keeps it open until another process's `worktree
 * add` has run against it (then 2 s more, for fallow's fallback attempt), or
 * for 5 s when none comes (fallow 3.55.0 and later keep that process waiting
 * on its own lock). Then it removes the entry, marks `released`, and runs the real
 * command. A `worktree add` that loses the hold waits until the entry is in
 * place, so it cannot slip in ahead of it. Every call appends
 * `<fallow pid> <worktree add?> <phase>` to `calls`; the phase is `unarmed`,
 * `armed`, `hold` (entry open) or `released`.
 */
const SHIM = `#!/bin/sh
state=$RACE_STATE
real=$RACE_REAL_GIT
add=no
prev=
for arg in "$@"; do
  if [ "$prev" = worktree ] && [ "$arg" = add ]; then add=yes; fi
  prev=$arg
done
phase() {
  if [ -e "$state/released" ]; then echo released
  elif [ -e "$state/planted" ]; then echo hold
  elif [ -e "$state/armed" ]; then echo armed
  else echo unarmed
  fi
}
if [ "$add" = yes ] && [ -e "$state/armed" ] && [ ! -e "$state/released" ]; then
  if mkdir "$state/hold" 2>/dev/null; then
    echo "$PPID" > "$state/holder"
    common=$("$real" rev-parse --path-format=absolute --git-common-dir)
    admin="$common/worktrees/race-half-registered"
    mkdir -p "$admin" "$state/half"
    echo "gitdir: $admin" > "$state/half/.git"
    echo "$state/half/.git" > "$admin/gitdir"
    echo 0000000000000000000000000000000000000000 > "$admin/HEAD"
    : > "$admin/commondir"
    : > "$state/planted"
    echo "$PPID yes holder" >> "$state/calls"
    i=0
    while [ $i -lt 50 ]; do
      if grep -v "^$PPID " "$state/calls" | grep " yes hold$" > /dev/null; then
        sleep 2
        break
      fi
      sleep 0.1
      i=$((i + 1))
    done
    rm -rf "$admin" "$state/half"
    : > "$state/released"
    exec "$real" "$@"
  fi
  i=0
  while [ ! -e "$state/planted" ] && [ ! -e "$state/released" ] && [ $i -lt 200 ]; do
    sleep 0.05
    i=$((i + 1))
  done
fi
echo "$PPID $add $(phase)" >> "$state/calls"
exec "$real" "$@"
`;

interface Call {
  pid: string;
  add: boolean;
  phase: 'unarmed' | 'armed' | 'hold' | 'released' | 'holder';
}

function calls(): Call[] {
  return fs
    .readFileSync(path.join(state, 'calls'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [pid, add, phase] = line.split(' ');
      return { pid: pid!, add: add === 'yes', phase: phase as Call['phase'] };
    });
}

beforeAll(() => {
  realGit = findRealGit();
  // The physical path: git and fallow report it, so expectations match.
  tmp = realTmpDir('fallow-base-race-');
  fs.mkdirSync(path.join(tmp, 'no-hooks'));
  root = path.join(tmp, 'repo');
  fs.mkdirSync(root);
  const projects = Array.from({ length: PROJECTS }, (_, i) => ({
    packageName: `p${i}`,
    projectFolder: `projects/p${i}`,
  }));
  write('rush.json', { rushVersion: '5.177.2', pnpmVersion: '11.11.0', projects });
  for (let i = 0; i < PROJECTS; i++) {
    write(`projects/p${i}/package.json`, {
      name: `p${i}`,
      version: '1.0.0',
      private: true,
      type: 'module',
      main: 'src/index.js',
      dependencies: { ms: '2.1.3' },
    });
    write(
      `projects/p${i}/src/index.js`,
      `import ms from 'ms';\nexport function used${i}() {\n  return ms('1s');\n}\n`,
    );
  }
  git(root, ['init', '-q']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'base']);
  // The second commit gives each project pass one introduced finding.
  for (let i = 0; i < PROJECTS; i++) {
    const manifest = path.join(root, `projects/p${i}/package.json`);
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')) as {
      dependencies: Record<string, string>;
    };
    pkg.dependencies[`added-${i}`] = '1.0.0';
    write(`projects/p${i}/package.json`, pkg);
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'add a dependency to each project']);
  repo = findRushRepo(root);

  shimDir = path.join(tmp, 'bin');
  fs.mkdirSync(shimDir);
  fs.writeFileSync(path.join(shimDir, 'git'), SHIM, { mode: 0o755 });
});

beforeEach(() => {
  state = fs.mkdtempSync(path.join(tmp, 'state-'));
  fs.writeFileSync(path.join(state, 'calls'), '');
  process.env.RACE_STATE = state;
  process.env.RACE_REAL_GIT = realGit;
  process.env.PATH = `${shimDir}${path.delimiter}${savedEnv.PATH ?? ''}`;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The real runner, which arms the double once the root pass (the root's
 * audit, after its config lookups) has returned, so the hold falls on the
 * project passes, which run together. */
const armingExec: AsyncProcessRunner = async (command, args, cwd, timeoutMs) => {
  const result = await runProcessAsync(command, args, cwd, timeoutMs);
  if (cwd === repo.rushJsonFolder && args.includes('audit')) {
    fs.writeFileSync(path.join(state, 'armed'), '');
  }
  return result;
};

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

/**
 * How long one fallow run may take here before the scan kills it and fails with
 * FALLOW_RUSH_TIMEOUT, which names the run. The hold above keeps a run waiting for at most a few
 * seconds; the bound sits well inside each test's budget, so a stall fails with that name rather
 * than as a bare vitest timeout.
 */
const PASS_TIMEOUT_S = 40;

describe.skipIf(process.platform === 'win32')(
  'pooled --base passes that register base snapshots at the same time (real fallow)',
  () => {
    it('both passes complete: the second registers after the first, not during', async () => {
      const rollup = await scanPooled(
        repo,
        { base: 'HEAD~1' },
        { concurrency: PROJECTS, exec: armingExec, passTimeoutMs: PASS_TIMEOUT_S * 1000 },
      );

      const details = rollup.projects
        .flatMap((p) => p.findings.map((f) => `${p.project} ${f.type} ${f.detail}`))
        .toSorted();
      expect(details).toEqual([
        expect.stringMatching(/^p0 unused-dependency .*added-0/),
        expect.stringMatching(/^p1 unused-dependency .*added-1/),
      ]);

      // The race was set up: the hold opened in a project pass, and the other
      // project pass was running while it was open.
      const holder = fs.readFileSync(path.join(state, 'holder'), 'utf8').trim();
      const log = calls();
      const other = log.filter((c) => c.pid !== holder && c.phase !== 'unarmed');
      expect(other.some((c) => c.phase === 'armed' || c.phase === 'hold')).toBe(true);
      // And it was serialized: the other pass registered only after the hold.
      const otherAdds = other.filter((c) => c.add).map((c) => c.phase);
      expect(otherAdds.length).toBeGreaterThan(0);
      expect(otherAdds.every((phase) => phase === 'released')).toBe(true);
    }, 60_000);

    it('a snapshot that cannot be built fails the run closed: nonzero, no report', async () => {
      // A half-registered entry that never completes, as a process killed
      // during `git worktree add` leaves behind: no base snapshot can be built.
      const admin = path.join(root, '.git', 'worktrees', 'stranded-half-registered');
      const pointer = path.join(tmp, 'stranded');
      fs.mkdirSync(admin, { recursive: true });
      fs.mkdirSync(pointer, { recursive: true });
      fs.writeFileSync(path.join(pointer, '.git'), `gitdir: ${admin}\n`);
      fs.writeFileSync(path.join(admin, 'gitdir'), `${path.join(pointer, '.git')}\n`);
      fs.writeFileSync(path.join(admin, 'HEAD'), `${'0'.repeat(40)}\n`);
      fs.writeFileSync(path.join(admin, 'commondir'), '');
      try {
        const out = fs.mkdtempSync(path.join(tmp, 'out-'));
        const stdout = captureWriter();
        const stderr = captureWriter();
        const status = await runFallow(
          ['--base', 'HEAD~1', '--pass-timeout', String(PASS_TIMEOUT_S), '--out', out],
          {
            invokedFolder: root,
            stdout: stdout.stream,
            stderr: stderr.stream,
          },
        );
        expect(status).not.toBe(0);
        expect(stderr.text()).toContain('could not create a temporary worktree');
        expect(fs.readdirSync(out)).toEqual([]);
      } finally {
        fs.rmSync(admin, { recursive: true, force: true });
        fs.rmSync(pointer, { recursive: true, force: true });
      }
    }, 60_000);
  },
);
