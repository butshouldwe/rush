import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FallowRushError } from './errors.js';
import {
  CONFIG_DIR_PREFIX,
  repoConfigPath,
  resolvedFramework,
  rootPassConfigDocument,
  TEST_FILE_PATTERNS,
  TEST_FILES_DETECTION,
  TEST_FILES_PLUGIN_NAME,
  testFilesPlugin,
  writeRootPassConfig,
} from './rootPassConfig.js';
import { realTmpDir } from './testing/realTmpDir.js';

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const dir = realTmpDir(prefix);
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tree(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).toSorted();
}

describe('the test-files plugin', () => {
  it('makes the files fallow names as tests entry points with the test role', () => {
    expect(testFilesPlugin()).toEqual({
      name: TEST_FILES_PLUGIN_NAME,
      detection: { type: 'fileExists', pattern: '**/*' },
      entryPoints: TEST_FILE_PATTERNS,
      entryPointRole: 'test',
    });
  });

  it('turns on with one plain glob, not with the brace-set entry patterns', () => {
    // On a large monorepo, fallow 3.57.0 spent most of the root pass evaluating the entry patterns as fileExists
    // conditions; one plain glob gave the same entry points and findings in under a second.
    expect(TEST_FILES_DETECTION.type).toBe('fileExists');
    expect(TEST_FILES_DETECTION.pattern).not.toMatch(/[{}]/u);
  });

  it('names test files by their name, not by a folder that also holds fixtures', () => {
    expect(TEST_FILE_PATTERNS).toEqual([
      '**/*.{test,spec,e2e,e2e-spec,bench}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}',
      '**/__tests__/**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}',
    ]);
  });
});

describe('rootPassConfigDocument', () => {
  it('without a repository config holds only the added plugin', () => {
    expect(rootPassConfigDocument(undefined, [])).toEqual({ framework: [testFilesPlugin()] });
  });

  it('extends the repository config and keeps its framework plugins first', () => {
    const own = { name: 'jobs', enablers: ['jobs'], entryPoints: ['src/jobs/*.js'] };
    expect(rootPassConfigDocument('../../../.fallowrc.json', [own])).toEqual({
      extends: '../../../.fallowrc.json',
      framework: [own, testFilesPlugin()],
    });
  });
});

describe('writeRootPassConfig', () => {
  it('writes under common/temp and extends the repository config by a real relative path', () => {
    const root = tmp('fallow-rpc-root-');
    const config = path.join(root, '.fallowrc.json');
    fs.writeFileSync(config, '{}\n');
    const file = writeRootPassConfig(root, config, [{ name: 'jobs' }]);

    const dir = path.dirname(file);
    expect(path.dirname(dir)).toBe(path.join(root, 'common', 'temp'));
    expect(path.basename(file)).toBe('fallow-rush.json');
    const document = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      extends: string;
      framework: unknown[];
    };
    expect(document.extends).toBe('../../../.fallowrc.json');
    expect(path.resolve(fs.realpathSync(dir), document.extends)).toBe(fs.realpathSync(config));
    expect(document.framework).toEqual([{ name: 'jobs' }, testFilesPlugin()]);
    // Nothing else is left in the folder: no staging file.
    expect(tree(dir)).toEqual(['fallow-rush.json']);
  });

  it('names the folder after the bytes, so the same config keeps the same path from run to run', () => {
    const root = tmp('fallow-rpc-root-');
    const first = writeRootPassConfig(root, undefined, [{ name: 'jobs' }]);
    const bytes = fs.readFileSync(first);
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
    expect(path.basename(path.dirname(first))).toBe(`${CONFIG_DIR_PREFIX}${digest}`);
    const inode = fs.statSync(first).ino;

    const second = writeRootPassConfig(root, undefined, [{ name: 'jobs' }]);
    expect(second).toBe(first);
    // Reused, not written again: a rename into place would give a new inode.
    expect(fs.statSync(second).ino).toBe(inode);
    expect(fs.readFileSync(second)).toEqual(bytes);
  });

  it('gives a different config a different folder and leaves the first one as it was', () => {
    const root = tmp('fallow-rpc-root-');
    const jobs = writeRootPassConfig(root, undefined, [{ name: 'jobs' }]);
    const bytes = fs.readFileSync(jobs, 'utf8');
    const other = writeRootPassConfig(root, undefined, [{ name: 'other' }]);
    expect(path.dirname(other)).not.toBe(path.dirname(jobs));
    expect(fs.readFileSync(jobs, 'utf8')).toBe(bytes);
    expect(tree(path.join(root, 'common', 'temp'))).toHaveLength(4); // two folders, two files
  });

  it('replaces a config whose bytes differ, and replaces a link without writing through it', () => {
    const root = tmp('fallow-rpc-root-');
    const file = writeRootPassConfig(root, undefined, []);
    const expected = fs.readFileSync(file, 'utf8');

    fs.writeFileSync(file, '{"truncated":');
    expect(writeRootPassConfig(root, undefined, [])).toBe(file);
    expect(fs.readFileSync(file, 'utf8')).toBe(expected);

    const outside = path.join(tmp('fallow-rpc-outside-'), 'sentinel');
    fs.writeFileSync(outside, expected); // the same bytes, behind a link
    fs.rmSync(file);
    fs.symlinkSync(outside, file);
    expect(writeRootPassConfig(root, undefined, [])).toBe(file);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(expected);
    expect(fs.lstatSync(outside).isFile()).toBe(true);
    expect(tree(path.dirname(file))).toEqual(['fallow-rush.json']);
  });

  it('refuses a config folder that is a link', () => {
    const root = tmp('fallow-rpc-root-');
    const dir = path.dirname(writeRootPassConfig(root, undefined, []));
    fs.rmSync(dir, { recursive: true });
    const outside = tmp('fallow-rpc-outside-');
    fs.symlinkSync(outside, dir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => writeRootPassConfig(root, undefined, [])).toThrow(FallowRushError);
    expect(() => writeRootPassConfig(root, undefined, [])).toThrow(/is a link, not a folder/);
    expect(tree(outside)).toEqual([]);
  });

  it('computes the relative path between real paths when the Rush root is reached through a link', () => {
    const real = tmp('fallow-rpc-real-');
    const via = path.join(tmp('fallow-rpc-via-'), 'linked-root');
    fs.symlinkSync(real, via, process.platform === 'win32' ? 'junction' : 'dir');
    const config = path.join(real, '.fallowrc.json');
    fs.writeFileSync(config, '{}\n');
    const file = writeRootPassConfig(via, path.join(via, '.fallowrc.json'), []);
    const document = JSON.parse(fs.readFileSync(file, 'utf8')) as { extends: string };
    expect(path.resolve(fs.realpathSync(path.dirname(file)), document.extends)).toBe(
      fs.realpathSync(config),
    );
  });

  it('without a repository config writes no extends', () => {
    const root = tmp('fallow-rpc-root-');
    const file = writeRootPassConfig(root, undefined, []);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      framework: [testFilesPlugin()],
    });
  });

  it('through a linked common/temp writes only its own folder', () => {
    const root = tmp('fallow-rpc-root-');
    const outside = tmp('fallow-rpc-outside-');
    fs.writeFileSync(path.join(outside, 'sentinel'), 'outside bytes');
    fs.mkdirSync(path.join(root, 'common'));
    fs.symlinkSync(
      outside,
      path.join(root, 'common', 'temp'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    writeRootPassConfig(root, undefined, []);
    writeRootPassConfig(root, undefined, []);
    expect(tree(outside)).toHaveLength(3); // the sentinel, the folder, the config
    expect(fs.readFileSync(path.join(outside, 'sentinel'), 'utf8')).toBe('outside bytes');
  });

  it('writes nothing when the repository config cannot be resolved', () => {
    const root = tmp('fallow-rpc-root-');
    expect(() => writeRootPassConfig(root, path.join(root, 'missing.json'), [])).toThrow(/ENOENT/);
    expect(tree(path.join(root, 'common', 'temp'))).toEqual([]);
  });
});

