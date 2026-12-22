import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { fixtureRushVersion, packPlugin, readJson } from './lib.js';
import { createPluginRepo, git, rush, write } from './packedPluginRepo.js';

const plugin = 'rush-hook-runner-plugin';
const sibling = 'rush-manifest-lint-plugin';
const manifest = 'projects/web-app/package.json';
const marker = 'common/temp/pre-commit-marker';

describe(`${plugin} on Rush ${fixtureRushVersion()}`, () => {
  let root: string;

  beforeAll(() => {
    root = createPluginRepo(
      'hook-runner',
      { [plugin]: packPlugin(plugin), [sibling]: packPlugin(sibling) },
      (fixture) => {
        write(
          fixture,
          `common/config/rush-plugins/${sibling}.json`,
          JSON.stringify({
            rules: { forbiddenFields: { fields: ['packageManager'] } },
          }),
        );
        write(
          fixture,
          `common/config/rush-plugins/${plugin}.json`,
          JSON.stringify({
            hooks: {
              'pre-commit': {
                stages: [
                  {
                    id: 'write-marker',
                    kind: 'command',
                    command: process.execPath,
                    args: [
                      '-e',
                      'require("node:fs").writeFileSync(process.argv[1], "command ran\\n")',
                      marker,
                    ],
                  },
                  {
                    id: 'lint-index',
                    kind: 'globalPlugin',
                    commandName: 'manifest-lint',
                    pluginName: sibling,
                    parameters: { '--staged': true },
                  },
                ],
              },
            },
          }),
        );
      },
    );
  }, 900_000);

  it.each([
    {
      case: 'passes when the installed sibling accepts the staged manifest',
      staged: { description: 'valid' },
      exitCode: 0,
      status: 'passed',
      diagnostic: '0 violations',
    },
    {
      case: 'fails when the installed sibling rejects the staged manifest',
      staged: { packageManager: 'pnpm@11.11.0' },
      exitCode: 1,
      status: 'failed',
      diagnostic: '[forbiddenFields]',
    },
  ])('$case', ({ staged, exitCode, status, diagnostic }) => {
    const report = path.join(root, 'common/temp', `pre-commit-${status}.json`);
    const markerFile = path.join(root, marker);
    fs.rmSync(markerFile, { force: true });
    write(root, manifest, JSON.stringify({ ...readJson(path.join(root, manifest)), ...staged }));
    git(root, 'add', '--', manifest);
    try {
      const result = rush(root, ['pre-commit', '--json-file', report]);
      expect(result.status, result.stdout + result.stderr).toBe(exitCode);
      expect(fs.readFileSync(markerFile, 'utf8')).toBe('command ran\n');
      expect(readJson(report)).toMatchObject({
        exitCode,
        data: {
          steps: [
            { id: 'write-marker', kind: 'command', exitCode: 0, status: 'passed' },
            {
              id: 'lint-index',
              kind: 'globalPlugin',
              exitCode,
              status,
              output: expect.stringContaining(diagnostic),
            },
          ],
        },
      });
    } finally {
      git(root, 'restore', '--staged', '--worktree', '--', manifest);
    }
  });
});
