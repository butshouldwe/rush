import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEEDABLE_KEYS } from './claudeState.js';
import {
  createWorktree,
  formatReport,
  type CreateOptions,
  type ProcessRunner,
} from './worktree.js';
import { PLUGIN_OPTIONS_FILE } from './pluginOptions.js';
import { runProcess, UsageError } from './stages.js';
import { realTmpDir } from './testing/realTmpDir.js';

/** Opt in to every agent-state copy, as a repo's options file can. */
const ALL_CLAUDE_STATE = { seedKeys: [...SEEDABLE_KEYS], copySettingsLocal: true };

/** Real-git passthrough for injected runners that must not throw on the
 * orchestrator's probe calls (`rev-parse --verify --quiet` exits nonzero by
 * design when the ref is absent — that's an answer, not an error). */
function gitPassthrough(
  args: string[],
  cwd: string,
): { status: number; stdout: string; stderr: string } {
  try {
    const r = execFileSync('git', args, { cwd, encoding: 'utf8' });
    return { status: 0, stdout: r, stderr: '' };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: unknown; stderr?: unknown };
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
    };
  }
}

function gitOid(ref: string, cwd: string = repo): string {
  return execFileSync('git', ['rev-parse', '--verify', ref], { cwd, encoding: 'utf8' }).trim();
}

function commitFile(name: string, contents: string, message: string): string {
  fs.writeFileSync(path.join(repo, name), contents);
  execFileSync('git', ['add', name], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', message], {
    cwd: repo,
  });
  return gitOid('HEAD');
}

/** git with a throwaway identity, output trimmed. */
function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

let tmp: string;
let repo: string;
beforeEach(() => {
  // Physical path: on macOS os.tmpdir() sits behind the /var -> /private/var
  // symlink, and the code under test canonicalizes every path it derives.
  tmp = realTmpDir('worktree-create-');
  repo = path.join(tmp, 'myrepo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  // No background maintenance. `git commit` starts `git maintenance run
  // --auto --detach`, and on current git its worktree-prune task deletes any
  // registration git would prune, so it can delete one a test is still
  // planting, after the commit has returned.
  execFileSync('git', ['config', 'maintenance.auto', 'false'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'rush.json'), '{"projects": []}');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
    cwd: repo,
  });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('createWorktree (real git, no install)', () => {
  it('defaults a new branch to the source checkout current HEAD', () => {
    const sourceHead = commitFile('source.txt', 'source head', 'source head');
    const result = createWorktree(repo, {
      branch: 'feat/default-head',
      install: false,
      warmClaude: false,
    });

    expect(result.ok).toBe(true);
    expect(gitOid('refs/heads/feat/default-head')).toBe(sourceHead);
    expect(gitOid('HEAD', repo)).toBe(sourceHead);
  });

  it('creates a missing branch from origin/main while the source stays on an unrelated branch', () => {
    const originMain = gitOid('HEAD');
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', originMain], { cwd: repo });
    execFileSync('git', ['switch', '-qc', 'unrelated'], { cwd: repo });
    const unrelatedHead = commitFile('unrelated.txt', 'unrelated', 'unrelated');

    const result = createWorktree(repo, {
      branch: 'feat/from-origin',
      startPoint: 'origin/main',
      install: false,
      warmClaude: false,
    });

    expect(result.ok).toBe(true);
    expect(gitOid('refs/heads/feat/from-origin')).toBe(originMain);
    expect(gitOid('HEAD', repo)).toBe(unrelatedHead);
    expect(result.stages[0]!.detail).toContain(originMain);
  });

  it('rejects an absent start point before creating a branch or directory', () => {
    const worktreePath = path.join(tmp, '.worktrees', 'myrepo', 'feat/missing-ref');

    expect(() =>
      createWorktree(repo, {
        branch: 'feat/missing-ref',
        startPoint: 'does-not-exist',
        install: false,
        warmClaude: false,
      }),
    ).toThrow(/start point.*does-not-exist/i);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(
      execFileSync('git', ['branch', '--list', 'feat/missing-ref'], {
        cwd: repo,
        encoding: 'utf8',
      }).trim(),
    ).toBe('');
  });

  it('rejects a non-commit object before creating a branch or directory', () => {
    fs.writeFileSync(path.join(repo, 'blob.txt'), 'not a commit');
    const blob = execFileSync('git', ['hash-object', '-w', 'blob.txt'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    const worktreePath = path.join(tmp, '.worktrees', 'myrepo', 'feat/from-blob');

    expect(() =>
      createWorktree(repo, {
        branch: 'feat/from-blob',
        startPoint: blob,
        install: false,
        warmClaude: false,
      }),
    ).toThrow(/does not resolve to one unambiguous commit/i);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(
      execFileSync('git', ['branch', '--list', 'feat/from-blob'], {
        cwd: repo,
        encoding: 'utf8',
      }).trim(),
    ).toBe('');
  });

  it('does not move an existing branch when a different start point is supplied', () => {
    const existingOid = gitOid('HEAD');
    execFileSync('git', ['branch', 'feat/existing-start', existingOid], { cwd: repo });
    const sourceHead = commitFile('later.txt', 'later', 'later');

    const result = createWorktree(repo, {
      branch: 'feat/existing-start',
      startPoint: sourceHead,
      install: false,
      warmClaude: false,
    });

    expect(result.ok).toBe(true);
    expect(gitOid('refs/heads/feat/existing-start')).toBe(existingOid);
    expect(result.stages[0]!.detail).toContain('creation-only');
    expect(result.stages[0]!.detail).toContain('not reapplied');
  });

  it('validates a supplied start point before converging an existing branch', () => {
    const existingOid = gitOid('HEAD');
    execFileSync('git', ['branch', 'feat/existing-invalid-start', existingOid], { cwd: repo });

    expect(() =>
      createWorktree(repo, {
        branch: 'feat/existing-invalid-start',
        startPoint: 'missing-ref',
        install: false,
        warmClaude: false,
      }),
    ).toThrow(/does not resolve to one unambiguous commit/i);
    expect(gitOid('refs/heads/feat/existing-invalid-start')).toBe(existingOid);
    expect(
      fs.existsSync(path.join(tmp, '.worktrees', 'myrepo', 'feat/existing-invalid-start')),
    ).toBe(false);
  });

  it('converges an existing same-branch worktree without resetting it', () => {
    const first = createWorktree(repo, {
      branch: 'feat/converged-start',
      install: false,
      warmClaude: false,
    });
    expect(first.ok).toBe(true);
    const worktreeHead = gitOid('HEAD', first.worktreePath);
    const laterSourceHead = commitFile('after-worktree.txt', 'later', 'later source head');

    const second = createWorktree(repo, {
      branch: 'feat/converged-start',
      startPoint: laterSourceHead,
      install: false,
      warmClaude: false,
    });

    expect(second.ok).toBe(true);
    expect(second.converged).toBe(true);
    expect(gitOid('HEAD', second.worktreePath)).toBe(worktreeHead);
    expect(second.stages[0]!.detail).toContain('creation-only');
    expect(second.stages[0]!.detail).toContain('not reapplied');
  });

  it('creates the worktree at the convention path with per-stage timings', () => {
    const result = createWorktree(repo, { branch: 'feat/x', install: false, warmClaude: false });
    expect(result.ok).toBe(true);
    expect(result.worktreePath).toBe(path.join(tmp, '.worktrees', 'myrepo', 'feat/x'));
    expect(fs.existsSync(path.join(result.worktreePath, 'rush.json'))).toBe(true);
    expect(result.stages.map((s) => s.name)).toEqual(['resolve-base', 'git-worktree-add']);
    expect(result.stages[1]!.ms).toBeGreaterThan(0);
    const report = formatReport(result);
    expect(report).toContain('✓ worktree feat/x');
    expect(report).toMatch(/git-worktree-add\s+\d+ms/);
  });

  it('bootstraps claude state against an injected claude.json', () => {
    const claudeJson = path.join(tmp, 'claude.json');
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.claude', 'settings.local.json'),
      '{"permissions":{"allow":["Bash(x)"]}}',
    );
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({
        projects: { [repo]: { hasTrustDialogAccepted: true, allowedTools: ['Read'] } },
      }),
    );
    const result = createWorktree(repo, {
      branch: 'feat/y',
      install: false,
      claudeJsonPath: claudeJson,
      claude: ALL_CLAUDE_STATE,
    });
    expect(result.ok).toBe(true);
    expect(result.claudeSeed?.action).toBe('seeded');
    expect(result.settingsCopy?.action).toBe('copied');
    const parsed = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    expect(parsed.projects[result.worktreePath].hasTrustDialogAccepted).toBe(true);
    expect(fs.existsSync(path.join(result.worktreePath, '.claude', 'settings.local.json'))).toBe(
      true,
    );
  });

  it('converges when the same-branch worktree already exists (re-run is the recovery story)', () => {
    const first = createWorktree(repo, { branch: 'feat/dup', install: false, warmClaude: false });
    expect(first.ok).toBe(true);
    expect(first.converged).toBe(false);
    const second = createWorktree(repo, { branch: 'feat/dup', install: false, warmClaude: false });
    expect(second.ok).toBe(true);
    expect(second.converged).toBe(true);
    expect(second.stages[0]!.detail).toContain('converging');
    expect(formatReport(second)).toContain('✓ converged feat/dup');
  });

  it('a converge re-run completes a bootstrap the first run skipped', () => {
    // First run: no claude bootstrap (simulates a run that died before it).
    const first = createWorktree(repo, { branch: 'feat/heal', install: false, warmClaude: false });
    expect(first.ok).toBe(true);
    // Second run: same branch, bootstrap enabled — must seed into the
    // EXISTING worktree rather than refusing.
    const claudeJson = path.join(tmp, 'heal-claude.json');
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }),
    );
    const second = createWorktree(repo, {
      branch: 'feat/heal',
      install: false,
      claudeJsonPath: claudeJson,
      claude: ALL_CLAUDE_STATE,
    });
    expect(second.ok).toBe(true);
    expect(second.converged).toBe(true);
    expect(second.claudeSeed?.action).toBe('seeded');
    const parsed = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    expect(parsed.projects[second.worktreePath].hasTrustDialogAccepted).toBe(true);
  });

  it('rejects a forged-pointer candidate before copying any agent state', () => {
    const branch = 'feat/forged-registration';
    const registeredElsewhere = path.join(tmp, 'registered-elsewhere');
    execFileSync('git', ['worktree', 'add', registeredElsewhere, '-b', branch], { cwd: repo });

    const worktreePath = path.join(tmp, '.worktrees', 'myrepo', branch);
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.copyFileSync(path.join(registeredElsewhere, '.git'), path.join(worktreePath, '.git'));

    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), '{"permissions":{}}');
    const claudeJson = path.join(tmp, 'forged-claude.json');
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }),
    );
    let gitCalls = 0;
    const exec: ProcessRunner = () => {
      gitCalls += 1;
      return { status: 0, stdout: `${branch}\n`, stderr: '' };
    };

    const result = createWorktree(
      repo,
      { branch, install: false, claudeJsonPath: claudeJson, claude: ALL_CLAUDE_STATE },
      exec,
    );

    expect(result.ok).toBe(false);
    expect(result.stages.map((stage) => stage.name)).toEqual(['git-worktree-add']);
    expect(gitCalls).toBe(0);
    expect(fs.existsSync(path.join(worktreePath, '.claude'))).toBe(false);
    const parsed = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    expect(parsed.projects[worktreePath]).toBeUndefined();
  });

  it('hard-fails when the path holds a DIFFERENT branch', () => {
    const first = createWorktree(repo, { branch: 'feat/one', install: false, warmClaude: false });
    expect(first.ok).toBe(true);
    // Move the worktree dir to where a different branch's worktree would live.
    const otherPath = path.join(tmp, '.worktrees', 'myrepo', 'feat/two');
    fs.mkdirSync(path.dirname(otherPath), { recursive: true });
    execFileSync('git', ['worktree', 'move', first.worktreePath, otherPath], { cwd: repo });
    const second = createWorktree(repo, { branch: 'feat/two', install: false, warmClaude: false });
    expect(second.ok).toBe(false);
    expect(second.stages[0]!.detail).toContain('holds branch "feat/one"');
  });

  it('hard-fails when the path exists but is not a git worktree', () => {
    const junk = path.join(tmp, '.worktrees', 'myrepo', 'feat/junk');
    fs.mkdirSync(junk, { recursive: true });
    fs.writeFileSync(path.join(junk, 'stray.txt'), 'not a worktree');
    const result = createWorktree(repo, { branch: 'feat/junk', install: false, warmClaude: false });
    expect(result.ok).toBe(false);
    expect(result.stages[0]!.detail).toContain('not a git worktree');
  });

  it('checks out an existing branch (no -b) when the branch survives a removed worktree', () => {
    const first = createWorktree(repo, {
      branch: 'feat/orphan',
      install: false,
      warmClaude: false,
    });
    expect(first.ok).toBe(true);
    execFileSync('git', ['worktree', 'remove', first.worktreePath], { cwd: repo });
    // branch feat/orphan still exists; a -b add would fail — converge extends
    // to the branch, not just the directory.
    const second = createWorktree(repo, {
      branch: 'feat/orphan',
      install: false,
      warmClaude: false,
    });
    expect(second.ok).toBe(true);
    expect(second.converged).toBe(false); // fresh directory, existing branch
    expect(fs.existsSync(path.join(second.worktreePath, 'rush.json'))).toBe(true);
  });

  it('rejects traversal branch names before touching the filesystem', () => {
    expect(() => createWorktree(repo, { branch: '../evil', install: false })).toThrow(
      /traversal|not a valid/,
    );
  });
});

