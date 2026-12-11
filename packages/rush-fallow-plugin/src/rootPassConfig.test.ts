import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FallowRushError } from './errors.js';
import {
  repoConfigPath,
  resolvedFramework,
  rootPassConfigDocument,
  TEST_FILE_PATTERNS,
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
      detection: {
        type: 'any',
        conditions: TEST_FILE_PATTERNS.map((pattern) => ({ type: 'fileExists', pattern })),
      },
      entryPoints: TEST_FILE_PATTERNS,
      entryPointRole: 'test',
    });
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
  it('writes under common/temp, extends the repository config by a real relative path, and removes itself', () => {
    const root = tmp('fallow-rpc-root-');
    const config = path.join(root, '.fallowrc.json');
    fs.writeFileSync(config, '{}\n');
    const written = writeRootPassConfig(root, config, [{ name: 'jobs' }]);

    const dir = path.dirname(written.file);
    expect(path.dirname(dir)).toBe(path.join(root, 'common', 'temp'));
    expect(path.basename(dir)).toMatch(/^fallow-rush-config-/);
    const document = JSON.parse(fs.readFileSync(written.file, 'utf8')) as {
      extends: string;
      framework: unknown[];
    };
    expect(document.extends).toBe('../../../.fallowrc.json');
    expect(path.resolve(fs.realpathSync(dir), document.extends)).toBe(fs.realpathSync(config));
    expect(document.framework).toEqual([{ name: 'jobs' }, testFilesPlugin()]);

    written.dispose();
    written.dispose();
    expect(tree(path.join(root, 'common', 'temp'))).toEqual([]);
  });

  it('computes the relative path between real paths when the Rush root is reached through a link', () => {
    const real = tmp('fallow-rpc-real-');
    const via = path.join(tmp('fallow-rpc-via-'), 'linked-root');
    fs.symlinkSync(real, via, process.platform === 'win32' ? 'junction' : 'dir');
    const config = path.join(real, '.fallowrc.json');
    fs.writeFileSync(config, '{}\n');
    const written = writeRootPassConfig(via, path.join(via, '.fallowrc.json'), []);
    const document = JSON.parse(fs.readFileSync(written.file, 'utf8')) as { extends: string };
    expect(path.resolve(fs.realpathSync(path.dirname(written.file)), document.extends)).toBe(
      fs.realpathSync(config),
    );
    written.dispose();
  });

  it('without a repository config writes no extends', () => {
    const root = tmp('fallow-rpc-root-');
    const written = writeRootPassConfig(root, undefined, []);
    expect(JSON.parse(fs.readFileSync(written.file, 'utf8'))).toEqual({
      framework: [testFilesPlugin()],
    });
    written.dispose();
  });

  it('through a linked common/temp creates and removes only its own folder', () => {
    const root = tmp('fallow-rpc-root-');
    const outside = tmp('fallow-rpc-outside-');
    fs.writeFileSync(path.join(outside, 'sentinel'), 'outside bytes');
    fs.mkdirSync(path.join(root, 'common'));
    fs.symlinkSync(
      outside,
      path.join(root, 'common', 'temp'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const written = writeRootPassConfig(root, undefined, []);
    expect(tree(outside)).toHaveLength(3); // the sentinel, the folder, the config
    written.dispose();
    expect(tree(outside)).toEqual(['sentinel']);
    expect(fs.readFileSync(path.join(outside, 'sentinel'), 'utf8')).toBe('outside bytes');
  });

  it('leaves nothing behind when the repository config cannot be resolved', () => {
    const root = tmp('fallow-rpc-root-');
    expect(() => writeRootPassConfig(root, path.join(root, 'missing.json'), [])).toThrow(/ENOENT/);
    expect(tree(path.join(root, 'common', 'temp'))).toEqual([]);
  });
});

describe('repoConfigPath (fallow config --path)', () => {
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
    expect((caught as FallowRushError).message).toContain('fallow config --path');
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

describe('resolvedFramework (fallow config)', () => {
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
