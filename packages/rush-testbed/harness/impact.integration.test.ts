import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { expectOk, fixtureRushVersion, packPlugin, readJson } from './lib.js';
import { createPluginRepo, git, rush, write } from './packedPluginRepo.js';

const plugin = 'rush-impact-plugin';
const source = 'projects/lib-core/src/index.js';
const webDeploy = 'common/config/rush/deploy-web.json';

interface ImpactEnvelope {
  status: string;
  exitCode: number;
  data: {
    rootTriggered: boolean;
    packageNames: string[];
    impactedProjects: { packageName: string; direct: boolean }[];
    deployScenarios?: { name: string; configRelativePath: string }[];
  };
}

describe(`${plugin} on Rush ${fixtureRushVersion()}`, () => {
  let root: string;
  const deployment = JSON.stringify({ deploymentProjectNames: ['web-app'] });

  beforeAll(() => {
    root = createPluginRepo('impact', { [plugin]: packPlugin(plugin) }, (fixture) => {
      write(fixture, source, 'export const answer = 41;\n');
      write(fixture, webDeploy, `${deployment}\n`);
      write(fixture, 'common/config/rush/deploy-docs.json', `${deployment}\n`);
    });
  }, 900_000);

  it('reports a changed workspace project and its dependent from Rush’s graph', () => {
    const report = path.join(root, 'common/temp/impact-projects.json');
    write(root, source, 'export const answer = 42;\n');
    git(root, 'add', '--', source);
    try {
      expectOk(rush(root, ['impact', '--staged', '--json-file', report]), 'rush impact');
      expect(readJson<ImpactEnvelope>(report)).toMatchObject({
        status: 'success',
        exitCode: 0,
        data: {
          rootTriggered: false,
          packageNames: ['@fixture/lib-core', 'web-app'],
          impactedProjects: [
            { packageName: '@fixture/lib-core', direct: true },
            { packageName: 'web-app', direct: false },
          ],
        },
      });
    } finally {
      git(root, 'restore', '--staged', '--worktree', '--', source);
    }
  });

  it('keeps a deploy configuration change scoped to its own scenario', () => {
    const report = path.join(root, 'common/temp/impact-deploy.json');
    write(root, webDeploy, `// Updated deployment notes\n${deployment}\n`);
    git(root, 'add', '--', webDeploy);
    try {
      expectOk(
        rush(root, ['impact', '--staged', '--deploy-scenarios', '--json-file', report]),
        'rush impact --deploy-scenarios',
      );
      expect(readJson<ImpactEnvelope>(report).data).toMatchObject({
        rootTriggered: false,
        packageNames: [],
        deployScenarios: [{ name: 'web', configRelativePath: webDeploy }],
      });
    } finally {
      git(root, 'restore', '--staged', '--worktree', '--', webDeploy);
    }
  });

  it('appends parseable GitHub output values for the impacted projects', () => {
    const output = path.join(root, 'common/temp/github-output');
    fs.writeFileSync(output, 'previous=true\n');
    write(root, source, 'export const answer = 43;\n');
    git(root, 'add', '--', source);
    try {
      expectOk(
        rush(root, ['impact', '--staged', '--github-output', output]),
        'rush impact --github-output',
      );
      const values = Object.fromEntries(
        fs
          .readFileSync(output, 'utf8')
          .trimEnd()
          .split('\n')
          .map((line) => {
            const separator = line.indexOf('=');
            expect(separator, line).toBeGreaterThan(0);
            return [line.slice(0, separator), JSON.parse(line.slice(separator + 1)) as unknown];
          }),
      );
      expect(values).toEqual({
        previous: true,
        projects: ['@fixture/lib-core', 'web-app'],
        project_folders: ['projects/lib-core', 'projects/web-app'],
        project_count: 2,
        has_impact: true,
        root_triggered: false,
        matrix: {
          include: [
            { packageName: '@fixture/lib-core', projectFolder: 'projects/lib-core', direct: true },
            { packageName: 'web-app', projectFolder: 'projects/web-app', direct: false },
          ],
        },
      });
    } finally {
      git(root, 'restore', '--staged', '--worktree', '--', source);
    }
  });
});