// Failure class: the source checkout lags its remote by days, and a new
// worktree silently starts from that stale HEAD.
describe('createWorktree (base: the freshly fetched remote default)', () => {
  let writer: string;
  function advanceRemote(name: string): string {
    fs.writeFileSync(path.join(writer, name), name);
    gitIn(writer, 'add', name);
    gitIn(writer, 'commit', '-qm', name);
    gitIn(writer, 'push', '-q', 'origin', 'main');
    return gitIn(writer, 'rev-parse', 'HEAD');
  }
  function configGet(key: string): string | undefined {
    try {
      return gitIn(repo, 'config', '--local', '--get', key);
    } catch {
      return undefined;
    }
  }
  /** Always fetch: the freshness window is exercised in base.test.ts. */
  function writeBaseOptions(base: Record<string, unknown>): void {
    const file = path.join(repo, PLUGIN_OPTIONS_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ base: { fetchMaxAgeSeconds: 0, ...base } }));
  }

  beforeEach(() => {
    const remote = path.join(tmp, 'remote.git');
    gitIn(tmp, 'clone', '-q', '--bare', repo, remote);
    gitIn(repo, 'remote', 'add', 'origin', remote);
    gitIn(repo, 'fetch', '-q', 'origin');
    gitIn(repo, 'remote', 'set-head', 'origin', 'main');
    writer = path.join(tmp, 'writer');
    gitIn(tmp, 'clone', '-q', remote, writer);
    writeBaseOptions({});
  });

  it('bases a new branch on the fetched origin/main, not the stale source HEAD', () => {
    const sourceHead = gitOid('HEAD');
    const ahead = advanceRemote('upstream.txt');

    const result = createWorktree(repo, {
      branch: 'feat/fresh',
      install: false,
      warmClaude: false,
    });

    expect(result.ok).toBe(true);
    expect(gitOid('refs/heads/feat/fresh')).toBe(ahead);
    expect(gitOid('HEAD')).toBe(sourceHead); // the source checkout is untouched
    expect(result.stages.map((s) => s.name)).toEqual(['resolve-base', 'git-worktree-add']);
    expect(result.stages[0]!.detail).toContain('origin/main');
    expect(result.base).toMatchObject({ ref: 'origin/main', oid: ahead, fetch: 'fetched' });
    // No upstream is configured for the new branch: it must not track main.
    expect(configGet('branch.feat/fresh.remote')).toBeUndefined();
  });

  it('records the base in git config for remove, rebase and list tools', () => {
    const ahead = advanceRemote('upstream.txt');

    createWorktree(repo, { branch: 'feat/recorded', install: false, warmClaude: false });

    expect(configGet('branch.feat/recorded.worktreeBase')).toBe('origin/main');
    expect(configGet('branch.feat/recorded.worktreeBaseOid')).toBe(ahead);
  });

  it('--base HEAD reproduces the 0.3 behaviour: source HEAD, no fetch', () => {
    const sourceHead = commitFile('local.txt', 'local', 'local work');
    advanceRemote('upstream.txt');
    const calls: string[][] = [];
    const exec: ProcessRunner = (bin, args, cwd, options) => {
      calls.push(args);
      return runProcess(bin, args, cwd, options);
    };

    const result = createWorktree(
      repo,
      { branch: 'feat/head', base: 'HEAD', install: false, warmClaude: false },
      exec,
    );

    expect(result.ok).toBe(true);
    expect(gitOid('refs/heads/feat/head')).toBe(sourceHead);
    expect(calls.filter((args) => args[0] === 'fetch')).toEqual([]);
    expect(configGet('branch.feat/head.worktreeBase')).toBe('HEAD');
  });

  // Failure class: remove proves against the recorded base, so recording a
  // fixed commit would make every later merge look unproven.
  it('records only the commit for a fixed start point, so remove keeps its default target', () => {
    const fixed = gitOid('HEAD');

    createWorktree(repo, {
      branch: 'feat/fixed',
      startPoint: fixed,
      install: false,
      warmClaude: false,
    });

    expect(configGet('branch.feat/fixed.worktreeBase')).toBeUndefined();
    expect(configGet('branch.feat/fixed.worktreeBaseOid')).toBe(fixed);
  });

  it('records a branch start point as the base', () => {
    createWorktree(repo, {
      branch: 'feat/from-tracking',
      startPoint: 'origin/main',
      install: false,
      warmClaude: false,
    });

    expect(configGet('branch.feat/from-tracking.worktreeBase')).toBe('origin/main');
  });

  it('the options file can restore the 0.3 behaviour for every create', () => {
    const sourceHead = commitFile('local.txt', 'local', 'local work');
    writeBaseOptions({ ref: 'HEAD' });

    createWorktree(repo, { branch: 'feat/opt-head', install: false, warmClaude: false });

    expect(gitOid('refs/heads/feat/opt-head')).toBe(sourceHead);
  });

  it('a failed fetch warns and uses the last-known origin/main, never the local HEAD', () => {
    const lastKnown = gitOid('refs/remotes/origin/main');
    commitFile('local.txt', 'local', 'local work'); // HEAD moves past origin/main
    gitIn(repo, 'remote', 'set-url', 'origin', path.join(tmp, 'missing.git'));

    const result = createWorktree(repo, {
      branch: 'feat/unreachable',
      install: false,
      warmClaude: false,
    });

    expect(result.ok).toBe(true);
    expect(gitOid('refs/heads/feat/unreachable')).toBe(lastKnown);
    expect(result.stages[0]!.detail).toMatch(/warning: fetch failed/);
  });

  it('--offline uses the last-known remote ref without fetching', () => {
    const lastKnown = gitOid('refs/remotes/origin/main');
    advanceRemote('unseen.txt');

    const result = createWorktree(repo, {
      branch: 'feat/offline',
      offline: true,
      install: false,
      warmClaude: false,
    });

    expect(gitOid('refs/heads/feat/offline')).toBe(lastKnown);
    expect(result.base?.fetch).toBe('offline');
  });

  it('never fetches when converging an existing worktree, and says --base was not reapplied', () => {
    createWorktree(repo, { branch: 'feat/again', install: false, warmClaude: false });
    advanceRemote('later.txt');
    const calls: string[][] = [];
    const exec: ProcessRunner = (bin, args, cwd, options) => {
      calls.push(args);
      return runProcess(bin, args, cwd, options);
    };

    const second = createWorktree(
      repo,
      { branch: 'feat/again', base: 'origin/main', install: false, warmClaude: false },
      exec,
    );

    expect(second.converged).toBe(true);
    expect(calls.filter((args) => args[0] === 'fetch')).toEqual([]);
    expect(second.stages[0]!.detail).toContain('--base is creation-only');
  });

  // Failure class: a create that failed after git made the branch leaves it
  // without a base, and the re-run that checks it out never recorded one, so
  // remove fell back to a default the branch may not have come from.
  it('records the base when a re-run checks out a branch an earlier create left behind', () => {
    const originMain = gitOid('refs/remotes/origin/main');
    // Local work on top: the record is the fork point, not the branch tip.
    const tip = gitIn(repo, 'commit-tree', '-p', originMain, '-m', 'work', `${originMain}^{tree}`);
    gitIn(repo, 'branch', 'feat/left', tip);
    advanceRemote('later.txt'); // origin moved and is not fetched: recording must not fetch
    const calls: string[][] = [];
    const exec: ProcessRunner = (bin, args, cwd, options) => {
      calls.push(args);
      return runProcess(bin, args, cwd, options);
    };

    const result = createWorktree(
      repo,
      { branch: 'feat/left', install: false, warmClaude: false },
      exec,
    );

    expect(result.ok).toBe(true);
    expect(gitOid('refs/heads/feat/left')).toBe(tip);
    expect(calls.filter((args) => args[0] === 'fetch')).toEqual([]);
    expect(configGet('branch.feat/left.worktreeBase')).toBe('origin/main');
    expect(configGet('branch.feat/left.worktreeBaseOid')).toBe(originMain);
    expect(result.stages.find((s) => s.name === 'git-worktree-add')?.detail).toContain(
      `recorded base origin/main @ ${originMain}`,
    );
  });

  it('records a missing base on a converge, and never overwrites a recorded one', () => {
    const worktreePath = path.join(tmp, '.worktrees', 'myrepo', 'feat/by-git');
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'feat/by-git', worktreePath, 'origin/main');

    const first = createWorktree(repo, {
      branch: 'feat/by-git',
      install: false,
      warmClaude: false,
    });

    expect(first.converged).toBe(true);
    expect(configGet('branch.feat/by-git.worktreeBase')).toBe('origin/main');

    gitIn(repo, 'config', '--local', 'branch.feat/by-git.worktreeBase', 'HEAD');
    const second = createWorktree(repo, {
      branch: 'feat/by-git',
      base: 'origin/main',
      install: false,
      warmClaude: false,
    });

    expect(second.converged).toBe(true);
    expect(configGet('branch.feat/by-git.worktreeBase')).toBe('HEAD');
    expect(second.stages[0]!.detail).not.toContain('recorded base');
  });

  it('rejects --base together with --start-point before touching anything', () => {
    expect(() =>
      createWorktree(repo, {
        branch: 'feat/both',
        base: 'origin/main',
        startPoint: 'HEAD',
        install: false,
        warmClaude: false,
      }),
    ).toThrow(UsageError);
    expect(fs.existsSync(path.join(tmp, '.worktrees', 'myrepo', 'feat/both'))).toBe(false);
  });

  it('an unresolvable --base is a usage error before any branch or directory exists', () => {
    expect(() =>
      createWorktree(repo, {
        branch: 'feat/bad-base',
        base: 'no-such-ref',
        install: false,
        warmClaude: false,
      }),
    ).toThrow(UsageError);
    expect(fs.existsSync(path.join(tmp, '.worktrees', 'myrepo', 'feat/bad-base'))).toBe(false);
  });
});

