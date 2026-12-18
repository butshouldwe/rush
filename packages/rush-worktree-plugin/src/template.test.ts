import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PLUGIN_OPTIONS_FILE } from './pluginOptions.js';
import type { ProcessRunner } from './stages.js';
import { realTmpDir } from './testing/realTmpDir.js';
import {
  acquireReader,
  acquireWriterLock,
  drainReaders,
  readStamp,
  refreshTemplate,
  removeTemplate,
  REFRESH_BACKOFF_MS,
  templatePathsOf,
  templateStatus,
  type SpawnRefresh,
  type TemplatePaths,
} from './template.js';
import { createWorktree } from './worktree.js';

const RUSH_VERSION = '5.182.1';
const PNPM_VERSION = '10.30.3';

function gitPassthrough(
  args: string[],
  cwd: string,
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: unknown; stderr?: unknown };
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
    };
  }
}

function write(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function link(target: string, at: string): void {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  if (fs.lstatSync(at, { throwIfNoEntry: false }) === undefined) fs.symlinkSync(target, at);
}

let tmp: string;
let repo: string;
let store: string;

/**
 * What `pnpm install` on the global virtual store leaves in `checkout`, in
 * miniature: project links into `<store>/links` (relative, so their text
 * depends on the checkout's depth), a workspace link, bin shims and
 * workspace state that name the checkout by absolute path, the hidden
 * hoisting folder, the modules manifest and Rush's marker. Run again in a
 * copy, it rewrites every file that names a checkout, as a relink does;
 * `keepStale` names a shim it leaves alone.
 */
function fakeInstall(checkout: string, keepStale?: string): void {
  const root = fs.realpathSync(checkout);
  const temp = path.join(root, 'common', 'temp');
  const modules = path.join(temp, 'node_modules');
  const linksDir = path.join(store, 'links');
  write(
    path.join(temp, 'pnpm-workspace.yaml'),
    "packages:\n  - ../../projects/a\n  - '../../projects/b'\n# a comment\ncatalog:\n  x: 1\n",
  );
  fs.mkdirSync(path.join(linksDir, 'dep@1', 'node_modules', 'dep'), { recursive: true });
  link(
    path.relative(
      path.join(root, 'projects', 'a', 'node_modules'),
      path.join(linksDir, 'dep@1', 'node_modules', 'dep'),
    ),
    path.join(root, 'projects', 'a', 'node_modules', 'dep'),
  );
  link('../../b', path.join(root, 'projects', 'a', 'node_modules', 'b'));
  write(path.join(modules, '.pnpm', 'lock.yaml'), 'lockfileVersion: 9.0\n');
  write(path.join(modules, '.pnpm', 'node_modules', 'hoisted', 'index.js'), '');
  const shims = [
    path.join(modules, '.bin', 'tool'),
    path.join(root, 'projects', 'a', 'node_modules', '.bin', 'dep'),
  ];
  for (const shim of shims) {
    if (keepStale !== undefined && shim.endsWith(keepStale) && fs.existsSync(shim)) continue;
    write(shim, `#!/bin/sh\nNODE_PATH="${modules}/.pnpm/node_modules" exec node "$@"\n`);
  }
  write(
    path.join(modules, '.pnpm-workspace-state-v1.json'),
    JSON.stringify({ projects: { [path.join(root, 'projects', 'a')]: { name: 'a' } } }),
  );
  write(
    path.join(modules, '.modules.yaml'),
    `${JSON.stringify(
      {
        layoutVersion: 5,
        nodeLinker: 'isolated',
        storeDir: store,
        virtualStoreDir: path.relative(modules, linksDir),
      },
      null,
      2,
    )}\n`,
  );
  write(
    path.join(temp, 'last-install.flag'),
    JSON.stringify({
      node: process.versions.node,
      packageManager: 'pnpm',
      packageManagerVersion: PNPM_VERSION,
      rushJsonFolder: root,
      storePath: '',
      workspaces: true,
    }),
  );
}

/** Runs git for real and fakes `rush install` with `fakeInstall`. */
function runner(
  calls: string[] = [],
  install: (cwd: string, attempt: number) => number = (cwd) => {
    fakeInstall(cwd);
    return 0;
  },
): ProcessRunner {
  let attempts = 0;
  return (bin, args, cwd) => {
    if (bin === 'git') return gitPassthrough(args, cwd);
    calls.push(`${bin} ${args.join(' ')} @ ${cwd}`);
    attempts += 1;
    const status = install(cwd, attempts);
    return { status, stdout: status === 0 ? '' : 'ERR_PNPM_SOMETHING', stderr: '' };
  };
}

function commitAll(message: string): void {
  gitPassthrough(['add', '-A'], repo);
  gitPassthrough(['commit', '-qm', message], repo);
}

function writeOptions(options: unknown): void {
  write(path.join(repo, PLUGIN_OPTIONS_FILE), JSON.stringify(options));
  commitAll('options');
}

beforeEach(() => {
  tmp = realTmpDir('worktree-template-');
  repo = path.join(tmp, 'myrepo');
  store = path.join(tmp, 'global-store', 'v10');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  write(
    path.join(repo, 'rush.json'),
    JSON.stringify({
      rushVersion: RUSH_VERSION,
      pnpmVersion: PNPM_VERSION,
      projects: [
        { packageName: 'a', projectFolder: 'projects/a' },
        { packageName: 'b', projectFolder: 'projects/b' },
      ],
    }),
  );
  write(path.join(repo, 'projects', 'a', 'package.json'), '{"name":"a"}');
  write(path.join(repo, 'projects', 'b', 'package.json'), '{"name":"b"}');
  write(path.join(repo, 'common', 'config', 'rush', 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  write(path.join(repo, '.gitignore'), 'common/temp/\nnode_modules/\n');
  commitAll('init');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function paths(): TemplatePaths {
  return templatePathsOf(repo)!;
}

describe('refreshTemplate', () => {
  it('adds a locked, detached worktree under .git, installs it and stamps it', () => {
    const calls: string[] = [];
    const result = refreshTemplate(repo, {}, runner(calls));
    expect(result.stages.map((s) => [s.name, s.ok])).toEqual([
      ['template-lock', true],
      ['resolve-base', true],
      ['template-checkout', true],
      ['share-store-and-cache', true],
      ['rush-install', true],
      ['template-stamp', true],
    ]);
    expect(result.ok).toBe(true);
    const p = paths();
    expect(result.templatePath).toBe(p.tree);
    expect(p.tree.startsWith(path.join(repo, '.git') + path.sep)).toBe(true);
    expect(calls).toEqual([`rush install --bypass-policy @ ${p.tree}`]);
    const listed = gitPassthrough(['worktree', 'list', '--porcelain'], repo).stdout;
    expect(listed).toContain(`worktree ${p.tree}`);
    expect(listed).toMatch(/detached\nlocked rush-worktree-plugin template/);
    const stamp = readStamp(p)!;
    expect(stamp).toMatchObject({
      commit: gitPassthrough(['rev-parse', 'HEAD'], repo).stdout.trim(),
      ref: 'HEAD',
      rushVersion: RUSH_VERSION,
      pnpmVersion: PNPM_VERSION,
      node: process.versions.node,
      hydratable: true,
      lockfileSha256: createHash('sha256').update('lockfileVersion: 9.0\n').digest('hex'),
    });
    // The source checkout is untouched.
    expect(gitPassthrough(['status', '--porcelain'], repo).stdout).toBe('');
  });

  it('moves an existing template to the new base in place and re-stamps it', () => {
    refreshTemplate(repo, {}, runner());
    write(
      path.join(repo, 'common', 'config', 'rush', 'pnpm-lock.yaml'),
      'lockfileVersion: 9.0\n# v2\n',
    );
    commitAll('lockfile v2');
    const head = gitPassthrough(['rev-parse', 'HEAD'], repo).stdout.trim();
    const result = refreshTemplate(repo, {}, runner());
    expect(result.ok).toBe(true);
    expect(result.stages.find((s) => s.name === 'template-checkout')!.detail).toBe(
      `moved to ${head}`,
    );
    expect(gitPassthrough(['rev-parse', 'HEAD'], paths().tree).stdout.trim()).toBe(head);
    expect(readStamp(paths())!.commit).toBe(head);
  });

  it('leaves no stamp when the install fails, so no create copies from it', () => {
    refreshTemplate(repo, {}, runner());
    const result = refreshTemplate(
      repo,
      {},
      runner([], () => 1),
    );
    expect(result.ok).toBe(false);
    expect(readStamp(paths())).toBeUndefined();
    expect(fs.existsSync(paths().lock)).toBe(false);
  });

  it('stamps a template without the global virtual store as not copyable', () => {
    const result = refreshTemplate(
      repo,
      {},
      runner([], (cwd) => {
        fakeInstall(cwd);
        const manifest = path.join(cwd, 'common', 'temp', 'node_modules', '.modules.yaml');
        const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8')) as Record<string, unknown>;
        fs.writeFileSync(manifest, JSON.stringify({ ...parsed, virtualStoreDir: '.pnpm' }));
        return 0;
      }),
    );
    expect(result.ok).toBe(true);
    expect(readStamp(paths())).toMatchObject({ hydratable: false });
    expect(readStamp(paths())!.reason).toContain('enableGlobalVirtualStore');
  });

  it('refuses while another refresh holds the lock', () => {
    const held = acquireWriterLock(paths());
    expect(held.ok).toBe(true);
    const result = refreshTemplate(repo, {}, runner());
    expect(result.ok).toBe(false);
    expect(result.stages[0]!.detail).toContain(`pid ${process.pid}`);
    if (held.ok) held.release();
  });
});

describe('locks', () => {
  it('takes over a lock whose owner is gone', () => {
    const p = paths();
    fs.mkdirSync(p.lock, { recursive: true });
    fs.writeFileSync(
      path.join(p.lock, 'owner.json'),
      JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: new Date().toISOString() }),
    );
    const taken = acquireWriterLock(p);
    expect(taken.ok).toBe(true);
    if (taken.ok) taken.release();
    expect(fs.existsSync(p.lock)).toBe(false);
  });

  it('a reader backs off while a writer holds the lock, and a writer waits for readers', () => {
    const p = paths();
    const reader = acquireReader(p);
    expect(reader.ok).toBe(true);
    expect(drainReaders(p, 300)).toMatchObject({ ok: false });
    if (reader.ok) reader.release();
    expect(drainReaders(p, 300)).toMatchObject({ ok: true });
    const writer = acquireWriterLock(p);
    expect(acquireReader(p)).toMatchObject({ ok: false });
    if (writer.ok) writer.release();
  });

  it('a writer deletes the files of readers that died', () => {
    const p = paths();
    fs.mkdirSync(p.readers, { recursive: true });
    fs.writeFileSync(path.join(p.readers, `${2 ** 22 + 54321}-0123abcd`), '');
    expect(drainReaders(p, 300)).toMatchObject({ ok: true });
    expect(fs.readdirSync(p.readers)).toEqual([]);
  });
});

function hydratedCreate(
  branch: string,
  install?: (cwd: string, attempt: number) => number,
  extra: Partial<Parameters<typeof createWorktree>[1]> = {},
  calls: string[] = [],
) {
  return createWorktree(
    repo,
    { branch, warmClaude: false, hydrate: true, ...extra },
    runner(calls, install),
  );
}

describe('createWorktree with hydration', () => {
  it('copies the template, lets the install relink it, and finds no file naming the template', () => {
    refreshTemplate(repo, {}, runner());
    const spawned: string[] = [];
    const result = hydratedCreate('feat/deeper/branch', undefined, {
      spawnRefresh: (source) => {
        spawned.push(source);
        return 'spawned';
      },
    });
    expect(result.ok).toBe(true);
    expect(result.stages.map((s) => s.name)).toEqual([
      'resolve-base',
      'git-worktree-add',
      'share-store-and-cache',
      'hydrate',
      'rush-install',
      'hydrate-check',
    ]);
    expect(result.hydration).toMatchObject({ action: 'hydrated', leftover: 0, refresh: false });
    // Same commit, same lockfile: nothing to refresh.
    expect(spawned).toEqual([]);
    const wt = result.worktreePath;
    // The copy re-points the project links; the fake install then writes
    // the hidden hoisting folder itself, so there is nothing to restore.
    expect(result.hydration!.stats!.links).toBeGreaterThanOrEqual(2);
    expect(result.stages.find((s) => s.name === 'hydrate-check')!.detail).toMatch(
      /^no file names the template/,
    );
    // The relative link into the store reaches the same package from a
    // deeper worktree; the workspace link stays inside the worktree.
    expect(fs.realpathSync(path.join(wt, 'projects', 'a', 'node_modules', 'dep'))).toBe(
      fs.realpathSync(path.join(store, 'links', 'dep@1', 'node_modules', 'dep')),
    );
    expect(fs.readlinkSync(path.join(wt, 'projects', 'a', 'node_modules', 'b'))).toBe('../../b');
    const manifest = JSON.parse(
      fs.readFileSync(path.join(wt, 'common', 'temp', 'node_modules', '.modules.yaml'), 'utf8'),
    ) as { storeDir: string; virtualStoreDir: string };
    expect(path.resolve(wt, 'common', 'temp', 'node_modules', manifest.virtualStoreDir)).toBe(
      path.join(store, 'links'),
    );
  });

  it('dates the copied marker before the copy, re-rooted, so Rush runs pnpm', () => {
    refreshTemplate(repo, {}, runner());
    let flagBeforeInstall: { rushJsonFolder: string; mtime: number; modules: number } | undefined;
    const result = hydratedCreate('feat/flag', (cwd) => {
      const flag = path.join(cwd, 'common', 'temp', 'last-install.flag');
      flagBeforeInstall = {
        rushJsonFolder: (JSON.parse(fs.readFileSync(flag, 'utf8')) as { rushJsonFolder: string })
          .rushJsonFolder,
        mtime: fs.statSync(flag).mtimeMs,
        modules: fs.statSync(path.join(cwd, 'common', 'temp', 'node_modules')).mtimeMs,
      };
      fakeInstall(cwd);
      return 0;
    });
    expect(result.ok).toBe(true);
    expect(flagBeforeInstall!.rushJsonFolder).toBe(result.worktreePath);
    expect(flagBeforeInstall!.mtime).toBeLessThan(flagBeforeInstall!.modules);
  });

  it('installs from scratch when a file still names the template after the install', () => {
    refreshTemplate(repo, {}, runner());
    const result = hydratedCreate('feat/stale-shim', (cwd, attempt) => {
      fakeInstall(cwd, attempt === 1 ? path.join('.bin', 'tool') : undefined);
      return 0;
    });
    expect(result.ok).toBe(true);
    const check = result.stages.find((s) => s.name === 'hydrate-check')!;
    expect(check.detail).toContain('1 file(s) still named the template');
    expect(check.detail).toContain(path.join('common', 'temp', 'node_modules', '.bin', 'tool'));
    expect(result.hydration!.leftover).toBe(1);
    const shim = fs.readFileSync(
      path.join(result.worktreePath, 'common', 'temp', 'node_modules', '.bin', 'tool'),
      'utf8',
    );
    expect(shim).not.toContain(paths().tree);
  });

  it('removes the copy and installs from scratch when the install on it fails', () => {
    refreshTemplate(repo, {}, runner());
    let sawCopy: boolean | undefined;
    const result = hydratedCreate('feat/retry', (cwd, attempt) => {
      if (attempt === 1) return 1;
      sawCopy = fs.existsSync(path.join(cwd, 'common', 'temp', 'last-install.flag'));
      fakeInstall(cwd);
      return 0;
    });
    expect(result.ok).toBe(true);
    expect(sawCopy).toBe(false);
    const install = result.stages.find((s) => s.name === 'rush-install')!;
    expect(install.detail).toContain('the install on the copied state failed');
    expect(result.stages.some((s) => s.name === 'hydrate-check')).toBe(false);
  });

  it('skips without a template, and refreshes in the background after the install', () => {
    writeOptions({ hydrate: { enabled: true } });
    const order: string[] = [];
    const spawnRefresh: SpawnRefresh = (source, log) => {
      order.push(`refresh ${source} → ${log}`);
      return 'spawned';
    };
    const result = createWorktree(
      repo,
      { branch: 'feat/no-template', warmClaude: false, spawnRefresh },
      runner([], (cwd) => {
        order.push('install');
        fakeInstall(cwd);
        return 0;
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.hydration).toMatchObject({ action: 'skipped', refresh: true });
    expect(order).toEqual(['install', `refresh ${repo} → ${paths().log}`]);
    expect(result.stages.find((s) => s.name === 'hydrate')!.detail).toMatch(
      /^there is no template yet · refreshing the template in the background/,
    );
  });

  it('does not refresh in the background with refresh "manual", or within the backoff', () => {
    writeOptions({ hydrate: { enabled: true, refresh: 'manual' } });
    let spawns = 0;
    const spawnRefresh: SpawnRefresh = () => {
      spawns += 1;
      return 'spawned';
    };
    createWorktree(repo, { branch: 'feat/manual', warmClaude: false, spawnRefresh }, runner());
    expect(spawns).toBe(0);

    writeOptions({ hydrate: { enabled: true } });
    write(paths().log, 'a refresh ran just now\n');
    const recent = createWorktree(
      repo,
      { branch: 'feat/backoff', warmClaude: false, spawnRefresh },
      runner(),
    );
    expect(spawns).toBe(0);
    expect(recent.hydration!.detail).toContain('not refreshing the template: one ran');
    const old = (Date.now() - REFRESH_BACKOFF_MS - 1000) / 1000;
    fs.utimesSync(paths().log, old, old);
    createWorktree(
      repo,
      { branch: 'feat/after-backoff', warmClaude: false, spawnRefresh },
      runner(),
    );
    expect(spawns).toBe(1);
  });

  it('copies but asks for a refresh when the lockfile moved on', () => {
    refreshTemplate(repo, {}, runner());
    write(
      path.join(repo, 'common', 'config', 'rush', 'pnpm-lock.yaml'),
      'lockfileVersion: 9.0\n# v2\n',
    );
    commitAll('lockfile v2');
    let spawns = 0;
    const result = hydratedCreate('feat/delta', undefined, {
      spawnRefresh: () => {
        spawns += 1;
        return 'spawned';
      },
    });
    expect(result.hydration).toMatchObject({ action: 'hydrated', refresh: true });
    expect(result.hydration!.detail).toContain('lockfile differs, pnpm installs the difference');
    expect(spawns).toBe(1);
  });

  it.each([
    ['a filtered install', { to: ['a'] }, /filtered install/],
    ['--no-hydrate', { hydrate: false }, undefined],
  ])('does not copy for %s', (_name, extra, detail) => {
    refreshTemplate(repo, {}, runner());
    const result = hydratedCreate('feat/skip', undefined, extra);
    if (detail === undefined) {
      expect(result.stages.some((s) => s.name === 'hydrate')).toBe(false);
    } else {
      expect(result.hydration).toMatchObject({ action: 'skipped' });
      expect(result.stages.find((s) => s.name === 'hydrate')!.detail).toMatch(detail);
    }
    expect(
      fs.existsSync(path.join(result.worktreePath, 'projects', 'a', 'node_modules', '.bin', 'dep')),
    ).toBe(true);
  });

  it('does not copy over an earlier install (a converge)', () => {
    refreshTemplate(repo, {}, runner());
    const first = createWorktree(repo, { branch: 'feat/converge', warmClaude: false }, runner());
    expect(first.ok).toBe(true);
    const again = hydratedCreate('feat/converge');
    expect(again.converged).toBe(true);
    expect(again.hydration!.detail).toBe(
      `the worktree already has install state (${path.join('common', 'temp', 'node_modules')})`,
    );
  });

  it('does not copy from a stale template, and asks for a refresh', () => {
    refreshTemplate(repo, {}, runner());
    const stampFile = paths().stamp;
    const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(stampFile, JSON.stringify({ ...stamp, pnpmVersion: '9.0.0', node: '20.0.0' }));
    const result = hydratedCreate('feat/stale', undefined, { spawnRefresh: () => 'spawned' });
    expect(result.hydration).toMatchObject({ action: 'skipped', refresh: true });
    expect(result.hydration!.detail).toContain(
      `the template is stale (pnpm 9.0.0 → ${PNPM_VERSION}, node 20.0.0 → ${process.versions.node})`,
    );
  });

  it('does not copy when the worktree would not share the template store', () => {
    // A per-checkout store inside the template, as Rush's default
    // pnpmStore "local" gives; the worktree's own folder would be empty.
    store = path.join(paths().tree, 'common', 'temp', 'pnpm-store', 'v10');
    refreshTemplate(repo, {}, runner());
    const result = hydratedCreate('feat/own-store', undefined, { shareStore: false });
    expect(result.hydration).toMatchObject({ action: 'skipped' });
    expect(result.hydration!.detail).toContain("does not share the template's pnpm store");
  });

  it('links the template to the share targets too, so a worktree copies through them', () => {
    const sharedStore = path.join(tmp, 'shared', 'pnpm-store');
    const sharedCache = path.join(tmp, 'shared', 'build-cache');
    writeOptions({ share: { pnpmStore: '../shared/pnpm-store', buildCache: sharedCache } });
    // A store under each checkout's own common/temp/pnpm-store, as in the
    // test above, which share-store-and-cache links to the share target.
    const localStore = (cwd: string): number => {
      store = path.join(cwd, 'common', 'temp', 'pnpm-store', 'v10');
      fakeInstall(cwd);
      return 0;
    };
    const refreshed = refreshTemplate(repo, {}, runner([], localStore));
    expect(refreshed.ok).toBe(true);
    expect(refreshed.share?.map((f) => [f.target, f.action])).toEqual([
      [sharedStore, 'linked'],
      [sharedCache, 'linked'],
    ]);
    const tree = paths().tree;
    expect(fs.realpathSync(path.join(tree, 'common', 'temp', 'pnpm-store'))).toBe(sharedStore);
    expect(fs.realpathSync(path.join(tree, 'common', 'temp', 'build-cache'))).toBe(sharedCache);
    const result = hydratedCreate('feat/shared-target', localStore, {
      spawnRefresh: () => 'spawned',
    });
    expect(result.share?.map((f) => [f.target, f.action])).toEqual([
      [sharedStore, 'linked'],
      [sharedCache, 'linked'],
    ]);
    expect(result.hydration).toMatchObject({ action: 'hydrated' });
    expect(result.ok).toBe(true);
  });

  it('does not copy on Windows yet', async () => {
    const { hydrateFromTemplate } = await import('./template.js');
    expect(
      hydrateFromTemplate({
        sourceRoot: repo,
        worktreePath: path.join(tmp, 'x'),
        to: [],
        platform: 'win32',
      }).hydration.detail,
    ).toMatch(/^not on Windows yet/);
  });

  it('backs off while a refresh holds the lock', () => {
    refreshTemplate(repo, {}, runner());
    const writer = acquireWriterLock(paths());
    const result = hydratedCreate('feat/busy');
    expect(result.hydration!.detail).toMatch(/^a template refresh is running/);
    if (writer.ok) writer.release();
  });

  it('holds no reader during the install, so a refresh need not wait for it', () => {
    refreshTemplate(repo, {}, runner());
    const readersDuringInstall: string[][] = [];
    const result = hydratedCreate('feat/reader', (cwd) => {
      readersDuringInstall.push(fs.readdirSync(paths().readers));
      fakeInstall(cwd);
      return 0;
    });
    expect(result.ok).toBe(true);
    expect(result.hydration).toMatchObject({ action: 'hydrated', leftover: 0 });
    expect(readersDuringInstall).toEqual([[]]);
    expect(fs.readdirSync(paths().readers)).toEqual([]);
  });

  it('installs from scratch when a refresh starts during the install', () => {
    refreshTemplate(repo, {}, runner());
    let writer: ReturnType<typeof acquireWriterLock> | undefined;
    const result = hydratedCreate('feat/refresh-mid-install', (cwd, attempt) => {
      if (attempt === 1) writer = acquireWriterLock(paths());
      fakeInstall(cwd);
      return 0;
    });
    if (writer?.ok) writer.release();
    expect(writer).toMatchObject({ ok: true });
    expect(result.ok).toBe(true);
    const check = result.stages.find((s) => s.name === 'hydrate-check')!;
    expect(check.detail).toMatch(
      /^could not read the template to check the install \(a template refresh is running/,
    );
    expect(check.detail).toContain('installed from scratch');
    expect(result.hydration!.leftover).toBeUndefined();
  });

  it('installs from scratch when the template lost its stamp during the install', () => {
    refreshTemplate(repo, {}, runner());
    const result = hydratedCreate('feat/stamp-gone', (cwd, attempt) => {
      if (attempt === 1) fs.rmSync(paths().stamp);
      fakeInstall(cwd);
      return 0;
    });
    expect(result.ok).toBe(true);
    expect(result.stages.find((s) => s.name === 'hydrate-check')!.detail).toMatch(
      /^could not read the template to check the install \(the template has no stamp\); installed from scratch/,
    );
  });
});

describe('templateStatus and removeTemplate', () => {
  it('reports the stamp, then removes the template through the recycler', () => {
    expect(templateStatus(repo)).toMatchObject({ exists: false, registered: false });
    refreshTemplate(repo, {}, runner());
    expect(templateStatus(repo)).toMatchObject({
      exists: true,
      registered: true,
      lock: { held: false },
    });
    const deleted: string[] = [];
    const removed = removeTemplate(
      repo,
      { backgroundDelete: (_root, names) => deleted.push(...names) },
      runner(),
    );
    expect(removed.ok).toBe(true);
    expect(deleted).toHaveLength(1);
    expect(fs.existsSync(paths().tree)).toBe(false);
    expect(readStamp(paths())).toBeUndefined();
    expect(gitPassthrough(['worktree', 'list', '--porcelain'], repo).stdout).not.toContain(
      paths().tree,
    );
  });
});
