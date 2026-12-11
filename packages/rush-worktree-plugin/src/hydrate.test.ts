import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  copyInstallState,
  findTemplateReferences,
  inspectInstallState,
  restoreHiddenHoist,
  stripJsonComments,
  workspaceImporters,
} from './hydrate.js';
import { realTmpDir } from './testing/realTmpDir.js';

let tmp: string;
let template: string;
let worktree: string;
let store: string;

function write(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function modules(root: string): string {
  return path.join(root, 'common', 'temp', 'node_modules');
}

/** A checkout's install state on a global virtual store, by hand. */
function installed(root: string, manifest: Record<string, unknown> = {}): void {
  const temp = path.join(root, 'common', 'temp');
  write(path.join(temp, 'pnpm-workspace.yaml'), 'packages:\n  - ../../projects/a\n');
  write(path.join(root, 'projects', 'a', 'package.json'), '{}');
  write(
    path.join(modules(root), '.modules.yaml'),
    JSON.stringify({
      nodeLinker: 'isolated',
      storeDir: store,
      virtualStoreDir: path.relative(modules(root), path.join(store, 'links')),
      ...manifest,
    }),
  );
  write(
    path.join(temp, 'last-install.flag'),
    JSON.stringify({ rushJsonFolder: root, storePath: '' }),
  );
}

beforeEach(() => {
  tmp = realTmpDir('hydrate-');
  template = path.join(tmp, 'repo', '.git', 'tpl', 'template');
  // One level deeper than the template, as a slashed branch name puts it.
  worktree = path.join(tmp, '.worktrees', 'repo', 'feat', 'x', 'y');
  store = path.join(tmp, 'store', 'v10');
  fs.mkdirSync(path.join(store, 'links'), { recursive: true });
  installed(template);
  write(path.join(worktree, 'projects', 'a', 'package.json'), '{}');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('workspaceImporters', () => {
  it('reads plain and quoted entries, skips comments, stops at the next key', () => {
    const temp = path.join(tmp, 'ws');
    write(
      path.join(temp, 'pnpm-workspace.yaml'),
      "packages:\n  - ../../a\n  # note\n  - '../../it''s'\n  - \"../../c\"\n\ncatalog:\n  - not-a-project\n",
    );
    expect(workspaceImporters(temp)).toEqual(['../../a', "../../it's", '../../c']);
  });

  it('refuses what it cannot read exactly', () => {
    const temp = path.join(tmp, 'ws');
    write(path.join(temp, 'pnpm-workspace.yaml'), 'packages:\n  - "../../a\\tb"\n');
    expect(workspaceImporters(temp)).toBeUndefined();
    expect(workspaceImporters(path.join(tmp, 'missing'))).toBeUndefined();
  });
});

describe('stripJsonComments', () => {
  it('keeps comment markers inside strings', () => {
    expect(stripJsonComments('{"a": "//x", /* c */ "b": 1 // d\n}')).toBe(
      '{"a": "//x",  "b": 1 \n}',
    );
  });
});

describe('inspectInstallState', () => {
  it('accepts an isolated install on the global virtual store', () => {
    expect(inspectInstallState(template)).toMatchObject({ hydratable: true });
  });

  it.each([
    ['without the global virtual store', { virtualStoreDir: '.pnpm' }, /enableGlobalVirtualStore/],
    ['with the hoisted linker', { nodeLinker: 'hoisted' }, /nodeLinker is "hoisted"/],
    ['without a storeDir', { storeDir: undefined }, /no absolute storeDir/],
  ])('refuses an install %s', (_name, manifest, reason) => {
    installed(template, manifest);
    expect(inspectInstallState(template).reason).toMatch(reason);
  });

  it('refuses hotlinks and subspaces', () => {
    write(
      path.join(template, 'common', 'temp', 'rush-hotlink-state.json'),
      JSON.stringify({
        fileVersion: 0,
        linksBySubspace: { default: [{ linkedPackagePath: '/x' }] },
      }),
    );
    expect(inspectInstallState(template).reason).toMatch(/hotlinks/);
    fs.rmSync(path.join(template, 'common', 'temp', 'rush-hotlink-state.json'));
    write(
      path.join(template, 'common', 'config', 'rush', 'subspaces.json'),
      '{\n  // on\n  "subspacesEnabled": true\n}',
    );
    expect(inspectInstallState(template).reason).toMatch(/subspaces/);
  });

  it('accepts an empty hotlink state and disabled subspaces', () => {
    write(
      path.join(template, 'common', 'temp', 'rush-hotlink-state.json'),
      JSON.stringify({ fileVersion: 0, linksBySubspace: { default: [] } }),
    );
    write(
      path.join(template, 'common', 'config', 'rush', 'subspaces.json'),
      '{ /* "subspacesEnabled": true */ "subspacesEnabled": false }',
    );
    expect(inspectInstallState(template)).toMatchObject({ hydratable: true });
  });
});

describe('copyInstallState', () => {
  it('re-roots links, the manifest and the marker, and leaves pnpm its hoisting folder', () => {
    const m = modules(template);
    write(path.join(m, '.pnpm', 'node_modules', 'hoisted', 'index.js'), '');
    write(path.join(m, '.pnpm', 'lock.yaml'), 'lockfileVersion: 9.0\n');
    fs.symlinkSync(path.join(template, 'projects', 'a'), path.join(m, 'absolute-into-template'));
    fs.symlinkSync('/usr', path.join(m, 'absolute-elsewhere'));
    fs.mkdirSync(path.join(template, 'projects', 'a', 'node_modules'));
    fs.symlinkSync(
      path.relative(
        path.join(template, 'projects', 'a', 'node_modules'),
        path.join(store, 'links'),
      ),
      path.join(template, 'projects', 'a', 'node_modules', 'dep'),
    );
    // A project the worktree's commit does not have.
    write(path.join(template, 'projects', 'gone', 'node_modules', 'x'), '');
    write(
      path.join(template, 'common', 'temp', 'pnpm-workspace.yaml'),
      'packages:\n  - ../../projects/a\n  - ../../projects/gone\n',
    );

    const started = Date.now();
    const copied = copyInstallState(template, worktree, started);

    const wm = modules(worktree);
    expect(fs.existsSync(path.join(wm, '.pnpm', 'lock.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(wm, '.pnpm', 'node_modules'))).toBe(false);
    expect(fs.readlinkSync(path.join(wm, 'absolute-into-template'))).toBe(
      path.join(worktree, 'projects', 'a'),
    );
    expect(fs.readlinkSync(path.join(wm, 'absolute-elsewhere'))).toBe('/usr');
    expect(fs.realpathSync(path.join(worktree, 'projects', 'a', 'node_modules', 'dep'))).toBe(
      path.join(store, 'links'),
    );
    expect(fs.existsSync(path.join(worktree, 'projects', 'gone'))).toBe(false);
    expect(copied.stats).toMatchObject({ rebased: 2, links: 3 });

    const manifest = JSON.parse(fs.readFileSync(path.join(wm, '.modules.yaml'), 'utf8')) as {
      storeDir: string;
      virtualStoreDir: string;
    };
    expect(manifest.storeDir).toBe(store);
    expect(path.resolve(wm, manifest.virtualStoreDir)).toBe(path.join(store, 'links'));

    const flagFile = path.join(worktree, 'common', 'temp', 'last-install.flag');
    expect(
      (JSON.parse(fs.readFileSync(flagFile, 'utf8')) as { rushJsonFolder: string }).rushJsonFolder,
    ).toBe(worktree);
    expect(fs.statSync(flagFile).mtimeMs).toBeLessThan(started);
  });

  it('drops the hidden hoisting record it did not copy, and keeps the public one', () => {
    installed(template, {
      hoistedDependencies: {
        'a@1.0.0': { a: 'private' },
        'b@1.0.0': { b: 'public', 'b-alias': 'private' },
        'c@1.0.0': { c: 'public' },
      },
    });
    copyInstallState(template, worktree, Date.now());
    const manifest = JSON.parse(
      fs.readFileSync(path.join(modules(worktree), '.modules.yaml'), 'utf8'),
    ) as {
      hoistedDependencies: unknown;
    };
    expect(manifest.hoistedDependencies).toEqual({
      'b@1.0.0': { b: 'public' },
      'c@1.0.0': { c: 'public' },
    });
  });

  it('moves a store and marker store path that live inside the template', () => {
    const local = path.join(template, 'common', 'temp', 'pnpm-store', 'v11');
    installed(template, { storeDir: local, virtualStoreDir: '../pnpm-store/v11/links' });
    write(
      path.join(template, 'common', 'temp', 'last-install.flag'),
      JSON.stringify({
        rushJsonFolder: template,
        storePath: path.join(template, 'common', 'temp', 'pnpm-store'),
      }),
    );
    copyInstallState(template, worktree, Date.now());
    const manifest = JSON.parse(
      fs.readFileSync(path.join(modules(worktree), '.modules.yaml'), 'utf8'),
    ) as {
      storeDir: string;
      virtualStoreDir: string;
    };
    expect(manifest).toMatchObject({
      storeDir: path.join(worktree, 'common', 'temp', 'pnpm-store', 'v11'),
      virtualStoreDir: '../pnpm-store/v11/links',
    });
    const flag = JSON.parse(
      fs.readFileSync(path.join(worktree, 'common', 'temp', 'last-install.flag'), 'utf8'),
    ) as { storePath: string };
    expect(flag.storePath).toBe(path.join(worktree, 'common', 'temp', 'pnpm-store'));
  });

  it('undoes a failed copy and writes no marker', () => {
    fs.mkdirSync(path.join(template, 'projects', 'a', 'node_modules'));
    write(path.join(worktree, 'projects', 'a', 'node_modules', 'already'), '');
    expect(() => copyInstallState(template, worktree, Date.now())).toThrow(/already exists/);
    expect(fs.existsSync(modules(worktree))).toBe(false);
    expect(fs.existsSync(path.join(worktree, 'common', 'temp', 'last-install.flag'))).toBe(false);
    // What was there before is left alone.
    expect(fs.existsSync(path.join(worktree, 'projects', 'a', 'node_modules', 'already'))).toBe(
      true,
    );
  });

  it('refuses a marker that names another checkout', () => {
    write(
      path.join(template, 'common', 'temp', 'last-install.flag'),
      JSON.stringify({ rushJsonFolder: '/elsewhere' }),
    );
    expect(() => copyInstallState(template, worktree, Date.now())).toThrow(
      /names \/elsewhere, not the template/,
    );
    expect(fs.existsSync(modules(worktree))).toBe(false);
  });
});

describe('findTemplateReferences', () => {
  it('finds shims and workspace state that name the template, and nothing else', () => {
    copyInstallState(template, worktree, Date.now());
    const wm = modules(worktree);
    write(path.join(wm, '.bin', 'stale'), `NODE_PATH=${template}/common/temp/node_modules/.pnpm`);
    write(path.join(wm, '.bin', 'fresh'), `NODE_PATH=${worktree}/common/temp/node_modules/.pnpm`);
    write(
      path.join(wm, '.pnpm-workspace-state-v1.json'),
      JSON.stringify({ dir: `${template}/projects/a` }),
    );
    write(path.join(worktree, 'projects', 'a', 'node_modules', '.bin', 'tool'), `${template}/x`);
    // A sibling folder whose name starts with the template's is not it.
    write(path.join(wm, '.bin', 'sibling'), `${template}-old/x`);
    const refs = findTemplateReferences(worktree, template);
    expect(refs.count).toBe(3);
    expect(refs.sample.toSorted()).toEqual(
      [
        path.join('common', 'temp', 'node_modules', '.bin', 'stale'),
        path.join('common', 'temp', 'node_modules', '.pnpm-workspace-state-v1.json'),
        path.join('projects', 'a', 'node_modules', '.bin', 'tool'),
      ].toSorted(),
    );
  });
});

describe('restoreHiddenHoist', () => {
  const hidden = (root: string): string => path.join(modules(root), '.pnpm', 'node_modules');
  const record = { 'dep@1.0.0': { dep: 'private' }, 'pub@1.0.0': { pub: 'public' } };

  /** The template hoists `dep` (out to the store) and `@s/lib` (a project),
   * with a shim on NODE_PATH; the worktree installed the same lockfile. */
  function hoistingTemplate(): void {
    installed(template, { hoistedDependencies: record });
    const h = hidden(template);
    fs.mkdirSync(path.join(h, '@s'), { recursive: true });
    fs.symlinkSync(path.relative(h, path.join(store, 'links')), path.join(h, 'dep'));
    fs.symlinkSync(
      path.relative(path.join(h, '@s'), path.join(template, 'projects', 'a')),
      path.join(h, '@s', 'lib'),
    );
    write(
      path.join(h, '.bin', 'tool'),
      `export NODE_PATH="${store}:${h}"\nexec node "$basedir/../dep/cli.js"\n`,
    );
    fs.chmodSync(path.join(h, '.bin', 'tool'), 0o755);
    write(path.join(modules(template), '.pnpm', 'lock.yaml'), 'lockfileVersion: 9.0\n');
    copyInstallState(template, worktree, Date.now());
  }

  it('links the folder pnpm left out, as the template has it, and restores its record', () => {
    hoistingTemplate();
    expect(fs.existsSync(hidden(worktree))).toBe(false);
    expect(restoreHiddenHoist(template, worktree)).toEqual({ action: 'restored', links: 2 });

    const h = hidden(worktree);
    expect(fs.realpathSync(path.join(h, 'dep'))).toBe(path.join(store, 'links'));
    expect(fs.realpathSync(path.join(h, '@s', 'lib'))).toBe(path.join(worktree, 'projects', 'a'));
    const shim = fs.readFileSync(path.join(h, '.bin', 'tool'), 'utf8');
    expect(shim).toContain(`NODE_PATH="${store}:${h}"`);
    expect(shim).not.toContain(template);
    expect(fs.statSync(path.join(h, '.bin', 'tool')).mode & 0o777).toBe(0o755);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(modules(worktree), '.modules.yaml'), 'utf8'),
    ) as {
      hoistedDependencies: unknown;
    };
    expect(manifest.hoistedDependencies).toEqual(record);
    expect(findTemplateReferences(worktree, template).count).toBe(0);
  });

  it('leaves a folder pnpm linked with the same names alone', () => {
    hoistingTemplate();
    const h = hidden(worktree);
    fs.mkdirSync(path.join(h, '@s'), { recursive: true });
    fs.symlinkSync(path.join(store, 'links'), path.join(h, 'dep'));
    fs.symlinkSync(path.join(worktree, 'projects', 'a'), path.join(h, '@s', 'lib'));
    expect(restoreHiddenHoist(template, worktree)).toEqual({ action: 'present' });
    expect(fs.readlinkSync(path.join(h, 'dep'))).toBe(path.join(store, 'links'));
  });

  it('replaces a folder pnpm left short', () => {
    hoistingTemplate();
    fs.mkdirSync(hidden(worktree), { recursive: true });
    fs.symlinkSync(path.join(store, 'links'), path.join(hidden(worktree), 'dep'));
    expect(restoreHiddenHoist(template, worktree).action).toBe('restored');
    expect(fs.existsSync(path.join(hidden(worktree), '@s', 'lib'))).toBe(true);
  });

  it('copies nothing onto another lockfile, and the check reports the missing folder', () => {
    hoistingTemplate();
    write(
      path.join(modules(worktree), '.pnpm', 'lock.yaml'),
      'lockfileVersion: 9.0\nimporters: {}\n',
    );
    expect(restoreHiddenHoist(template, worktree)).toEqual({ action: 'lockfile-differs' });
    expect(fs.existsSync(hidden(worktree))).toBe(false);
    const refs = findTemplateReferences(worktree, template);
    expect(refs.count).toBe(1);
    expect(refs.sample).toEqual([
      `${path.join('common', 'temp', 'node_modules', '.pnpm', 'node_modules')} (missing)`,
    ]);
  });

  it('does nothing for a template that hoists nothing', () => {
    copyInstallState(template, worktree, Date.now());
    expect(restoreHiddenHoist(template, worktree)).toEqual({ action: 'none' });
    expect(findTemplateReferences(worktree, template).count).toBe(0);
  });
});