// A configured command runs last, in the worktree, from its argument array.
describe('createWorktree (post-create command)', () => {
  function writePostCreate(postCreate: Record<string, unknown>): void {
    const file = path.join(repo, PLUGIN_OPTIONS_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ postCreate }));
  }
  /** Records where it ran and what it was given. */
  const RECORD = `require('node:fs').writeFileSync('post-create.json', JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1) }))`;
  const postStage = (result: { stages: Array<{ name: string; ok: boolean; detail: string }> }) =>
    result.stages.find((s) => s.name === 'post-create');

  it('runs the command in the new worktree, each argument exactly as given, and logs it', () => {
    writePostCreate({ command: [process.execPath, '-e', RECORD, 'two words', '*.json', ''] });

    const created = createWorktree(repo, {
      branch: 'feat/post',
      install: false,
      warmClaude: false,
    });

    expect(created.ok).toBe(true);
    expect(created.stages.at(-1)?.name).toBe('post-create');
    const recorded = JSON.parse(
      fs.readFileSync(path.join(created.worktreePath, 'post-create.json'), 'utf8'),
    ) as { cwd: string; args: string[] };
    expect(fs.realpathSync(recorded.cwd)).toBe(fs.realpathSync(created.worktreePath));
    expect(recorded.args).toEqual(['two words', '*.json', '']);
    const log = path.join(
      created.worktreePath,
      'common',
      'temp',
      'rush-worktree-plugin',
      'post-create.log',
    );
    expect(created.postCreate).toEqual({
      command: [process.execPath, '-e', RECORD, 'two words', '*.json', ''],
      log,
      status: 0,
    });
    expect(postStage(created)?.detail).toContain(`exited 0 · log: ${log}`);
    if (process.platform !== 'win32') expect(fs.statSync(log).mode & 0o777).toBe(0o600);
  });

  it('a failing command fails the create and keeps the worktree; the converge re-run runs it again', () => {
    writePostCreate({
      command: [
        process.execPath,
        '-e',
        "console.log('step one'); console.error('the setup broke'); process.exit(3)",
      ],
    });

    const failed = createWorktree(repo, {
      branch: 'feat/post-fail',
      install: false,
      warmClaude: false,
    });

    expect(failed.ok).toBe(false);
    expect(fs.existsSync(path.join(failed.worktreePath, 'rush.json'))).toBe(true);
    expect(failed.postCreate?.status).toBe(3);
    const detail = postStage(failed)!.detail;
    expect(detail).toContain('exited 3');
    expect(detail).toContain('the setup broke');
    expect(detail).toContain(`log: ${failed.postCreate!.log}`);

    writePostCreate({ command: [process.execPath, '-e', RECORD] });
    const again = createWorktree(repo, {
      branch: 'feat/post-fail',
      install: false,
      warmClaude: false,
    });

    expect(again.ok).toBe(true);
    expect(again.converged).toBe(true);
    expect(fs.existsSync(path.join(again.worktreePath, 'post-create.json'))).toBe(true);
  });

  it('stops a command that outlives postCreate.timeoutSeconds', () => {
    writePostCreate({
      command: [process.execPath, '-e', 'setTimeout(() => {}, 60_000)'],
      timeoutSeconds: 1,
    });

    const created = createWorktree(repo, {
      branch: 'feat/post-slow',
      install: false,
      warmClaude: false,
    });

    expect(created.ok).toBe(false);
    expect(postStage(created)?.detail).toContain('was still running after 1 s');
    expect(created.postCreate).not.toHaveProperty('status');
  });

  it('a program that cannot start fails the stage, saying so', () => {
    writePostCreate({ command: ['./no-such-setup-program'] });

    const created = createWorktree(repo, {
      branch: 'feat/post-none',
      install: false,
      warmClaude: false,
    });

    expect(created.ok).toBe(false);
    expect(postStage(created)?.detail).toMatch(
      /"\.\/no-such-setup-program" did not start: .*ENOENT/,
    );
  });

  it('--no-post-create skips it, and it never runs after an earlier stage failed', () => {
    writePostCreate({ command: ['post-create-marker'] });
    const ran: string[] = [];
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      if (bin === 'post-create-marker') ran.push(cwd);
      // every other process, the install among them, fails
      return { status: bin === 'post-create-marker' ? 0 : 1, stdout: '', stderr: '' };
    };

    const skipped = createWorktree(
      repo,
      { branch: 'feat/post-skip', install: false, warmClaude: false, postCreate: false },
      exec,
    );
    expect(skipped.ok).toBe(true);
    expect(postStage(skipped)).toBeUndefined();

    const afterFailure = createWorktree(
      repo,
      { branch: 'feat/post-after-failure', warmClaude: false, shareStore: false },
      exec,
    );
    expect(afterFailure.ok).toBe(false);
    expect(afterFailure.stages.find((s) => s.name === 'rush-install')?.ok).toBe(false);
    expect(postStage(afterFailure)).toBeUndefined();
    expect(ran).toEqual([]);
  });
});

