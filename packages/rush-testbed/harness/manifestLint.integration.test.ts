import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  expectOk,
  fixturePnpmVersion,
  fixtureRushVersion,
  gitStatusTestbed,
  packPlugin,
  readJson,
  run,
  rushBin,
  tmpDir,
  type RunResult,
} from './lib.js';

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

function write(root: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

function git(root: string, ...args: string[]): RunResult {
  const result = run(
    'git',
    [
      '-c',
      'user.name=test',
      '-c',
      'user.email=t@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    root,
  );
  expectOk(result, `git ${args.join(' ')}`);
  return result;
}

function rush(root: string, args: string[]): RunResult {
  return run(rushBin, ['--quiet', ...args], root);
}

function createRepo(rushVersion: string): string {
  const root = path.join(tmpDir, `manifest-lint-rush-${rushVersion}`);
  fs.rmSync(root, { recursive: true, force: true });

  write(
    root,
    'rush.json',
    JSON.stringify(
      {
        $schema: 'https://developer.microsoft.com/json-schemas/rush/v5/rush.schema.json',
        rushVersion,
        pnpmVersion: fixturePnpmVersion(),
        nodeSupportedVersionRange: '>=22.0.0 <27.0.0',
        projects: [
          { packageName: '@fixture/lib-core', projectFolder: 'projects/lib-core' },
          { packageName: 'web-app', projectFolder: 'projects/web-app' },
        ],
      },
      null,
      2,
    ) + '\n',
  );
  write(
    root,
    'projects/lib-core/package.json',
    JSON.stringify({ name: '@fixture/lib-core', version: '1.0.0', private: true }, null, 2) + '\n',
  );
  write(
    root,
    'projects/web-app/package.json',
    JSON.stringify(
      {
        name: 'web-app',
        version: '1.0.0',
        private: true,
        dependencies: { '@fixture/lib-core': 'workspace:*' },
      },
      null,
      2,
    ) + '\n',
  );
  write(root, 'common/config/rush/pnpm-config.json', '{ "useWorkspaces": true }\n');
  write(root, 'common/config/rush/.npmrc', 'registry=https://registry.npmjs.org/\n');
  write(
    root,
    'common/config/rush/rush-plugins.json',
    JSON.stringify(
      {
        plugins: [
          {
            packageName: '@butshouldwe/rush-manifest-lint-plugin',
            pluginName: 'rush-manifest-lint-plugin',
            autoinstallerName: 'rush-plugins',
          },
        ],
      },
      null,
      2,
    ) + '\n',
  );
  write(
    root,
    OPTIONS_FILE,
    JSON.stringify(
      {
        baseRef: 'main',
        rules: {
          forbiddenFields: { fields: ['packageManager'] },
        },
      },
      null,
      2,
    ) + '\n',
  );
  write(
    root,
    'common/autoinstallers/rush-plugins/package.json',
    JSON.stringify(
      {
        name: 'rush-plugins',
        version: '0.0.0',
        private: true,
        dependencies: { '@butshouldwe/rush-manifest-lint-plugin': `file:${tarball}` },
      },
      null,
      2,
    ) + '\n',
  );
  write(root, 'common/autoinstallers/rush-plugins/pnpm-workspace.yaml', 'packages: []\n');
  write(
    root,
    '.gitignore',
    [
      'common/temp/',
      'common/scripts/',
      'common/config/rush/pnpm-lock.yaml',
      'common/config/rush/repo-state.json',
      'common/autoinstallers/*/node_modules/',
      'common/autoinstallers/*/.rush/',
      'common/autoinstallers/*/rush-plugins/',
      'common/autoinstallers/*/.npmrc',
      'common/autoinstallers/*/pnpm-lock.yaml',
      'projects/*/.rush/',
      '',
    ].join('\n'),
  );

  git(root, 'init', '-q', '-b', 'main');
  expectOk(
    rush(root, ['update-autoinstaller', '--name', 'rush-plugins']),
    'rush update-autoinstaller',
  );
  expectOk(rush(root, ['update']), 'rush update');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}

describe(`rush-manifest-lint-plugin on Rush ${RUSH_VERSION}`, () => {
  let root: string;

  beforeAll(() => {
    root = createRepo(RUSH_VERSION);
  }, 900_000);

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
