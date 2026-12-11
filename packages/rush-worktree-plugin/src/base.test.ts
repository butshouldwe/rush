import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_BASE_POLICY, parseBaseSpec, resolveBase, type BasePolicy } from './base.js';
import { runProcess, type ProcessRunner, type RunOptions } from './stages.js';
import { realTmpDir } from './testing/realTmpDir.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .toString()
    .trim();
}

function commit(cwd: string, name: string, contents: string): string {
  fs.writeFileSync(path.join(cwd, name), contents);
  git(cwd, 'add', name);
  git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', name);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** Advance the remote's main from a second clone, so the source checkout's
 * origin/main goes stale exactly the way a busy upstream makes it stale. */
function advanceRemote(name: string): string {
  const oid = commit(writer, name, name);
  git(writer, 'push', '-q', 'origin', 'main');
  return oid;
}

interface Call {
  args: string[];
  options?: RunOptions;
}

/** Real git, with every call recorded and `fetch` optionally replaced. */
function recordingRunner(
  calls: Call[],
  fakeFetch?: (args: string[], options?: RunOptions) => ReturnType<ProcessRunner>,
): ProcessRunner {
  return (bin, args, cwd, options) => {
    calls.push({ args, ...(options === undefined ? {} : { options }) });
    if (bin === 'git' && args[0] === 'fetch' && fakeFetch) return fakeFetch(args, options);
    return runProcess(bin, args, cwd, options);
  };
}

const fetches = (calls: Call[]) => calls.filter((c) => c.args[0] === 'fetch');

const ALWAYS_FETCH: BasePolicy = { ...DEFAULT_BASE_POLICY, maxAgeMs: 0 };

let tmp: string;
let remote: string;
let writer: string;
let repo: string;
beforeEach(() => {
  tmp = realTmpDir('worktree-base-');
  remote = path.join(tmp, 'remote.git');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', remote);
  writer = path.join(tmp, 'writer');
  fs.mkdirSync(writer);
  git(writer, 'init', '-q', '-b', 'main');
  git(writer, 'remote', 'add', 'origin', remote);
  commit(writer, 'README.md', 'v1');
  git(writer, 'push', '-q', 'origin', 'main');
  repo = path.join(tmp, 'myrepo');
  git(tmp, 'clone', '-q', remote, repo);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('resolveBase (real git, bare remote)', () => {
  it('fetches and resolves the remote default branch when the local copy is stale', () => {
    const ahead = advanceRemote('upstream.txt');
    expect(git(repo, 'rev-parse', 'origin/main')).not.toBe(ahead);

    const resolved = resolveBase(repo, { kind: 'auto' }, ALWAYS_FETCH, runProcess);

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.base).toMatchObject({
      ref: 'origin/main',
      oid: ahead,
      fetch: 'fetched',
      remote: 'origin',
      branch: 'main',
    });
    expect(resolved.base.detail).toContain('origin/main');
  });

  it('skips the fetch when the last fetch of that branch is newer than maxAge', () => {
    const calls: Call[] = [];
    const first = resolveBase(repo, { kind: 'auto' }, ALWAYS_FETCH, runProcess);
    expect(first.ok).toBe(true);
    const fetchedOid = git(repo, 'rev-parse', 'origin/main');
    advanceRemote('later.txt');

    const cached = resolveBase(
      repo,
      { kind: 'auto' },
      { ...DEFAULT_BASE_POLICY, maxAgeMs: 60_000 },
      recordingRunner(calls),
    );

    expect(fetches(calls)).toHaveLength(0);
    expect(cached.ok && cached.base.fetch).toBe('fresh');
    expect(cached.ok && cached.base.oid).toBe(fetchedOid);
  });

  it('fetches again when FETCH_HEAD does not record the branch it would skip', () => {
    // A fresh FETCH_HEAD for some OTHER branch says nothing about main.
    git(writer, 'push', '-q', 'origin', 'main:side');
    git(repo, 'fetch', '-q', 'origin', 'side');
    const ahead = advanceRemote('ahead.txt');
    const calls: Call[] = [];

    const resolved = resolveBase(
      repo,
      { kind: 'auto' },
      { ...DEFAULT_BASE_POLICY, maxAgeMs: 60_000 },
      recordingRunner(calls),
    );

    expect(fetches(calls)).toHaveLength(1);
    expect(resolved.ok && resolved.base.oid).toBe(ahead);
  });

  it('warns and uses the last-known remote ref when the fetch fails', () => {
    const lastKnown = git(repo, 'rev-parse', 'origin/main');
    commit(repo, 'local-only.txt', 'local'); // source HEAD moves away from origin/main
    git(repo, 'remote', 'set-url', 'origin', path.join(tmp, 'missing.git'));

    const resolved = resolveBase(repo, { kind: 'auto' }, ALWAYS_FETCH, runProcess);

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.base.oid).toBe(lastKnown);
    expect(resolved.base.fetch).toBe('failed');
    expect(resolved.base.warning).toMatch(/fetch failed/);
    expect(resolved.base.detail).toContain('warning');
  });

  it('bounds the fetch with the policy timeout, never prompts, and falls back on timeout', () => {
    const lastKnown = git(repo, 'rev-parse', 'origin/main');
    const calls: Call[] = [];
    const timedOut = Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });

    const resolved = resolveBase(
      repo,
      { kind: 'auto' },
      { ...ALWAYS_FETCH, timeoutMs: 1234 },
      recordingRunner(calls, () => ({ status: null, stdout: '', stderr: '', error: timedOut })),
    );

    const [fetch] = fetches(calls);
    expect(fetch?.options?.timeoutMs).toBe(1234);
    expect(fetch?.options?.env?.GIT_TERMINAL_PROMPT).toBe('0');
    expect(resolved.ok && resolved.base.oid).toBe(lastKnown);
    expect(resolved.ok && resolved.base.warning).toMatch(/timed out after 1\.2 s/);
  });

  it('never fetches when offline and uses the last-known remote ref', () => {
    const lastKnown = git(repo, 'rev-parse', 'origin/main');
    advanceRemote('unseen.txt');
    const calls: Call[] = [];

    const resolved = resolveBase(
      repo,
      { kind: 'auto' },
      { ...DEFAULT_BASE_POLICY, fetch: false },
      recordingRunner(calls),
    );

    expect(fetches(calls)).toHaveLength(0);
    expect(resolved.ok && resolved.base).toMatchObject({ oid: lastKnown, fetch: 'offline' });
  });

  it('fails, rather than falling back to the local HEAD, when the fetch fails and no local copy exists', () => {
    git(writer, 'push', '-q', 'origin', 'main:release');
    git(repo, 'remote', 'set-url', 'origin', path.join(tmp, 'missing.git'));

    const resolved = resolveBase(repo, parseBaseSpec('origin/release'), ALWAYS_FETCH, runProcess);

    expect(resolved.ok).toBe(false);
    expect(!resolved.ok && resolved.detail).toMatch(/could not fetch origin\/release/);
    expect(!resolved.ok && resolved.usage).toBeFalsy();
  });

  it('fetches an explicit remote-tracking ref, and a bare remote name means its default', () => {
    git(writer, 'push', '-q', 'origin', 'main:release');
    const releaseOid = git(writer, 'rev-parse', 'HEAD');

    const release = resolveBase(repo, parseBaseSpec('origin/release'), ALWAYS_FETCH, runProcess);
    expect(release.ok && release.base).toMatchObject({
      ref: 'origin/release',
      oid: releaseOid,
      fetch: 'fetched',
    });

    const ahead = advanceRemote('default.txt');
    const byRemote = resolveBase(repo, parseBaseSpec('origin'), ALWAYS_FETCH, runProcess);
    expect(byRemote.ok && byRemote.base).toMatchObject({ ref: 'origin/main', oid: ahead });
  });

  it.each([
    'origin/main:refs/heads/victim',
    'origin/main:refs/remotes/origin/other',
    'origin/ma in',
    'origin/ma*',
    'origin/ma..in',
    'origin/main^',
  ])('rejects the base %j as a ref name before any fetch', (ref) => {
    const calls: Call[] = [];
    const resolved = resolveBase(repo, { kind: 'ref', ref }, ALWAYS_FETCH, recordingRunner(calls));
    expect(resolved).toMatchObject({ ok: false, usage: true });
    expect(!resolved.ok && resolved.detail).toMatch(/not a ref name/);
    expect(fetches(calls)).toHaveLength(0);
  });

  it('fetches into an explicit remote-tracking destination', () => {
    git(writer, 'push', '-q', 'origin', 'main:release');
    const calls: Call[] = [];
    const resolved = resolveBase(
      repo,
      { kind: 'ref', ref: 'origin/release' },
      ALWAYS_FETCH,
      recordingRunner(calls),
    );
    expect(resolved.ok).toBe(true);
    expect(fetches(calls)[0]?.args).toContain('refs/heads/release:refs/remotes/origin/release');
  });

  it('resolves a local ref without fetching', () => {
    const local = commit(repo, 'local.txt', 'local');
    const calls: Call[] = [];

    const resolved = resolveBase(repo, parseBaseSpec('main'), ALWAYS_FETCH, recordingRunner(calls));

    expect(fetches(calls)).toHaveLength(0);
    expect(resolved.ok && resolved.base).toMatchObject({ ref: 'main', oid: local, fetch: 'none' });
  });

  it('HEAD is the source checkout HEAD and never fetches', () => {
    const local = commit(repo, 'local.txt', 'local');
    const calls: Call[] = [];

    const resolved = resolveBase(repo, parseBaseSpec('HEAD'), ALWAYS_FETCH, recordingRunner(calls));

    expect(fetches(calls)).toHaveLength(0);
    expect(resolved.ok && resolved.base).toMatchObject({ ref: 'HEAD', oid: local, fetch: 'none' });
  });

  it('marks an unresolvable explicit ref as a usage error', () => {
    const resolved = resolveBase(repo, parseBaseSpec('no-such-ref'), ALWAYS_FETCH, runProcess);
    expect(resolved.ok).toBe(false);
    expect(!resolved.ok && resolved.usage).toBe(true);
  });

  it('names the fix when the remote default branch is unknown', () => {
    git(repo, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');

    const resolved = resolveBase(repo, { kind: 'auto' }, ALWAYS_FETCH, runProcess);

    expect(resolved.ok).toBe(false);
    expect(!resolved.ok && resolved.detail).toContain('git remote set-head origin --auto');
  });

  it('prefers the remote of the current branch upstream over origin', () => {
    const upstream = path.join(tmp, 'upstream.git');
    git(tmp, 'clone', '-q', '--bare', remote, upstream);
    git(repo, 'remote', 'add', 'upstream', upstream);
    git(repo, 'fetch', '-q', 'upstream');
    git(repo, 'remote', 'set-head', 'upstream', 'main');
    git(repo, 'branch', '--set-upstream-to', 'upstream/main');
    const calls: Call[] = [];

    const resolved = resolveBase(repo, { kind: 'auto' }, ALWAYS_FETCH, recordingRunner(calls));

    expect(resolved.ok && resolved.base.ref).toBe('upstream/main');
    expect(fetches(calls)[0]?.args).toContain('upstream');
  });

  it('uses the source HEAD, and says so, when the repository has no remote', () => {
    const solo = path.join(tmp, 'solo');
    fs.mkdirSync(solo);
    git(solo, 'init', '-q', '-b', 'main');
    const head = commit(solo, 'a.txt', 'a');

    const resolved = resolveBase(solo, { kind: 'auto' }, ALWAYS_FETCH, runProcess);

    expect(resolved.ok && resolved.base).toMatchObject({ ref: 'HEAD', oid: head, fetch: 'none' });
    expect(resolved.ok && resolved.base.detail).toContain('no git remote');
  });
});