// Failure class: a create that only learns a registry credential is rejected
// from its install has already fetched, made a branch and a worktree. A
// configured check runs first, in the source checkout, and stops it before.
describe('createWorktree (pre-create check)', () => {
  function writePreCreate(preCreate: Record<string, unknown>): void {
    const file = path.join(repo, PLUGIN_OPTIONS_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Always fetch, so a create that got past the check would fetch.
    fs.writeFileSync(file, JSON.stringify({ base: { fetchMaxAgeSeconds: 0 }, preCreate }));
  }
  /** Prints where it ran and what it was given, as the last line of its log. */
  const PRINT = `console.log(JSON.stringify({ cwd: process.cwd(), branch: process.env.WORKTREE_RUSH_BRANCH, path: process.env.WORKTREE_RUSH_PATH, args: process.argv.slice(1) }))`;
  const preStage = (result: { stages: Array<{ name: string; ok: boolean; detail: string }> }) =>
    result.stages.find((s) => s.name === 'pre-create');
  const logOf = (branch: string) =>
    path.join(repo, 'common', 'temp', 'rush-worktree-plugin', 'pre-create', `${branch}.log`);
  interface Printed {
    cwd: string;
    branch: string;
    path: string;
    args: string[];
  }
  const printed = (log: string): Printed =>
    JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1)!) as Printed;
  /** Runs every process for real and records it, in order. */
  function recording(): { exec: ProcessRunner; calls: Array<{ bin: string; args: string[] }> } {
    const calls: Array<{ bin: string; args: string[] }> = [];
    const exec: ProcessRunner = (bin, args, cwd, options) => {
      calls.push({ bin, args });
      return runProcess(bin, args, cwd, options);
    };
    return { exec, calls };
  }

  beforeEach(() => {
    const remote = path.join(tmp, 'remote.git');
    gitIn(tmp, 'clone', '-q', '--bare', repo, remote);
    gitIn(repo, 'remote', 'add', 'origin', remote);
    gitIn(repo, 'fetch', '-q', 'origin');
    gitIn(repo, 'remote', 'set-head', 'origin', 'main');
  });

  it('runs the check in the source checkout before the fetch, with the branch and path', () => {
    writePreCreate({ command: [process.execPath, '-e', PRINT, 'two words', ''] });
    const { exec, calls } = recording();

    const created = createWorktree(
      repo,
      { branch: 'feat/pre', install: false, warmClaude: false },
      exec,
    );

    expect(created.ok).toBe(true);
    expect(created.stages.map((s) => s.name)).toEqual([
      'pre-create',
      'resolve-base',
      'git-worktree-add',
    ]);
    const check = calls.findIndex((c) => c.bin === process.execPath);
    const fetch = calls.findIndex((c) => c.bin === 'git' && c.args[0] === 'fetch');
    expect(check).toBeGreaterThanOrEqual(0);
    expect(fetch).toBeGreaterThan(check);
    const log = logOf('feat~pre');
    expect(created.preCreate).toEqual({
      command: [process.execPath, '-e', PRINT, 'two words', ''],
      log,
      status: 0,
    });
    const seen = printed(log);
    expect(fs.realpathSync(seen.cwd)).toBe(fs.realpathSync(repo));
    expect(seen).toMatchObject({
      branch: 'feat/pre',
      path: created.worktreePath,
      args: ['two words', ''],
    });
    expect(preStage(created)?.detail).toContain(`exited 0 · log: ${log}`);
    if (process.platform !== 'win32') expect(fs.statSync(log).mode & 0o777).toBe(0o600);
  });

  it('a failing check stops the create before anything is fetched or created', () => {
    writePreCreate({
      command: [
        process.execPath,
        '-e',
        "console.log('checking the registry'); console.error('the registry rejected the token'); process.exit(3)",
      ],
    });
    const { exec, calls } = recording();

    const failed = createWorktree(
      repo,
      { branch: 'feat/pre-fail', install: false, warmClaude: false },
      exec,
    );

    expect(failed.ok).toBe(false);
    expect(failed.stages.map((s) => s.name)).toEqual(['pre-create']);
    expect(failed.preCreate?.status).toBe(3);
    const detail = preStage(failed)!.detail;
    expect(detail).toContain('exited 3');
    expect(detail).toContain('the registry rejected the token');
    expect(detail).toContain(`log: ${failed.preCreate!.log}`);
    expect(detail).toContain('nothing was fetched or created');
    expect(failed.base).toBeUndefined();
    expect(fs.existsSync(failed.worktreePath)).toBe(false);
    expect(gitIn(repo, 'branch', '--list', 'feat/pre-fail')).toBe('');
    // Before the check, create only read; after it, nothing ran.
    expect(calls.at(-1)?.bin).toBe(process.execPath);
    const gitVerbs = new Set(calls.filter((c) => c.bin === 'git').map((c) => c.args[0]));
    expect(gitVerbs).toEqual(new Set(['rev-parse']));
  });

  it('stops a check that outlives preCreate.timeoutSeconds, and creates nothing', () => {
    writePreCreate({
      command: [process.execPath, '-e', 'setTimeout(() => {}, 60_000)'],
      timeoutSeconds: 1,
    });

    const created = createWorktree(repo, {
      branch: 'feat/pre-slow',
      install: false,
      warmClaude: false,
    });

    expect(created.ok).toBe(false);
    expect(preStage(created)?.detail).toContain(
      'was still running after 1 s (preCreate.timeoutSeconds)',
    );
    expect(created.preCreate).not.toHaveProperty('status');
    expect(fs.existsSync(created.worktreePath)).toBe(false);
    expect(gitIn(repo, 'branch', '--list', 'feat/pre-slow')).toBe('');
  });

  it('--no-pre-create skips the check', () => {
    writePreCreate({ command: [process.execPath, '-e', 'process.exit(1)'] });

    const skipped = createWorktree(repo, {
      branch: 'feat/pre-skip',
      install: false,
      warmClaude: false,
      preCreate: false,
    });

    expect(skipped.ok).toBe(true);
    expect(preStage(skipped)).toBeUndefined();
    expect(skipped.preCreate).toBeUndefined();
  });

  it('a converge runs the check too; a path create refuses never runs it', () => {
    createWorktree(repo, { branch: 'feat/pre-again', install: false, warmClaude: false });
    writePreCreate({ command: [process.execPath, '-e', 'process.exit(1)'] });

    const stopped = createWorktree(repo, {
      branch: 'feat/pre-again',
      install: false,
      warmClaude: false,
    });
    expect(stopped.ok).toBe(false);
    expect(stopped.stages.map((s) => s.name)).toEqual(['pre-create']);

    writePreCreate({ command: [process.execPath, '-e', 'process.exit(0)'] });
    const converged = createWorktree(repo, {
      branch: 'feat/pre-again',
      install: false,
      warmClaude: false,
    });
    expect(converged.ok).toBe(true);
    expect(converged.converged).toBe(true);
    expect(converged.stages.map((s) => s.name)).toEqual(['pre-create', 'git-worktree-add']);

    const junk = path.join(tmp, '.worktrees', 'myrepo', 'feat/pre-junk');
    fs.mkdirSync(junk, { recursive: true });
    const refused = createWorktree(repo, {
      branch: 'feat/pre-junk',
      install: false,
      warmClaude: false,
    });
    expect(refused.ok).toBe(false);
    expect(refused.stages.map((s) => s.name)).toEqual(['git-worktree-add']);
    expect(refused.stages[0]!.detail).toContain('is not a git worktree');
    expect(refused.preCreate).toBeUndefined();
  });

  it('checks a converging worktree again after the check, which a parallel remove may outrun', () => {
    const made = createWorktree(repo, {
      branch: 'feat/pre-race',
      install: false,
      warmClaude: false,
    });
    // The check stands in for a remove that ran while it did.
    const REMOVE = `require('node:child_process').execFileSync('git', ['worktree', 'remove', '--force', process.env.WORKTREE_RUSH_PATH])`;
    writePreCreate({ command: [process.execPath, '-e', REMOVE] });

    const raced = createWorktree(repo, {
      branch: 'feat/pre-race',
      install: false,
      warmClaude: false,
    });

    expect(raced.ok).toBe(false);
    expect(raced.converged).toBe(false);
    expect(raced.stages.map((s) => s.name)).toEqual(['pre-create', 'git-worktree-add']);
    expect(raced.stages[1]!.detail).toBe(
      `${made.worktreePath} was removed while create ran; nothing was converged — run create again`,
    );
    expect(fs.existsSync(made.worktreePath)).toBe(false);
  });

  it('keeps one log per branch, so creates of different branches never share one', () => {
    writePreCreate({ command: [process.execPath, '-e', PRINT] });

    const one = createWorktree(repo, { branch: 'feat/one', install: false, warmClaude: false });
    const two = createWorktree(repo, { branch: 'fix/one', install: false, warmClaude: false });

    expect(one.preCreate?.log).toBe(logOf('feat~one'));
    expect(two.preCreate?.log).toBe(logOf('fix~one'));
    expect(printed(logOf('feat~one')).branch).toBe('feat/one');
    expect(printed(logOf('fix~one')).branch).toBe('fix/one');
  });

  describe('for a detached create', () => {
    const detachedLogOf = (name: string) =>
      path.join(
        repo,
        'common',
        'temp',
        'rush-worktree-plugin',
        'pre-create',
        'detached',
        `${name}.log`,
      );

    it('runs the check before the add, with the name and commit instead of a branch', () => {
      const SEEN = `console.log(JSON.stringify({ branch: process.env.WORKTREE_RUSH_BRANCH ?? null, name: process.env.WORKTREE_RUSH_NAME, commit: process.env.WORKTREE_RUSH_COMMIT, path: process.env.WORKTREE_RUSH_PATH }))`;
      writePreCreate({ command: [process.execPath, '-e', SEEN] });
      const commit = gitOid('HEAD');
      const { exec, calls } = recording();

      const created = createWorktree(
        repo,
        { detach: commit, name: 'review/pre', install: false, warmClaude: false },
        exec,
      );

      expect(created.ok).toBe(true);
      expect(created.stages.map((s) => s.name)).toEqual(['pre-create', 'git-worktree-add']);
      const check = calls.findIndex((c) => c.bin === process.execPath);
      const add = calls.findIndex(
        (c) => c.bin === 'git' && c.args[0] === 'worktree' && c.args[1] === 'add',
      );
      expect(check).toBeGreaterThanOrEqual(0);
      expect(add).toBeGreaterThan(check);
      // Its log is apart from the branches', whose names share the layout path.
      const log = detachedLogOf('review~pre');
      expect(created.preCreate?.log).toBe(log);
      expect(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1)!)).toEqual({
        branch: null,
        name: 'review/pre',
        commit,
        path: created.worktreePath,
      });
    });

    it('a failing check stops it before anything is created', () => {
      writePreCreate({ command: [process.execPath, '-e', 'process.exit(4)'] });
      const { exec, calls } = recording();

      const failed = createWorktree(
        repo,
        { detach: gitOid('HEAD'), name: 'review/pre-fail', install: false, warmClaude: false },
        exec,
      );

      expect(failed.ok).toBe(false);
      expect(failed.stages.map((s) => s.name)).toEqual(['pre-create']);
      expect(failed.preCreate?.status).toBe(4);
      expect(preStage(failed)!.detail).toContain('nothing was fetched or created');
      expect(fs.existsSync(failed.worktreePath)).toBe(false);
      expect(calls.at(-1)?.bin).toBe(process.execPath);
      expect(calls.some((c) => c.bin === 'git' && c.args[0] === 'worktree')).toBe(false);
    });

    it('a path it refuses, at another commit, never runs the check', () => {
      const first = gitOid('HEAD');
      createWorktree(repo, {
        detach: first,
        name: 'review/pre-moved',
        install: false,
        warmClaude: false,
      });
      commitFile('moved.txt', 'moved', 'moved');
      writePreCreate({ command: [process.execPath, '-e', 'process.exit(1)'] });

      const refused = createWorktree(repo, {
        detach: gitOid('HEAD'),
        name: 'review/pre-moved',
        install: false,
        warmClaude: false,
      });

      expect(refused.ok).toBe(false);
      expect(refused.stages.map((s) => s.name)).toEqual(['git-worktree-add']);
      expect(refused.stages[0]!.detail).toContain(`is detached at ${first}`);
      expect(refused.preCreate).toBeUndefined();
    });

    it('checks a converging worktree again after the check, which a parallel remove may outrun', () => {
      const commit = gitOid('HEAD');
      const made = createWorktree(repo, {
        detach: commit,
        name: 'review/pre-race',
        install: false,
        warmClaude: false,
      });
      const REMOVE = `require('node:child_process').execFileSync('git', ['worktree', 'remove', '--force', process.env.WORKTREE_RUSH_PATH])`;
      writePreCreate({ command: [process.execPath, '-e', REMOVE] });

      const raced = createWorktree(repo, {
        detach: commit,
        name: 'review/pre-race',
        install: false,
        warmClaude: false,
      });

      expect(raced.ok).toBe(false);
      expect(raced.converged).toBe(false);
      expect(raced.stages.map((s) => s.name)).toEqual(['pre-create', 'git-worktree-add']);
      expect(raced.stages[1]!.detail).toBe(
        `${made.worktreePath} was removed while create ran; nothing was converged — run create again`,
      );
    });
  });
});

describe('createWorktree (injected runner for the install stage)', () => {
  it('links store+cache then runs install-run-rush.js when present', () => {
    const calls: Array<{ bin: string; args: string[]; cwd: string }> = [];
    const exec: ProcessRunner = (bin, args, cwd) => {
      calls.push({ bin, args, cwd });
      if (bin === 'git') return gitPassthrough(args, cwd); // real git still runs
      return { status: 0, stdout: '', stderr: '' };
    };
    // pre-seed the source's store/cache dirs and the worktree's install-run-rush
    fs.mkdirSync(path.join(repo, 'common', 'temp', 'pnpm-store'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'common', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'common', 'scripts', 'install-run-rush.js'), '// stub');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'scripts'], {
      cwd: repo,
    });

    const result = createWorktree(repo, { branch: 'feat/install', warmClaude: false }, exec);
    expect(result.ok).toBe(true);
    expect(result.stages.map((s) => s.name)).toEqual([
      'resolve-base',
      'git-worktree-add',
      'share-store-and-cache',
      'rush-install',
    ]);

    // store + cache are symlinked into the worktree, pointing at the source
    for (const rel of ['pnpm-store', 'build-cache']) {
      const link = path.join(result.worktreePath, 'common', 'temp', rel);
      expect(fs.lstatSync(link).isSymbolicLink(), rel).toBe(true);
      expect(fs.realpathSync(link)).toBe(fs.realpathSync(path.join(repo, 'common', 'temp', rel)));
    }

    // The running node binary, never a bare `node` looked up on PATH: a
    // version-manager shim can vanish or resolve to another Node mid-session.
    const install = calls.find((c) => c.bin === process.execPath);
    expect(install?.args[0]).toContain('install-run-rush.js');
    expect(install?.args).toContain('install');
    expect(install?.cwd).toBe(result.worktreePath);
  });

  it('an install failure fails the run and surfaces the tail of the output', () => {
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 1, stdout: 'line1\nline2\nERROR: store server unreachable', stderr: '' };
    };
    const result = createWorktree(
      repo,
      { branch: 'feat/fail', warmClaude: false, shareStore: false },
      exec,
    );
    expect(result.ok).toBe(false);
    const install = result.stages.find((s) => s.name === 'rush-install');
    expect(install?.ok).toBe(false);
    expect(install?.detail).toContain('store server unreachable');
  });

  it('keeps the whole install output in a log only the user can read, and names it', () => {
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: 'Rush install finished', stderr: 'a warning' };
    };
    const result = createWorktree(
      repo,
      { branch: 'feat/log', warmClaude: false, shareStore: false },
      exec,
    );
    expect(result.ok).toBe(true);
    const log = path.join(
      result.worktreePath,
      'common',
      'temp',
      'rush-worktree-plugin',
      'install.log',
    );
    expect(result.install).toEqual({ log });
    const text = fs.readFileSync(log, 'utf8');
    expect(text).toMatch(
      /^# \d{4}-\d\d-\d\dT.* rush-worktree-plugin: rush install --bypass-policy\n# in /,
    );
    expect(text).toContain('Rush install finished\na warning\n');
    if (process.platform !== 'win32') expect(fs.statSync(log).mode & 0o777).toBe(0o600);
  });

  it('names a registry refusal, the line that proved it, the remedy and the log', () => {
    let seen: { timeoutMs?: number; outputFd?: number } = {};
    const exec: ProcessRunner = (bin, args, cwd, options) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      seen = { ...options };
      // The real runner writes to the descriptor and captures nothing.
      fs.writeSync(
        options!.outputFd!,
        [
          '[ERR_PNPM_FETCH_403] GET https://registry.example.com/picocolors: Forbidden - 403',
          'These authorization settings were found:',
          '//registry.example.com/:_authToken=abcd[hidden]',
          'ERROR: Process exited with code 1',
          '',
        ].join('\n'),
      );
      return { status: 1, stdout: '', stderr: '' };
    };
    writeOptions(repo, {
      install: { timeoutSeconds: 90, hints: { 'registry-auth': 'Run the login script.' } },
    });
    const result = createWorktree(
      repo,
      { branch: 'feat/denied', warmClaude: false, shareStore: false },
      exec,
    );
    expect(result.ok).toBe(false);
    expect(seen.timeoutMs).toBe(90_000);
    expect(typeof seen.outputFd).toBe('number');
    const detail = result.stages.find((s) => s.name === 'rush-install')?.detail ?? '';
    expect(detail).toMatch(
      /^registry-auth: \[ERR_PNPM_FETCH_403\] GET https:\/\/registry\.example\.com\/picocolors: Forbidden - 403 · .*renew the token.* Run the login script\. · log: .*install\.log · engine: /,
    );
    expect(detail).not.toContain('[hidden]');
    expect(result.install?.failure?.class).toBe('registry-auth');
    expect(fs.readFileSync(result.install!.log, 'utf8')).toContain('abcd[hidden]');
  });

  it('a stopped install says it ran out of time, not that it failed', () => {
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      const error = Object.assign(new Error('spawnSync rush ETIMEDOUT'), { code: 'ETIMEDOUT' });
      return {
        status: null,
        stdout: 'Verifying lockfile against supply-chain policies',
        stderr: '',
        error,
      };
    };
    writeOptions(repo, { install: { timeoutSeconds: 5 } });
    const result = createWorktree(
      repo,
      { branch: 'feat/stalled', warmClaude: false, shareStore: false },
      exec,
    );
    const detail = result.stages.find((s) => s.name === 'rush-install')?.detail ?? '';
    expect(detail).toMatch(/^timeout: stopped after 5 s · .*install\.timeoutSeconds \(5 s\)/);
    expect(result.install?.failure?.class).toBe('timeout');
  });

  it('a runner that could not start keeps its own message and still names the log', () => {
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      const error = Object.assign(new Error('spawnSync rush ENOENT'), { code: 'ENOENT' });
      return { status: null, stdout: '', stderr: '', error };
    };
    const result = createWorktree(
      repo,
      { branch: 'feat/no-rush', warmClaude: false, shareStore: false },
      exec,
    );
    const detail = result.stages.find((s) => s.name === 'rush-install')?.detail ?? '';
    expect(detail).toMatch(/^spawnSync rush ENOENT · log: .*install\.log · engine: /);
    expect(result.install?.failure).toBeUndefined();
  });

  it('falls back to `rush install` (not install-run-rush.js) when the worktree has no install-run-rush.js', () => {
    // The install stage prefers common/scripts/install-run-rush.js when the
    // worktree checkout has it; this repo never tracks that file, so the
    // fallback branch (worktree.ts:131, exec('rush', ...)) must run instead.
    const calls: Array<{ bin: string; args: string[]; cwd: string }> = [];
    const exec: ProcessRunner = (bin, args, cwd) => {
      calls.push({ bin, args, cwd });
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };
    const result = createWorktree(
      repo,
      { branch: 'feat/rushfallback', warmClaude: false, shareStore: false },
      exec,
    );
    expect(result.ok).toBe(true);
    const rushCall = calls.find((c) => c.bin === 'rush');
    expect(rushCall).toBeDefined();
    expect(rushCall?.args).toEqual(['install', '--bypass-policy']);
    expect(rushCall?.cwd).toBe(result.worktreePath);
    // and install-run-rush.js (the node fallback) was never invoked
    expect(calls.some((c) => c.bin === process.execPath || c.bin === 'node')).toBe(false);
  });
});

