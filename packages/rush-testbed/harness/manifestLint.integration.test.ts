import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  fixtureRushVersion,
  gitStatusTestbed,
  packPlugin,
  readJson,
  repoRoot,
  rushBin,
} from './lib.js';
import { createPluginRepo, git, rush, write } from './packedPluginRepo.js';

/**
 * rush-manifest-lint-plugin end to end: the packed tarball, installed through a
 * real autoinstaller in a scratch Rush workspace under gitignored tmp/, driven
 * by real `rush` and real `git` at the harness's Rush version (including 5.172.0).
 */

const RUSH_VERSION = fixtureRushVersion();
const OPTIONS_FILE = 'common/config/rush-plugins/rush-manifest-lint-plugin.json';

let tarball: string;

beforeAll(() => {
  tarball = packPlugin('rush-manifest-lint-plugin');
}, 600_000);

describe(`rush-manifest-lint-plugin on Rush ${RUSH_VERSION}`, () => {
  let root: string;

  beforeAll(() => {
    root = createPluginRepo(
      'manifest-lint',
      { 'rush-manifest-lint-plugin': tarball },
      (fixture) => {
        write(
          fixture,
          OPTIONS_FILE,
          JSON.stringify({
            baseRef: 'main',
            rules: { forbiddenFields: { fields: ['packageManager'] } },
          }) + '\n',
        );
      },
    );
  }, 900_000);

  it('resolves the README schema path from the installed plugin options directory', () => {
    const readme = fs.readFileSync(
      path.join(repoRoot, 'packages/rush-manifest-lint-plugin/README.md'),
      'utf8',
    );
    const schemaPath = readme.match(
      /^\s*"\$schema": "([^"\n]*\/node_modules\/[^"\n]+schema\.json)"/m,
    )?.[1];
    expect(schemaPath).toBeDefined();
    const resolved = path.resolve(root, path.dirname(OPTIONS_FILE), schemaPath!);
    const schema = readJson(resolved);
    expect(schema).toMatchObject({ type: 'object', properties: { rules: expect.any(Object) } });
  });

  it('exits 0 on clean manifests and writes non-clobbering --json-file envelopes', () => {
    const jsonFile = path.join(root, 'common', 'temp', 'manifest-lint-result.json');
    fs.rmSync(jsonFile, { force: true });
    const result = rush(root, ['manifest-lint', '--all', '--json-file', jsonFile]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const envelope = readJson<{ status: string; exitCode: number; data: { checkedCount: number } }>(
      jsonFile,
    );
    expect(envelope).toMatchObject({ status: 'success', exitCode: 0, data: { checkedCount: 2 } });

    const repeat = rush(root, ['manifest-lint', '--all', '--json-file', jsonFile]);
    expect(repeat.status).toBe(2);
    expect(repeat.stderr + repeat.stdout).toContain('already exists');
    expect(repeat.stderr + repeat.stdout).not.toContain('ERROR:');
  });

  it('exits 1 without generic Rush ERROR: output on workspaceProtocol violations', () => {
    const appManifest = path.join(root, 'projects/web-app/package.json');
    const saved = fs.readFileSync(appManifest, 'utf8');
    try {
      fs.writeFileSync(
        appManifest,
        JSON.stringify(
          {
            name: 'web-app',
            version: '1.0.0',
            private: true,
            peerDependencies: { '@fixture/lib-core': '^1.0.0' },
          },
          null,
          2,
        ) + '\n',
      );
      const res = rush(root, ['manifest-lint', '--project', 'web-app']);
      expect(res.status).toBe(1);
      expect(res.stderr + res.stdout).toContain('workspaceProtocol');
      expect(res.stderr + res.stdout).not.toContain('ERROR:');
    } finally {
      fs.writeFileSync(appManifest, saved);
    }
  });

  it('formats partially staged package.json in the index only during a pre-commit hook', () => {
    const hook = path.join(root, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hook, `#!/bin/sh\nexec "${rushBin}" --quiet manifest-format --staged\n`);
    fs.chmodSync(hook, 0o755);
    try {
      const messyStaged =
        '{\n  "private": true,\n  "version": "1.0.0",\n  "name": "@fixture/lib-core"\n}\n';
      const unstagedWorktree =
        '{\n  "private": true,\n  "version": "1.0.0",\n  "name": "@fixture/lib-core",\n  "description": "unstaged"\n}\n';
      write(root, 'projects/lib-core/package.json', messyStaged);
      git(root, 'add', 'projects/lib-core/package.json');
      write(root, 'projects/lib-core/package.json', unstagedWorktree);

      git(root, 'commit', '-q', '-m', 'format staged manifest');
      expect(git(root, 'show', 'HEAD:projects/lib-core/package.json').stdout).toBe(
        '{\n  "name": "@fixture/lib-core",\n  "version": "1.0.0",\n  "private": true\n}\n',
      );
      expect(fs.readFileSync(path.join(root, 'projects/lib-core/package.json'), 'utf8')).toBe(
        unstagedWorktree,
      );
    } finally {
      fs.rmSync(hook, { force: true });
      git(root, 'checkout', '-q', '--', '.');
    }
  });
});

describe('§0 no-mutation rule', () => {
  it('leaves the testbed clean (every scratch repo lives under gitignored tmp/)', () => {
    expect(gitStatusTestbed()).toEqual([]);
  });
});