describe('repoConfigPath (fallow config show --path)', () => {
  const cwd = path.resolve('/repo');

  it('exit 3 means the repository has no fallow config', () => {
    expect(repoConfigPath({ status: 3, stdout: '', stderr: '' }, cwd)).toBeUndefined();
  });

  it('exit 0 names the config file, resolved from the folder fallow ran in', () => {
    expect(repoConfigPath({ status: 0, stdout: '.fallowrc.json\n', stderr: '' }, cwd)).toBe(
      path.join(cwd, '.fallowrc.json'),
    );
    const absolute = path.resolve('/elsewhere/fallow.toml');
    expect(repoConfigPath({ status: 0, stdout: `${absolute}\n`, stderr: '' }, cwd)).toBe(absolute);
  });

  it('surfaces exit 2 config errors clearly', () => {
    let caught: unknown;
    try {
      repoConfigPath(
        {
          status: 2,
          stdout: '',
          stderr:
            "Error: unknown rule 'test-only-exports' in rules of /repo/.fallowrc.json. Use 'test-only-export'.",
        },
        cwd,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FallowRushError);
    expect((caught as FallowRushError).code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect((caught as FallowRushError).message).toContain(
      `fallow config show --path failed in ${cwd} (exit 2): Error: unknown rule 'test-only-exports'`,
    );
  });

  it.each([
    ['an empty answer', { status: 0, stdout: '\n', stderr: '' }],
    ['two lines', { status: 0, stdout: 'a.json\nb.json\n', stderr: '' }],
    ['a config error', { status: 2, stdout: '', stderr: 'Error: failed to load config' }],
    ['a signal', { status: null, stdout: '', stderr: '' }],
  ])('fails closed on %s', (_label, result) => {
    let caught: unknown;
    try {
      repoConfigPath(result, cwd);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FallowRushError);
    expect((caught as FallowRushError).code).toBe('FALLOW_RUSH_ENGINE_ERROR');
    expect((caught as FallowRushError).message).toContain('fallow config show --path');
  });

  it('names the deadline when the lookup was killed', () => {
    expect(() =>
      repoConfigPath({ status: null, stdout: '', stderr: '', timedOutAfterMs: 2000 }, cwd),
    ).toThrow(/did not finish within 2 s/);
  });

  it('reports a spawn failure as an engine error', () => {
    expect(() =>
      repoConfigPath({ status: null, stdout: '', stderr: '', error: new Error('ENOENT') }, cwd),
    ).toThrow(/could not run .*ENOENT/);
  });
});

describe('resolvedFramework (fallow config show)', () => {
  it('reads the framework list', () => {
    expect(resolvedFramework({ framework: [{ name: 'jobs' }] }, '/repo')).toEqual([
      { name: 'jobs' },
    ]);
  });

  it('refuses a framework that is not a list', () => {
    expect(() => resolvedFramework({ framework: { name: 'jobs' } }, '/repo')).toThrow(
      /"framework" that is not a list/,
    );
  });
});