describe('createWorktree (git-worktree-add failure branches, injected runner)', () => {
  it('a nonzero git exit fails the stage with the stderr tail (not a thrown exception)', () => {
    const exec: ProcessRunner = (bin, args) => {
      // Only the `worktree add` call fails — the orchestrator's probe calls
      // (prune, rev-parse) answer normally, as they would in real life.
      if (bin === 'git' && args[0] === 'worktree' && args[1] === 'add') {
        return {
          status: 1,
          stdout: '',
          stderr: "fatal: a branch named 'feat/gitfail' already exists",
        };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const result = createWorktree(
      repo,
      { branch: 'feat/gitfail', install: false, warmClaude: false },
      exec,
    );
    expect(result.ok).toBe(false);
    const stage = result.stages.find((s) => s.name === 'git-worktree-add');
    expect(stage?.ok).toBe(false);
    expect(stage?.detail).toContain("fatal: a branch named 'feat/gitfail' already exists");
    // the run never reaches later stages
    expect(result.stages).toHaveLength(1);
  });

  it('a spawn error (e.g. ENOENT — git not on PATH) fails the stage with the error message', () => {
    const exec: ProcessRunner = (bin, args) => {
      if (bin === 'git' && args[0] === 'worktree' && args[1] === 'add') {
        return { status: null, stdout: '', stderr: '', error: new Error('spawn git ENOENT') };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const result = createWorktree(
      repo,
      { branch: 'feat/gitspawnfail', install: false, warmClaude: false },
      exec,
    );
    expect(result.ok).toBe(false);
    const stage = result.stages.find((s) => s.name === 'git-worktree-add');
    expect(stage?.ok).toBe(false);
    expect(stage?.detail).toBe('spawn git ENOENT');
  });
});

describe('createWorktree (share-store-and-cache "already linked", injected runner)', () => {
  it('reports pre-existing real content truthfully as NOT shared (and does not clobber it)', () => {
    // common/temp/{pnpm-store,build-cache} are normally untracked (created
    // lazily and symlinked). If a fresh worktree checkout already has REAL
    // content at those paths — e.g. carried over via tracked content, as
    // simulated here — share-store-and-cache must not clobber it, and must
    // not lie about sharing: the detail says NOT shared (installs run cold).
    fs.mkdirSync(path.join(repo, 'common', 'temp', 'pnpm-store'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'common', 'temp', 'build-cache'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'common', 'temp', 'pnpm-store', '.gitkeep'), '');
    fs.writeFileSync(path.join(repo, 'common', 'temp', 'build-cache', '.gitkeep'), '');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync(
      'git',
      ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'seed shared-state dirs'],
      { cwd: repo },
    );

    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };
    const result = createWorktree(repo, { branch: 'feat/prelinked', warmClaude: false }, exec);
    expect(result.ok).toBe(true);
    const shareStage = result.stages.find((s) => s.name === 'share-store-and-cache');
    expect(shareStage?.ok).toBe(true);
    expect(shareStage?.detail).toContain('pre-existing content, NOT shared');
    // the tracked content survives untouched
    expect(
      fs.existsSync(path.join(result.worktreePath, 'common', 'temp', 'pnpm-store', '.gitkeep')),
    ).toBe(true);
  });

  it('reports "already linked" on a converge re-run whose links are healthy', () => {
    fs.mkdirSync(path.join(repo, 'common', 'temp', 'pnpm-store'), { recursive: true });
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };
    const first = createWorktree(repo, { branch: 'feat/relink', warmClaude: false }, exec);
    expect(first.ok).toBe(true);
    // No share setting: both folders link to the main checkout's own.
    expect(first.share?.map((f) => [f.target, f.configured, f.action])).toEqual([
      [path.join(repo, 'common', 'temp', 'pnpm-store'), false, 'linked'],
      [path.join(repo, 'common', 'temp', 'build-cache'), false, 'linked'],
    ]);
    const second = createWorktree(repo, { branch: 'feat/relink', warmClaude: false }, exec);
    expect(second.ok).toBe(true);
    expect(second.converged).toBe(true);
    const shareStage = second.stages.find((s) => s.name === 'share-store-and-cache');
    expect(shareStage?.detail).toBe('already linked');
  });

  it('repairs a dangling store link instead of failing on EEXIST', () => {
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };
    const first = createWorktree(repo, { branch: 'feat/dangle', warmClaude: false }, exec);
    expect(first.ok).toBe(true);
    // Break the link: point it at a path that no longer exists.
    const link = path.join(first.worktreePath, 'common', 'temp', 'pnpm-store');
    fs.rmSync(link);
    fs.symlinkSync(path.join(tmp, 'gone-away'), link, 'dir');
    const second = createWorktree(repo, { branch: 'feat/dangle', warmClaude: false }, exec);
    expect(second.ok).toBe(true);
    const shareStage = second.stages.find((s) => s.name === 'share-store-and-cache');
    expect(shareStage?.detail).toContain('linked');
    expect(fs.realpathSync(link)).toBe(
      fs.realpathSync(path.join(repo, 'common', 'temp', 'pnpm-store')),
    );
  });

  it('downgrades a symlink failure to a warning instead of failing the run', () => {
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };
    const spy = vi.spyOn(fs, 'symlinkSync').mockImplementation(() => {
      const err = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });
    try {
      const result = createWorktree(repo, { branch: 'feat/noshare', warmClaude: false }, exec);
      expect(result.ok).toBe(true); // sharing is an optimization, never a gate
      const shareStage = result.stages.find((s) => s.name === 'share-store-and-cache');
      expect(shareStage?.ok).toBe(true);
      expect(shareStage?.detail).toContain('sharing unavailable');
      expect(shareStage?.detail).toContain('installs will run cold');
    } finally {
      spy.mockRestore();
    }
  });

  it('links to the targets the options file names, and reports where', () => {
    const cache = path.join(tmp, 'per-user', 'build-cache');
    writeOptions(repo, { share: { pnpmStore: '../shared/pnpm-store', buildCache: cache } });
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };
    const result = createWorktree(repo, { branch: 'feat/targets', warmClaude: false }, exec);
    expect(result.ok).toBe(true);
    // Relative to the main checkout.
    const store = path.join(tmp, 'shared', 'pnpm-store');
    expect(result.share).toEqual([
      {
        folder: path.join('common', 'temp', 'pnpm-store'),
        target: store,
        configured: true,
        action: 'linked',
      },
      {
        folder: path.join('common', 'temp', 'build-cache'),
        target: cache,
        configured: true,
        action: 'linked',
      },
    ]);
    const linked = (folder: string): string =>
      fs.realpathSync(path.join(result.worktreePath, 'common', 'temp', folder));
    expect(linked('pnpm-store')).toBe(store);
    expect(linked('build-cache')).toBe(cache);
    const shareStage = result.stages.find((s) => s.name === 'share-store-and-cache');
    expect(shareStage?.detail).toContain(`build-cache → ${cache}`);
    // The main checkout's own folders were neither linked to nor created.
    expect(fs.existsSync(path.join(repo, 'common', 'temp', 'build-cache'))).toBe(false);
  });

  it('links nothing with shareStore false, whatever the options file names', () => {
    const cache = path.join(tmp, 'per-user', 'build-cache');
    writeOptions(repo, { share: { buildCache: cache } });
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };
    const result = createWorktree(
      repo,
      { branch: 'feat/unshared', warmClaude: false, shareStore: false },
      exec,
    );
    expect(result.ok).toBe(true);
    expect(result.stages.some((s) => s.name === 'share-store-and-cache')).toBe(false);
    expect(result.share).toBeUndefined();
    expect(fs.existsSync(cache)).toBe(false);
  });

  it('links a detached worktree to the same targets as a branch', () => {
    const cache = path.join(tmp, 'per-user', 'build-cache');
    writeOptions(repo, { share: { buildCache: cache } });
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };
    const result = createWorktree(
      repo,
      { detach: gitOid('HEAD'), name: 'review/targets', warmClaude: false },
      exec,
    );
    expect(result.ok).toBe(true);
    expect(result.detached?.name).toBe('review/targets');
    expect(result.share).toContainEqual({
      folder: path.join('common', 'temp', 'build-cache'),
      target: cache,
      configured: true,
      action: 'linked',
    });
    expect(fs.realpathSync(path.join(result.worktreePath, 'common', 'temp', 'build-cache'))).toBe(
      cache,
    );
  });
});

