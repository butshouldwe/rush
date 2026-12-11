import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  expectOk,
  fixturePnpmVersion,
  fixtureRushVersion,
  gitStatusTestbed,
  packPlugin,
  run,
  rushBin,
  tmpDir,
  type RunResult,
} from './lib.js';

/**
 * rush-oxfmt-plugin end to end: the packed tarball, installed through a real
 * autoinstaller, driven by real `rush` and real `git`, at the Rush version of
 * this harness run (the fixture's own, or TESTBED_RUSH_VERSION; CI runs both
 * lanes, one at the 5.172.0 floor). Staging needs a git repository of its
 * own, so the suite builds a fresh repository under tmp/ (gitignored) instead
 * of using the shared fixture/.
 */

const RUSH_VERSION = fixtureRushVersion();
const OPTIONS_FILE = 'common/config/rush-plugins/rush-oxfmt-plugin.json';
const OXFMT_VERSION = '0.82.0';
const MESSY = 'export const   x="a"\n';
const TIDY = "export const x = 'a'\n";

let tarball: string;

beforeAll(() => {
  tarball = packPlugin('rush-oxfmt-plugin');
}, 600_000);

function write(root: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

function git(root: string, ...args: string[]): RunResult {
  const result = run(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    root,
  );
  expectOk(result, `git ${args.join(' ')}`);
  return result;
}

/** A one-project Rush repo with the plugin wired through an autoinstaller. */
function createRepo(rushVersion: string): string {
  const root = path.join(tmpDir, `oxfmt-rush-${rushVersion}`);
  fs.rmSync(root, { recursive: true, force: true });
  write(
    root,
    'rush.json',
    JSON.stringify({
      $schema: 'https://developer.microsoft.com/json-schemas/rush/v5/rush.schema.json',
      rushVersion,
      pnpmVersion: fixturePnpmVersion(),
      nodeSupportedVersionRange: '>=22.0.0 <27.0.0',
      projects: [{ packageName: 'app', projectFolder: 'projects/app' }],
    }),
  );
  write(
    root,
    'projects/app/package.json',
    '{ "name": "app", "version": "1.0.0", "private": true }\n',
  );
  write(root, 'common/config/rush/pnpm-config.json', '{ "useWorkspaces": true }\n');
  write(root, 'common/config/rush/.npmrc', 'registry=https://registry.npmjs.org/\n');
  write(
    root,
    'common/config/rush/rush-plugins.json',
    JSON.stringify({
      plugins: [
        {
          packageName: '@butshouldwe/rush-oxfmt-plugin',
          pluginName: 'rush-oxfmt-plugin',
          autoinstallerName: 'rush-plugins',
        },
      ],
    }),
  );
  write(root, OPTIONS_FILE, '{ "baseRef": "main" }\n');
  write(
    root,
    'common/autoinstallers/rush-plugins/package.json',
    JSON.stringify({
      name: 'rush-plugins',
      version: '0.0.0',
      private: true,
      dependencies: { '@butshouldwe/rush-oxfmt-plugin': `file:${tarball}`, oxfmt: OXFMT_VERSION },
    }),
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
  write(
    root,
    '.oxfmtrc.json',
    '{ "semi": false, "singleQuote": true, "ignorePatterns": ["*.json"] }\n',
  );
  write(root, 'projects/app/src/index.ts', TIDY);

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

function rush(root: string, args: string[]): RunResult {
  return run(rushBin, ['--quiet', ...args], root);
}

describe(`rush-oxfmt-plugin on Rush ${RUSH_VERSION}`, () => {
  let root: string;
  beforeAll(() => {
    root = createRepo(RUSH_VERSION);
  }, 900_000);

  it(`runs under Rush ${RUSH_VERSION}`, () => {
    const result = run(rushBin, ['list'], root);
    expectOk(result, 'rush list');
    expect(result.stdout).toContain(`Rush Multi-Project Build Tool ${RUSH_VERSION}`);
  });

  it('exits 0 on a formatted repo', () => {
    const result = rush(root, ['oxfmt-check']);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('all formatted');
  });

  it('exits 1 for unformatted files and names them, then formats them', () => {
    write(root, 'projects/app/src/messy.ts', MESSY);
    const check = rush(root, ['oxfmt-check']);
    expect(check.status).toBe(1);
    expect(check.stdout + check.stderr).toContain('projects/app/src/messy.ts');
    expect(check.stdout + check.stderr).not.toContain('ERROR:');

    expectOk(rush(root, ['oxfmt']), 'rush oxfmt');
    expect(fs.readFileSync(path.join(root, 'projects/app/src/messy.ts'), 'utf8')).toBe(TIDY);
    expect(rush(root, ['oxfmt-check']).status).toBe(0);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'messy formatted');
  });

  it('exits 3 when oxfmt cannot parse a file', () => {
    write(root, 'projects/app/src/broken.ts', 'export const = = ;\n');
    try {
      expect(rush(root, ['oxfmt-check']).status).toBe(3);
    } finally {
      fs.rmSync(path.join(root, 'projects/app/src/broken.ts'));
    }
  });

  it('exits 2 for conflicting scopes, with its own message and no generic Rush error', () => {
    const result = rush(root, ['oxfmt-check', '--staged', '--changed']);
    expect(result.status).toBe(2);
    expect(result.stderr + result.stdout).toContain('--staged cannot be combined');
    expect(result.stderr + result.stdout).not.toContain('ERROR:');
  });

  it('runs on every default without an options file', () => {
    const file = path.join(root, OPTIONS_FILE);
    const saved = fs.readFileSync(file);
    fs.rmSync(file);
    try {
      const result = rush(root, ['oxfmt-check']);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('all formatted');
    } finally {
      fs.writeFileSync(file, saved);
    }
  });

  it('exits 2 for an invalid options file, with its own message and no generic Rush error', () => {
    const file = path.join(root, OPTIONS_FILE);
    const saved = fs.readFileSync(file);
    fs.writeFileSync(file, '{ "baseRef": "main", "exclude": "dist/**" }\n');
    try {
      const result = rush(root, ['oxfmt-check']);
      expect(result.status).toBe(2);
      expect(result.stderr + result.stdout).toContain(
        '"exclude" must be an array of non-empty strings',
      );
      expect(result.stderr + result.stdout).not.toContain('ERROR:');
    } finally {
      fs.writeFileSync(file, saved);
    }
  });

  it('passes --base to git as one argument, byte for byte', () => {
    const base = `main; echo "it's" $HOME \`true\``;
    const result = rush(root, ['oxfmt-check', '--base', base]);
    expect(result.status).toBe(2);
    expect(result.stderr + result.stdout).toContain(`between HEAD and ${base}`);
  });

  it('checks only files changed since the base branch', () => {
    git(root, 'checkout', '-q', '-b', 'feature');
    write(root, 'projects/app/src/feature.ts', MESSY);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'feature');
    try {
      const result = rush(root, ['oxfmt-check', '--changed']);
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toContain('since main');
      expect(result.stdout + result.stderr).toContain('projects/app/src/feature.ts');
    } finally {
      git(root, 'checkout', '-q', 'main');
    }
  });

  it('formats staged files from a pre-commit hook, leaving unstaged edits alone', () => {
    const hook = path.join(root, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hook, `#!/bin/sh\nexec "${rushBin}" --quiet oxfmt --staged\n`);
    fs.chmodSync(hook, 0o755);
    try {
      write(root, 'projects/app/src/full.ts', MESSY);
      write(root, 'projects/app/src/part.ts', MESSY);
      git(root, 'add', 'projects/app/src/full.ts', 'projects/app/src/part.ts');
      const unstaged = `${MESSY}export const   y=1\n`;
      write(root, 'projects/app/src/part.ts', unstaged);
      git(root, 'commit', '-q', '-m', 'via hook');

      expect(git(root, 'show', 'HEAD:projects/app/src/full.ts').stdout).toBe(TIDY);
      expect(git(root, 'show', 'HEAD:projects/app/src/part.ts').stdout).toBe(TIDY);
      expect(fs.readFileSync(path.join(root, 'projects/app/src/part.ts'), 'utf8')).toBe(unstaged);
    } finally {
      fs.rmSync(hook);
      git(root, 'checkout', '-q', '--', '.');
    }
  });

  it('is not loaded for commands it does not provide', () => {
    const marker = path.join('@butshouldwe', 'rush-oxfmt-plugin', 'dist', 'plugin.cjs');
    const list = run(rushBin, ['--debug', 'list'], root);
    expectOk(list, 'rush --debug list');
    expect(list.stdout + list.stderr).not.toContain(marker);
    const check = run(rushBin, ['--debug', 'oxfmt-check'], root);
    expect(check.stdout + check.stderr).toContain(marker);
  });
});

describe('§0 no-mutation rule', () => {
  it('leaves the testbed clean (every repo above lives in the gitignored tmp/)', () => {
    expect(gitStatusTestbed()).toEqual([]);
  });
});
