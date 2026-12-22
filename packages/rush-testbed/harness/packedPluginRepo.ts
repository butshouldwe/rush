import fs from 'node:fs';
import path from 'node:path';
import {
  expectOk,
  fixturePnpmVersion,
  fixtureRushVersion,
  run,
  rushBin,
  tmpDir,
  type RunResult,
} from './lib.js';

/** Create a disposable Rush workspace with real packed plugins in one autoinstaller. */
export function write(root: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

export function git(root: string, ...args: string[]): RunResult {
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

export function rush(root: string, args: string[]): RunResult {
  return run(rushBin, ['--quiet', ...args], root);
}

export function createPluginRepo(
  suite: string,
  plugins: Readonly<Record<string, string>>,
  configure: (root: string) => void,
): string {
  const rushVersion = fixtureRushVersion();
  const root = path.join(tmpDir, `${suite}-rush-${rushVersion}`);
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
        plugins: Object.keys(plugins).map((pluginName) => ({
          packageName: `@butshouldwe/${pluginName}`,
          pluginName,
          autoinstallerName: 'rush-plugins',
        })),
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
        dependencies: Object.fromEntries(
          Object.entries(plugins).map(([name, tarball]) => [
            `@butshouldwe/${name}`,
            `file:${tarball}`,
          ]),
        ),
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

  configure(root);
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