describe('createWorktree (hardening semantics, injected runner)', () => {
  it('passes the resolved full OID, never the user ref, to new-branch creation', () => {
    const originMain = gitOid('HEAD');
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', originMain], { cwd: repo });
    const calls: Array<{ bin: string; args: string[] }> = [];
    const exec: ProcessRunner = (bin, args, cwd) => {
      calls.push({ bin, args });
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };

    const result = createWorktree(
      repo,
      {
        branch: 'feat/full-oid',
        startPoint: 'origin/main',
        install: false,
        warmClaude: false,
      },
      exec,
    );

    expect(result.ok).toBe(true);
    const add = calls.find(
      (call) => call.bin === 'git' && call.args[0] === 'worktree' && call.args[1] === 'add',
    );
    expect(add?.args.at(-1)).toBe(originMain);
    expect(add?.args).not.toContain('origin/main');
  });

  it('runs claude-bootstrap BEFORE install, so a failed install never strands agent state', () => {
    const claudeJson = path.join(tmp, 'order-claude.json');
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }),
    );
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 1, stdout: 'ERR_PNPM_META_FETCH_FAIL registry unreachable', stderr: '' };
    };
    const result = createWorktree(
      repo,
      {
        branch: 'feat/order',
        shareStore: false,
        claudeJsonPath: claudeJson,
        claude: ALL_CLAUDE_STATE,
      },
      exec,
    );
    expect(result.ok).toBe(false); // install did fail
    expect(result.stages.map((s) => s.name)).toEqual([
      'resolve-base',
      'git-worktree-add',
      'claude-bootstrap',
      'rush-install',
    ]);
    // ...but the agent state landed anyway: a session can start and diagnose.
    expect(result.claudeSeed?.action).toBe('seeded');
    const parsed = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    expect(parsed.projects[result.worktreePath].hasTrustDialogAccepted).toBe(true);
  });

  it('forwards --to projects to rush install as repeatable filters', () => {
    const calls: Array<{ bin: string; args: string[] }> = [];
    const exec: ProcessRunner = (bin, args, cwd) => {
      calls.push({ bin, args });
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };
    const result = createWorktree(
      repo,
      { branch: 'feat/filtered', warmClaude: false, shareStore: false, to: ['@x/web', '@x/api'] },
      exec,
    );
    expect(result.ok).toBe(true);
    const install = calls.find((c) => c.bin === 'rush');
    expect(install?.args).toEqual([
      'install',
      '--bypass-policy',
      '--to',
      '@x/web',
      '--to',
      '@x/api',
    ]);
    const stage = result.stages.find((s) => s.name === 'rush-install');
    expect(stage?.detail).toContain('filtered: @x/web, @x/api');
  });

  it('retries git worktree add on transient lock contention', () => {
    let attempts = 0;
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git' && args[0] === 'worktree' && args[1] === 'add') {
        attempts += 1;
        if (attempts === 1) {
          return {
            status: 128,
            stdout: '',
            stderr: "fatal: Unable to create '/x/.git/packed-refs.lock': File exists.",
          };
        }
      }
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };
    const result = createWorktree(
      repo,
      { branch: 'feat/locked', install: false, warmClaude: false },
      exec,
    );
    expect(result.ok).toBe(true);
    expect(attempts).toBe(2); // first hit contention, retry succeeded
    expect(result.stages.find((s) => s.name === 'git-worktree-add')?.detail).toContain(
      "git worktree add retried after: fatal: Unable to create '/x/.git/packed-refs.lock': File exists.",
    );
  });

  // git makes a new branch before it adds the worktree, so a retry with -b
  // would fail on the branch the failed attempt left.
  it('checks out the branch a failed -b attempt made instead of retrying -b', () => {
    const adds: string[][] = [];
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git' && args[0] === 'worktree' && args[1] === 'add') {
        adds.push(args);
        if (adds.length === 1) {
          gitPassthrough(['branch', args[4]!, args[5]!], cwd);
          return {
            status: 128,
            stdout: '',
            stderr: "fatal: Unable to create '/x/.git/worktrees/y/index.lock': File exists.",
          };
        }
      }
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };

    const result = createWorktree(
      repo,
      { branch: 'feat/made', install: false, warmClaude: false },
      exec,
    );

    expect(result.ok).toBe(true);
    expect(adds.map((args) => args.includes('-b'))).toEqual([true, false]);
    expect(result.stages.find((s) => s.name === 'git-worktree-add')?.detail).toContain(
      'the failed attempt had made feat/made at its base; checked it out',
    );
  });

  it('refuses a branch that appeared at another commit during the retry', () => {
    const other = gitIn(repo, 'commit-tree', '-p', 'HEAD', '-m', 'other', 'HEAD^{tree}');
    let adds = 0;
    const exec: ProcessRunner = (bin, args, cwd) => {
      if (bin === 'git' && args[0] === 'worktree' && args[1] === 'add') {
        adds += 1;
        gitPassthrough(['branch', 'feat/raced', other], cwd);
        return { status: 128, stdout: '', stderr: 'fatal: cannot lock ref' };
      }
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };

    const result = createWorktree(
      repo,
      { branch: 'feat/raced', install: false, warmClaude: false },
      exec,
    );

    expect(result.ok).toBe(false);
    expect(adds).toBe(1);
    expect(result.stages.at(-1)?.detail).toContain(`feat/raced now exists at ${other}`);
    expect(gitOid('refs/heads/feat/raced')).toBe(other); // not ours to move
  });

  it('normalizes a relative/trailing-slash --from instead of deriving .worktrees inside the repo', () => {
    const previousCwd = process.cwd();
    process.chdir(repo);
    try {
      const result = createWorktree(repo, {
        branch: 'feat/relfrom',
        from: '.',
        install: false,
        warmClaude: false,
      });
      expect(result.ok).toBe(true);
      expect(result.worktreePath).toBe(
        path.join(fs.realpathSync(tmp), '.worktrees', 'myrepo', 'feat/relfrom'),
      );
      expect(result.worktreePath.startsWith(fs.realpathSync(repo) + path.sep)).toBe(false);
    } finally {
      process.chdir(previousCwd);
    }
  });
});

describe('createWorktree (non-Rush git repo — most of the family)', () => {
  it('creates the worktree and bootstraps state, skipping Rush stages legibly', () => {
    const plain = path.join(tmp, 'plainrepo');
    fs.mkdirSync(plain);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: plain });
    fs.writeFileSync(path.join(plain, 'README.md'), 'no rush here');
    execFileSync('git', ['add', '-A'], { cwd: plain });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: plain,
    });

    const claudeJson = path.join(tmp, 'plain-claude.json');
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({ projects: { [plain]: { hasTrustDialogAccepted: true } } }),
    );

    const result = createWorktree(plain, {
      branch: 'feat/plain',
      claudeJsonPath: claudeJson,
      claude: ALL_CLAUDE_STATE,
    });
    expect(result.ok).toBe(true);
    const install = result.stages.find((s) => s.name === 'rush-install');
    expect(install?.ok).toBe(true);
    expect(install?.detail).toContain('not a Rush workspace');
    expect(result.stages.some((s) => s.name === 'share-store-and-cache')).toBe(false);
    expect(result.claudeSeed?.action).toBe('seeded');
  });
});

describe('createWorktree --from a linked worktree (P1: mainRootOf remap must apply)', () => {
  it('resolves through the main checkout instead of nesting .worktrees', () => {
    // Build main repo + a linked worktree of it; then create a NEW worktree
    // passing the linked worktree as --from (the CI/cross-repo usage). The
    // output path must derive from the MAIN checkout, not nest under the
    // linked worktree, and state must seed from main.
    const main = path.join(tmp, 'mainrepo');
    fs.mkdirSync(main);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: main });
    fs.writeFileSync(path.join(main, 'rush.json'), '{"projects": []}');
    execFileSync('git', ['add', '-A'], { cwd: main });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: main,
    });
    const linked = path.join(tmp, '.worktrees', 'mainrepo', 'feat-a');
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    execFileSync('git', ['worktree', 'add', linked, '-b', 'feat/a'], { cwd: main });

    const claudeJson = path.join(tmp, 'claude.json');
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({ projects: { [main]: { hasTrustDialogAccepted: true } } }),
    );

    // Simulate the cli path: sourceRoot already resolved to main, but --from is raw linked.
    const result = createWorktree(main, {
      branch: 'feat/b',
      from: linked,
      install: false,
      claudeJsonPath: claudeJson,
      claude: ALL_CLAUDE_STATE,
    });
    expect(result.ok).toBe(true);
    // NOT nested: must be <tmp>/.worktrees/mainrepo/feat/b, never .../feat-a/.worktrees/...
    expect(result.worktreePath).toBe(path.join(tmp, '.worktrees', 'mainrepo', 'feat/b'));
    expect(result.worktreePath).not.toContain('feat-a');
    // state seeded from main (which has an entry), proving `from` remapped to main
    expect(result.claudeSeed?.action).toBe('seeded');
    const parsed = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    expect(parsed.projects[result.worktreePath].hasTrustDialogAccepted).toBe(true);
  });
});

function writeOptions(root: string, options: unknown): void {
  const file = path.join(root, PLUGIN_OPTIONS_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(options));
}

function ignoreWorktrees(): void {
  commitFile('.gitignore', '.worktrees/\n', 'ignore worktrees');
}

// Failure class: agent approvals copied into a new path the user never
// approved. Copying is opt-in, key by key, and nothing else may travel.
describe('claude-bootstrap is opt-in', () => {
  function plantClaudeState(): string {
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.claude', 'settings.local.json'),
      '{"permissions":{"allow":["Bash(x)"]}}',
    );
    const claudeJson = path.join(tmp, 'claude.json');
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({
        projects: {
          [fs.realpathSync(repo)]: {
            hasTrustDialogAccepted: true,
            allowedTools: ['Bash(rm -rf *)'],
            enabledMcpjsonServers: ['everything'],
          },
        },
      }),
    );
    return claudeJson;
  }

  it('copies nothing and leaves ~/.claude.json byte-identical without an options file', () => {
    const claudeJson = plantClaudeState();
    const before = fs.readFileSync(claudeJson);
    const result = createWorktree(repo, {
      branch: 'feat/no-opt-in',
      install: false,
      claudeJsonPath: claudeJson,
    });
    expect(result.ok).toBe(true);
    const stage = result.stages.find((s) => s.name === 'claude-bootstrap');
    expect(stage?.detail).toContain('not opted in, nothing copied');
    expect(stage?.detail).toContain(PLUGIN_OPTIONS_FILE);
    expect(result.claudeSeed?.action).toBe('skipped');
    expect(result.settingsCopy?.action).toBe('skipped');
    expect(fs.readFileSync(claudeJson).equals(before)).toBe(true);
    expect(fs.existsSync(path.join(result.worktreePath, '.claude', 'settings.local.json'))).toBe(
      false,
    );
  });

  it('copies exactly the allowlisted keys, and settings.local only when asked', () => {
    const claudeJson = plantClaudeState();
    writeOptions(repo, { claude: { seedKeys: ['hasTrustDialogAccepted'] } });
    const result = createWorktree(repo, {
      branch: 'feat/trust-only',
      install: false,
      claudeJsonPath: claudeJson,
    });
    expect(result.ok).toBe(true);
    expect(result.claudeSeed?.seededKeys).toEqual(['hasTrustDialogAccepted']);
    const entry = JSON.parse(fs.readFileSync(claudeJson, 'utf8')).projects[result.worktreePath];
    expect(entry).toEqual({ hasTrustDialogAccepted: true });
    expect(fs.existsSync(path.join(result.worktreePath, '.claude', 'settings.local.json'))).toBe(
      false,
    );
  });

  it('--no-warm-claude wins over an options file that opts in', () => {
    const claudeJson = plantClaudeState();
    writeOptions(repo, { claude: { seedKeys: [...SEEDABLE_KEYS], copySettingsLocal: true } });
    const before = fs.readFileSync(claudeJson);
    const result = createWorktree(repo, {
      branch: 'feat/suppressed',
      install: false,
      warmClaude: false,
      claudeJsonPath: claudeJson,
    });
    expect(result.ok).toBe(true);
    expect(result.stages.map((s) => s.name)).not.toContain('claude-bootstrap');
    expect(fs.readFileSync(claudeJson).equals(before)).toBe(true);
  });

  it('a malformed options file stops the create before anything changes', () => {
    writeOptions(repo, { claude: { seedKeys: ['everything'] } });
    expect(() => createWorktree(repo, { branch: 'feat/bad-options', install: false })).toThrow(
      UsageError,
    );
    expect(fs.existsSync(path.join(tmp, '.worktrees'))).toBe(false);
    expect(
      execFileSync('git', ['branch', '--list', 'feat/bad-options'], {
        cwd: repo,
        encoding: 'utf8',
      }),
    ).toBe('');
  });
});

