import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sleepMs } from './gitWorktree.js';
import { runTreeBounded, TERM_GRACE_MS } from './processTree.js';
import { runProcess } from './stages.js';
import { realTmpDir } from './testing/realTmpDir.js';

/** Whether `pid` names a process that is still running. A zombie (stopped, not yet reaped by its
 * new parent) has stopped running, so it counts as gone. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  const stat = state.stdout.trim();
  return stat !== '' && !stat.startsWith('Z');
}

/** Wait up to `ms` for `pid` to stop running, and say whether it still runs. */
function stillRunningAfter(pid: number, ms: number): boolean {
  const deadline = Date.now() + ms;
  while (isRunning(pid)) {
    if (Date.now() >= deadline) return true;
    sleepMs(50);
  }
  return false;
}

let tmp: string;
let stateDir: string;
let stall: string;
beforeEach(() => {
  tmp = realTmpDir('worktree-tree-');
  stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir);
  // A grandchild of the run. It writes its pid to `pid`, then waits until `release` appears, the
  // state directory is removed, or 30 s pass. With `term` it records a SIGTERM in `termed` and
  // exits; with `ignore` it ignores SIGTERM, so only SIGKILL stops it.
  stall = path.join(tmp, 'stall.sh');
  fs.writeFileSync(
    stall,
    `#!/bin/sh
if [ "$2" = ignore ]; then
  trap '' TERM
else
  trap 'echo term > "$1/termed"; exit 0' TERM
fi
echo "$$" > "$1/pid"
n=0
while [ -d "$1" ] && [ ! -e "$1/release" ] && [ "$n" -lt 300 ]; do
  sleep 0.1 &
  wait $!
  n=$((n + 1))
done
exit 1
`,
    { mode: 0o755 },
  );
});
afterEach(() => {
  fs.writeFileSync(path.join(stateDir, 'release'), '');
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Run `sh -c`, which starts the stalling grandchild and waits for it, under a deadline. */
function runStalled(mode: 'term' | 'ignore', timeoutMs: number) {
  const started = Date.now();
  const result = runProcess('sh', ['-c', '"$0" "$1" "$2" & wait', stall, stateDir, mode], tmp, {
    timeoutMs,
  });
  const elapsedMs = Date.now() - started;
  const pidFile = path.join(stateDir, 'pid');
  const grandchild = fs.existsSync(pidFile)
    ? Number(fs.readFileSync(pidFile, 'utf8').trim())
    : undefined;
  return { result, elapsedMs, grandchild };
}

describe.skipIf(process.platform === 'win32')('runProcess with a deadline', () => {
  it('stops the process it started together with the run, SIGTERM first', () => {
    const { result, elapsedMs, grandchild } = runStalled('term', 500);

    expect(grandchild, 'the run never started its grandchild').toBeDefined();
    expect(
      stillRunningAfter(grandchild!, 1000),
      `the grandchild (pid ${grandchild}) outlived the timed-out run`,
    ).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'termed')), 'the grandchild got no SIGTERM').toBe(
      true,
    );
    expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(result.status).toBeNull();
    expect(elapsedMs).toBeLessThan(500 + TERM_GRACE_MS);
  });

  it('kills, once the grace period ends, a process that ignores SIGTERM', () => {
    const { result, elapsedMs, grandchild } = runStalled('ignore', 500);

    expect(grandchild, 'the run never started its grandchild').toBeDefined();
    expect(
      stillRunningAfter(grandchild!, 1000),
      `the grandchild (pid ${grandchild}) outlived the timed-out run`,
    ).toBe(false);
    expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(elapsedMs).toBeGreaterThanOrEqual(500 + TERM_GRACE_MS);
    expect(elapsedMs).toBeLessThan(500 + TERM_GRACE_MS + 5000);
  });

  it('returns the status and output of a run that ends in time, with its environment', () => {
    const result = runProcess('sh', ['-c', 'echo "out $GREETING"; echo err >&2; exit 3'], tmp, {
      timeoutMs: 10_000,
      env: { GREETING: 'hello' },
    });

    expect(result).toEqual({ status: 3, stdout: 'out hello\n', stderr: 'err\n' });
  });

  it('reports a binary that cannot start as its spawn error', () => {
    const result = runProcess('worktree-rush-no-such-binary', [], tmp, { timeoutMs: 10_000 });

    expect(result.status).toBeNull();
    expect(result.error).toMatchObject({ code: 'ENOENT' });
  });

  it('stops a run whose output passes the buffer limit (ENOBUFS)', () => {
    const result = runTreeBounded({
      bin: 'sh',
      args: ['-c', 'while :; do echo yyyyyyyyyyyyyyyy; done'],
      cwd: tmp,
      env: { ...process.env },
      timeoutMs: 10_000,
      graceMs: TERM_GRACE_MS,
      maxBuffer: 4096,
    });

    expect(result?.errorCode).toBe('ENOBUFS');
    expect(result?.stdout.length).toBeLessThanOrEqual(4096);
  });

  it('writes the output of a bounded run to a descriptor, in order, and captures none', () => {
    const file = path.join(tmp, 'out.log');
    const fd = fs.openSync(file, 'w');
    let result;
    try {
      result = runProcess('sh', ['-c', 'echo one; echo two >&2; echo three'], tmp, {
        timeoutMs: 10_000,
        outputFd: fd,
      });
    } finally {
      fs.closeSync(fd);
    }
    expect(result).toEqual({ status: 0, stdout: '', stderr: '' });
    expect(fs.readFileSync(file, 'utf8')).toBe('one\ntwo\nthree\n');
  });

  it('a run stopped at its deadline leaves what it wrote before it was stopped', () => {
    const file = path.join(tmp, 'out.log');
    const fd = fs.openSync(file, 'w');
    let result;
    try {
      result = runProcess('sh', ['-c', 'echo before the stall; sleep 30'], tmp, {
        timeoutMs: 500,
        outputFd: fd,
      });
    } finally {
      fs.closeSync(fd);
    }
    expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(fs.readFileSync(file, 'utf8')).toBe('before the stall\n');
  });
});

describe('runProcess without a deadline', () => {
  it('writes the output to a descriptor when given one, on every platform', () => {
    const file = path.join(tmp, 'out.log');
    const fd = fs.openSync(file, 'w');
    let result;
    try {
      result = runProcess(process.execPath, ['-e', "console.log('a'); console.error('b')"], tmp, {
        outputFd: fd,
      });
    } finally {
      fs.closeSync(fd);
    }
    expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(fs.readFileSync(file, 'utf8')).toBe('a\nb\n');
  });
});