// Failure class: a worktree at the wrong depth. Tooling that links into
// node_modules with relative paths only works at the depth it was built for.
describe('layout', () => {
  it('in-repo puts the worktree at <repo>/.worktrees/<branch> and leaves the source clean', () => {
    ignoreWorktrees();
    const result = createWorktree(repo, {
      branch: 'feat/inside',
      install: false,
      layout: 'in-repo',
    });
    expect(result.ok).toBe(true);
    expect(result.layout).toBe('in-repo');
    expect(result.worktreePath).toBe(
      path.join(fs.realpathSync(repo), '.worktrees', 'feat', 'inside'),
    );
    expect(fs.existsSync(path.join(result.worktreePath, '.git'))).toBe(true);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' })).toBe(
      '',
    );
  });

  it('reads the layout from the options file when no flag is given', () => {
    ignoreWorktrees();
    writeOptions(repo, { layout: 'in-repo' });
    commitFile(
      PLUGIN_OPTIONS_FILE,
      fs.readFileSync(path.join(repo, PLUGIN_OPTIONS_FILE), 'utf8'),
      'opts',
    );
    const result = createWorktree(repo, { branch: 'feat/from-file', install: false });
    expect(result.ok).toBe(true);
    expect(result.worktreePath).toBe(
      path.join(fs.realpathSync(repo), '.worktrees', 'feat', 'from-file'),
    );
  });

  it('an explicit layout overrides the options file', () => {
    writeOptions(repo, { layout: 'in-repo' });
    const result = createWorktree(repo, {
      branch: 'feat/override',
      install: false,
      layout: 'sibling',
    });
    expect(result.ok).toBe(true);
    expect(result.worktreePath).toBe(
      path.join(path.dirname(fs.realpathSync(repo)), '.worktrees', 'myrepo', 'feat', 'override'),
    );
  });

  it('in-repo refuses, before any mutation, when the repo does not ignore .worktrees/', () => {
    const result = createWorktree(repo, {
      branch: 'feat/unignored',
      install: false,
      layout: 'in-repo',
    });
    expect(result.ok).toBe(false);
    expect(result.stages.map((s) => s.name)).toEqual(['git-worktree-add']);
    expect(result.stages[0]!.detail).toContain('add ".worktrees/" to its .gitignore');
    expect(fs.existsSync(path.join(repo, '.worktrees'))).toBe(false);
    expect(
      execFileSync('git', ['branch', '--list', 'feat/unignored'], { cwd: repo, encoding: 'utf8' }),
    ).toBe('');
  });

  it('resolves to the main checkout when run from inside an in-repo worktree', () => {
    ignoreWorktrees();
    const first = createWorktree(repo, { branch: 'feat/a', install: false, layout: 'in-repo' });
    expect(first.ok).toBe(true);
    const second = createWorktree(first.worktreePath, {
      branch: 'feat/b',
      install: false,
      layout: 'in-repo',
    });
    expect(second.ok).toBe(true);
    expect(second.worktreePath).toBe(path.join(fs.realpathSync(repo), '.worktrees', 'feat', 'b'));
  });
});

/** Working trees git lists, by path. */
function listedWorktrees(): string[] {
  return gitIn(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

// Failure class: create drops registrations it has no business with (the
// repo-wide prune it used to run), or cannot re-add over one it should clear.
describe('createWorktree (scoped deregistration, real git)', () => {
  it('leaves an unrelated stale registration alone', () => {
    const unreachable = path.join(tmp, 'on-an-unmounted-volume');
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'feat/elsewhere', unreachable);
    fs.rmSync(unreachable, { recursive: true, force: true });

    const created = createWorktree(repo, { branch: 'feat/new', install: false, warmClaude: false });

    expect(created.ok).toBe(true);
    expect(listedWorktrees().toSorted()).toEqual(
      [repo, unreachable, created.worktreePath].toSorted(),
    );
  });

  it("clears the target path's own stale registration so the add converges", () => {
    const first = createWorktree(repo, { branch: 'feat/redo', install: false, warmClaude: false });
    fs.rmSync(first.worktreePath, { recursive: true, force: true });

    const second = createWorktree(repo, { branch: 'feat/redo', install: false, warmClaude: false });

    expect(second.ok).toBe(true);
    expect(second.stages.find((s) => s.name === 'git-worktree-add')?.detail).toContain(
      `deregistered the stale worktree at ${first.worktreePath}`,
    );
    expect(fs.existsSync(path.join(second.worktreePath, 'rush.json'))).toBe(true);
  });

  it('clears a stale worktree elsewhere that still holds the branch', () => {
    const elsewhere = path.join(tmp, 'old-place');
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'feat/held', elsewhere);
    fs.rmSync(elsewhere, { recursive: true, force: true });

    const created = createWorktree(repo, {
      branch: 'feat/held',
      install: false,
      warmClaude: false,
    });

    expect(created.ok).toBe(true);
    expect(listedWorktrees().toSorted()).toEqual([repo, created.worktreePath].toSorted());
  });

  it('keeps a locked stale registration, and git then refuses the add', () => {
    const first = createWorktree(repo, {
      branch: 'feat/pinned',
      install: false,
      warmClaude: false,
    });
    gitIn(repo, 'worktree', 'lock', first.worktreePath);
    fs.rmSync(first.worktreePath, { recursive: true, force: true });

    const second = createWorktree(repo, {
      branch: 'feat/pinned',
      install: false,
      warmClaude: false,
    });

    expect(second.ok).toBe(false);
    expect(second.stages.at(-1)?.detail).toContain(
      `kept the registration of ${first.worktreePath} (locked)`,
    );
    expect(listedWorktrees()).toContain(first.worktreePath);
  });
});

// Failure class: one registration whose commondir is empty (an add that died
// mid-write) makes every later git worktree add fail, and the plugin gave up
// on the first attempt where the hook's fallback succeeded.
describe('createWorktree (half-written registration, real git)', () => {
  function configGet(key: string): string | undefined {
    try {
      return gitIn(repo, 'config', '--local', '--get', key);
    } catch {
      return undefined;
    }
  }
  /** What an add that died after creating `commondir`, before writing it,
   * leaves: a registration whose tree never appeared. */
  function plantHalfWritten(id: string, locked?: string): string {
    const adminDir = path.join(repo, '.git', 'worktrees', id);
    fs.mkdirSync(adminDir, { recursive: true });
    // First, as git's add writes it, so a prune never sees this one unlocked.
    if (locked !== undefined) fs.writeFileSync(path.join(adminDir, 'locked'), locked);
    fs.writeFileSync(
      path.join(adminDir, 'gitdir'),
      `${path.join(tmp, 'never-made', id, '.git')}\n`,
    );
    fs.writeFileSync(path.join(adminDir, 'HEAD'), `${gitOid('HEAD')}\n`);
    fs.writeFileSync(path.join(adminDir, 'commondir'), '');
    return adminDir;
  }

  it('deletes a half-written registration git would prune, then retries the add', () => {
    const base = gitOid('HEAD');
    const ghost = plantHalfWritten('ghost-1');
    // The fault, in git itself: every command that lists worktrees dies on it.
    expect(() => gitIn(repo, 'worktree', 'list')).toThrow(/failed to read .*commondir/);

    const created = createWorktree(repo, {
      branch: 'feat/after-ghost',
      install: false,
      warmClaude: false,
    });

    expect(created.ok).toBe(true);
    expect(fs.existsSync(ghost)).toBe(false);
    expect(gitOid('refs/heads/feat/after-ghost')).toBe(base);
    expect(fs.existsSync(path.join(created.worktreePath, 'rush.json'))).toBe(true);
    const detail = created.stages.find((s) => s.name === 'git-worktree-add')!.detail;
    expect(detail).toContain('git worktree add retried after: fatal: failed to read');
    expect(detail).toContain(`deleted the half-written registration ${ghost}`);
    expect(detail).toContain('the failed attempt had made feat/after-ghost at its base');
    expect(configGet('branch.feat/after-ghost.worktreeBaseOid')).toBe(base);
  });

  it('keeps a locked half-written registration, which an add may still be writing', () => {
    const ghost = plantHalfWritten('ghost-2', 'initializing');

    const created = createWorktree(repo, {
      branch: 'feat/blocked',
      install: false,
      warmClaude: false,
    });

    expect(created.ok).toBe(false);
    expect(fs.existsSync(path.join(ghost, 'commondir'))).toBe(true);
    const detail = created.stages.at(-1)!.detail;
    expect(detail).toContain(`${ghost} is half-written (its commondir is empty) and locked`);
    expect(detail).toContain('git worktree add retried after: fatal: failed to read');
  });
});

/** A `@microsoft/rush` package folder with its launcher script. */
function rushPackage(folder: string): string {
  const bin = path.join(folder, 'bin', 'rush');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '');
  fs.writeFileSync(path.join(folder, 'package.json'), '{"name":"@microsoft/rush"}');
  return bin;
}

// Failure class: every create pays an npm install of the Rush engine that
// the source checkout (or the running command) already has.
describe('createWorktree (Rush engine reuse, recording runner)', () => {
  const VERSION = '5.177.2';
  beforeEach(() => {
    fs.writeFileSync(
      path.join(repo, 'rush.json'),
      `{ "rushVersion": "${VERSION}", "projects": [] }`,
    );
    fs.mkdirSync(path.join(repo, 'common', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'common', 'scripts', 'install-run-rush.js'), '// stub');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-qm', 'rush scripts');
  });

  function recordingRunner(): {
    exec: ProcessRunner;
    installs: Array<{ bin: string; args: string[]; env?: Record<string, string> }>;
  } {
    const installs: Array<{ bin: string; args: string[]; env?: Record<string, string> }> = [];
    const exec: ProcessRunner = (bin, args, cwd, options) => {
      if (bin === 'git') return gitPassthrough(args, cwd);
      installs.push({ bin, args, ...(options?.env ? { env: options.env } : {}) });
      return { status: 0, stdout: '', stderr: '' };
    };
    return { exec, installs };
  }

  it("runs the source checkout's installed engine in place of a bootstrap", () => {
    const folder = path.join(repo, 'common', 'temp', 'install-run', `@microsoft+rush@${VERSION}`);
    const engineBin = rushPackage(path.join(folder, 'node_modules', '@microsoft', 'rush'));
    fs.writeFileSync(path.join(folder, 'installed.flag'), process.version);
    const { exec, installs } = recordingRunner();

    const result = createWorktree(
      repo,
      { branch: 'feat/reuse', warmClaude: false, shareStore: false },
      exec,
    );

    expect(result.ok).toBe(true);
    expect(result.engine?.kind).toBe('source-checkout');
    expect(installs).toHaveLength(1);
    expect(installs[0]!.bin).toBe(process.execPath);
    expect(installs[0]!.args).toEqual([engineBin, 'install', '--bypass-policy']);
    expect(installs[0]!.env?.PATH?.split(path.delimiter)[0]).toBe(
      path.join(folder, 'node_modules', '.bin'),
    );
    expect(result.stages.at(-1)?.detail).toContain("engine: the source checkout's Rush");
  });

  it('runs the launcher of the Rush running this command when the versions match', () => {
    const launcher = rushPackage(path.join(tmp, 'global', 'node_modules', '@microsoft', 'rush'));
    const { exec, installs } = recordingRunner();

    const result = createWorktree(
      repo,
      {
        branch: 'feat/invoking',
        warmClaude: false,
        shareStore: false,
        invokingRush: { entry: launcher, repoRoot: repo },
      },
      exec,
    );

    expect(result.ok).toBe(true);
    expect(result.engine?.kind).toBe('invoking-rush');
    expect(installs[0]!.args).toEqual([launcher, 'install', '--bypass-policy']);
  });

  it('bootstraps with install-run-rush.js when no engine can be reused', () => {
    const { exec, installs } = recordingRunner();

    const result = createWorktree(
      repo,
      { branch: 'feat/cold', warmClaude: false, shareStore: false },
      exec,
    );

    expect(result.engine?.kind).toBe('bootstrap');
    expect(installs[0]!.args[0]).toBe(
      path.join(result.worktreePath, 'common', 'scripts', 'install-run-rush.js'),
    );
  });

  it('run from a linked worktree, reuses its engine ahead of the main checkout', () => {
    const engineIn = (root: string): { folder: string; bin: string } => {
      const folder = path.join(root, 'common', 'temp', 'install-run', `@microsoft+rush@${VERSION}`);
      const bin = rushPackage(path.join(folder, 'node_modules', '@microsoft', 'rush'));
      fs.writeFileSync(path.join(folder, 'installed.flag'), process.version);
      return { folder, bin };
    };
    const linked = path.join(tmp, 'linked-running');
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'feat/running', linked);
    engineIn(repo);
    const running = engineIn(linked);
    const { exec, installs } = recordingRunner();

    const result = createWorktree(
      linked,
      { branch: 'feat/from-linked', warmClaude: false, shareStore: false },
      exec,
    );

    expect(result.ok).toBe(true);
    expect(result.engine).toEqual({
      kind: 'source-checkout',
      detail: `the running checkout's Rush ${VERSION} (${running.folder})`,
    });
    expect(installs[0]!.args).toEqual([running.bin, 'install', '--bypass-policy']);
    // The worktree itself still derives from the main checkout.
    expect(result.worktreePath.startsWith(linked)).toBe(false);
  });
});

/** The repository's branches, one ref per line. */
function branchRefs(): string {
  return gitIn(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads');
}

/** Whether a checkout's HEAD is detached: `git symbolic-ref -q HEAD` then
 * exits 1 and prints nothing. */
function isDetached(cwd: string): boolean {
  return gitPassthrough(['symbolic-ref', '-q', 'HEAD'], cwd).status === 1;
}

describe('createWorktree (detached at a commit)', () => {
  it('checks the commit out with no branch, and installs it like any other worktree', () => {
    const calls: Array<{ bin: string; args: string[]; cwd: string }> = [];
    const exec: ProcessRunner = (bin, args, cwd) => {
      calls.push({ bin, args, cwd });
      if (bin === 'git') return gitPassthrough(args, cwd);
      return { status: 0, stdout: '', stderr: '' };
    };
    fs.mkdirSync(path.join(repo, 'common', 'temp', 'pnpm-store'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'common', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'common', 'scripts', 'install-run-rush.js'), '// stub');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-qm', 'scripts');
    const reviewed = gitOid('HEAD');
    // The source moves on; the worktree stays at the commit it was asked for.
    commitFile('later.txt', 'later', 'later');
    const before = branchRefs();

    const result = createWorktree(
      repo,
      { detach: reviewed, name: 'review/scripts', warmClaude: false },
      exec,
    );

    expect(result.ok).toBe(true);
    expect(result.stages.map((s) => s.name)).toEqual([
      'git-worktree-add',
      'share-store-and-cache',
      'rush-install',
    ]);
    expect(result.worktreePath).toBe(path.join(tmp, '.worktrees', 'myrepo', 'review/scripts'));
    expect(result.branch).toBeUndefined();
    expect(result.base).toBeUndefined();
    expect(result.detached).toEqual({
      name: 'review/scripts',
      commit: reviewed,
      oid: reviewed,
      baseRecorded: false,
    });
    expect(isDetached(result.worktreePath)).toBe(true);
    expect(gitOid('HEAD', result.worktreePath)).toBe(reviewed);
    expect(branchRefs()).toBe(before);
    const adds = calls.filter((c) => c.args[0] === 'worktree' && c.args[1] === 'add');
    expect(adds.map((c) => c.args)).toEqual([
      ['worktree', 'add', '--detach', result.worktreePath, reviewed],
    ]);
    const install = calls.find((c) => c.bin === process.execPath);
    expect(install?.args).toContain('install');
    expect(install?.cwd).toBe(result.worktreePath);
    expect(result.stages[0]!.detail).toBe(
      `${result.worktreePath} · detached at ${reviewed} @ ${reviewed} · no base recorded (a detached worktree has no branch to record it on)`,
    );
    expect(formatReport(result)).toContain(
      `worktree review/scripts (detached at ${reviewed.slice(0, 12)}) → ${result.worktreePath}`,
    );
  });

  it('rejects a commit that does not resolve, or a tree, before creating anything', () => {
    for (const commit of ['no-such-ref', gitOid('HEAD^{tree}')]) {
      const create = () =>
        createWorktree(repo, {
          detach: commit,
          name: 'review/bad',
          install: false,
          warmClaude: false,
        });
      expect(create, commit).toThrow(UsageError);
      expect(create).toThrow(`--detach "${commit}" does not resolve to one unambiguous commit`);
    }
    expect(fs.existsSync(path.join(tmp, '.worktrees'))).toBe(false);
    expect(gitIn(repo, 'worktree', 'list', '--porcelain')).not.toContain('review');
  });

  it('converges on the same commit, however it is named, and never moves HEAD to another', () => {
    const first = gitOid('HEAD');
    const options = { name: 'bisect/good', install: false, warmClaude: false };
    const created = createWorktree(repo, { ...options, detach: first });
    expect(created.ok).toBe(true);
    expect(created.converged).toBe(false);

    const again = createWorktree(repo, { ...options, detach: 'main' });
    expect(again.ok).toBe(true);
    expect(again.converged).toBe(true);
    expect(again.stages[0]!.detail).toBe(
      `${created.worktreePath} already exists detached at ${first} — converging · no base recorded (a detached worktree has no branch to record it on)`,
    );

    const later = commitFile('later.txt', 'later', 'later');
    const moved = createWorktree(repo, { ...options, detach: later });
    expect(moved.ok).toBe(false);
    expect(moved.converged).toBe(false);
    expect(moved.stages.map((s) => s.name)).toEqual(['git-worktree-add']);
    expect(moved.stages[0]!.detail).toBe(
      `${created.worktreePath} is detached at ${first}, not at ${later}, and its HEAD is left there — remove it or pick another name`,
    );
    expect(gitOid('HEAD', created.worktreePath)).toBe(first);
    expect(isDetached(created.worktreePath)).toBe(true);
  });

  it('refuses a name whose path holds a worktree on a branch', () => {
    const branch = 'review/taken';
    const held = createWorktree(repo, { branch, install: false, warmClaude: false });

    const refused = createWorktree(repo, {
      detach: 'HEAD',
      name: branch,
      install: false,
      warmClaude: false,
    });

    expect(refused.ok).toBe(false);
    expect(refused.stages[0]!.detail).toBe(
      `${held.worktreePath} holds branch "review/taken", not a detached HEAD — remove it or pick another name`,
    );
    expect(gitIn(held.worktreePath, 'symbolic-ref', 'HEAD')).toBe('refs/heads/review/taken');
  });

  it("resolves --detach in the checkout it runs in, so HEAD there is that checkout's", () => {
    const quiet = { install: false, warmClaude: false };
    const linked = createWorktree(repo, { ...quiet, branch: 'feat/ahead' });
    expect(linked.ok).toBe(true);
    fs.writeFileSync(path.join(linked.worktreePath, 'ahead.txt'), 'ahead');
    gitIn(linked.worktreePath, 'add', 'ahead.txt');
    gitIn(linked.worktreePath, 'commit', '-qm', 'ahead');
    const ahead = gitOid('HEAD', linked.worktreePath);
    expect(ahead).not.toBe(gitOid('HEAD'));

    const snapshot = createWorktree(linked.worktreePath, {
      ...quiet,
      detach: 'HEAD',
      name: 'review/ahead',
    });

    expect(snapshot.ok).toBe(true);
    expect(snapshot.detached?.oid).toBe(ahead);
    expect(gitOid('HEAD', snapshot.worktreePath)).toBe(ahead);
  });

  it('refuses a path inside another worktree, before creating anything', () => {
    const quiet = { install: false, warmClaude: false };
    const outer = createWorktree(repo, { ...quiet, branch: 'feat/x' });
    expect(outer.ok).toBe(true);

    // A detached name inside a branch worktree.
    const inside = createWorktree(repo, { ...quiet, detach: 'HEAD', name: 'feat/x/bench' });
    expect(inside.ok).toBe(false);
    expect(inside.stages.map((s) => s.name)).toEqual(['git-worktree-add']);
    expect(inside.stages[0]!.detail).toBe(
      `${inside.worktreePath} would be inside the worktree at ${outer.worktreePath} — pick another name`,
    );
    expect(fs.existsSync(inside.worktreePath)).toBe(false);
    expect(gitIn(outer.worktreePath, 'status', '--porcelain')).toBe('');

    // A detached name around one: its folder exists, so it is refused as any
    // existing path that is not a worktree is.
    const around = createWorktree(repo, { ...quiet, detach: 'HEAD', name: 'feat' });
    expect(around.ok).toBe(false);
    expect(around.stages[0]!.detail).toBe(
      `${around.worktreePath} exists but is not a git worktree — remove it or pick another name`,
    );
    // A branch inside a detached one.
    const detached = createWorktree(repo, { ...quiet, detach: 'HEAD', name: 'bench' });
    expect(detached.ok).toBe(true);
    const branchInside = createWorktree(repo, { ...quiet, branch: 'bench/y' });
    expect(branchInside.ok).toBe(false);
    expect(branchInside.stages.map((s) => s.name)).toEqual(['git-worktree-add']);
    expect(branchInside.stages[0]!.detail).toBe(
      `${branchInside.worktreePath} would be inside the worktree at ${detached.worktreePath} — pick another branch`,
    );
    expect(gitIn(repo, 'branch', '--list', 'bench/y')).toBe('');
  });

  it('refuses every option a detached create cannot take, before reading anything', () => {
    const cases: Array<[CreateOptions, string]> = [
      [{ detach: 'x', branch: 'feat/x' }, '--detach and --branch are mutually exclusive'],
      [{ detach: 'x', startPoint: 'x' }, '--detach and --start-point are mutually exclusive'],
      [{ detach: 'x', base: 'main' }, '--detach and --base are mutually exclusive'],
      [{ detach: 'x' }, '--detach needs --name <name> for the worktree directory'],
      [{ branch: 'feat/x', name: 'r/x' }, '--name is valid only with --detach'],
      [{ detach: 'x', name: '../escape' }, 'worktree name "../escape"'],
    ];
    for (const [options, message] of cases) {
      const create = () => createWorktree(repo, { install: false, ...options });
      expect(create, message).toThrow(UsageError);
      expect(create).toThrow(message);
    }
    expect(fs.existsSync(path.join(tmp, '.worktrees'))).toBe(false);
  });
});
