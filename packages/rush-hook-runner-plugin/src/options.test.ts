import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlreadyReportedError as RushAlreadyReportedError } from '@rushstack/node-core-library';
import { afterEach, describe, expect, it } from 'vitest';
import { ALREADY_REPORTED_ERROR_UUID, AlreadyReportedError } from './alreadyReportedError.js';
import { compileGlobs } from './glob.js';
import { OPTIONS_FILE, PLUGIN_NAME, readOptions } from './options.js';
import { COMMAND_HOOKS, PARAMETERS, RushHookRunnerPlugin } from './plugin.js';
import { ExitCode } from './types.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (file: string) =>
  JSON.parse(fs.readFileSync(path.join(packageRoot, file), 'utf8')) as Record<string, unknown>;

function fakeSession() {
  const taps = new Map<string, (command: unknown) => Promise<void>>();
  const lines: string[] = [];
  const session = {
    hooks: {
      runGlobalCustomCommand: {
        for: (name: string) => ({
          tapPromise: (_plugin: string, fn: (command: unknown) => Promise<void>) => {
            taps.set(name, fn);
          },
        }),
      },
    },
    getLogger: () => ({
      terminal: {
        writeLine: (line: string) => lines.push(line),
        writeErrorLine: (line: string) => lines.push(line),
      },
    }),
  };
  return { session, taps, lines };
}

function fakeCommand(scalars: Record<string, unknown>) {
  const cmd = {
    handled: false,
    setHandled() {
      cmd.handled = true;
    },
    getCustomParametersByLongName(longName: string) {
      return { value: scalars[longName] };
    },
  };
  return cmd;
}

describe('AlreadyReportedError interop (parity pin with @rushstack/node-core-library)', () => {
  it('is an instance of the real class via TypeUuid', () => {
    expect(new AlreadyReportedError()).toBeInstanceOf(RushAlreadyReportedError);
  });

  it('pins the exact TypeUuid registered by @rushstack/node-core-library', () => {
    const real = RushAlreadyReportedError.prototype as unknown as Record<symbol, unknown>;
    expect(real[Symbol.for('TypeUuid.classPrototypeUuid')]).toBe(ALREADY_REPORTED_ERROR_UUID);
  });
});

describe('compileGlobs (with brace alternation)', () => {
  it('matches *, **, ?, and {a,b,c} segment alternations', () => {
    const match = compileGlobs(['**/*.{ts,tsx,json}', 'common/changes/@scope/partner-config/**']);
    expect(match('packages/ui/src/Button.tsx')).toBe(true);
    expect(match('package.json')).toBe(true);
    expect(match('packages/ui/README.md')).toBe(false);
    expect(match('common/changes/@scope/partner-config/change.md')).toBe(true);
  });
});

describe('readOptions', () => {
  it('accepts valid multi-hook sequential and parallel configurations', () => {
    const parsed = readOptions({
      baseRef: 'origin/main',
      skipEnv: 'SKIP_ALL_HOOKS',
      hooks: {
        'pre-commit': {
          mode: 'fail-fast',
          skipEnv: 'SKIP_PRE_COMMIT',
          stages: [
            {
              id: 'auto-patch',
              kind: 'command',
              whenStagedGlobs: ['common/changes/**'],
              command: 'node',
              args: ['tools/patch.mjs', '{stagedFiles}'],
              refreshGitAfter: true,
            },
            {
              name: 'lint-and-format',
              maxConcurrency: 2,
              parallel: [
                {
                  id: 'manifest-lint',
                  kind: 'module',
                  whenStagedGlobs: ['**/package.json'],
                  module: './tools/lint.mjs',
                  exportName: 'lintManifests',
                },
                {
                  id: 'oxfmt',
                  kind: 'globalPlugin',
                  whenStagedGlobs: ['**/*.{ts,tsx}'],
                  commandName: 'oxfmt',
                  parameters: { '--staged': true },
                },
              ],
            },
          ],
        },
      },
    });
    expect(parsed.ok).toBe(true);
  });

  it('collects configuration errors for duplicate step IDs, bad env names, and invalid step fields', () => {
    const parsed = readOptions({
      unknownTop: 1,
      skipEnv: '123-bad',
      hooks: {
        'pre-commit': {
          mode: 'invalid-mode',
          stages: [
            {
              id: 'dup',
              kind: 'globalPlugin',
              commandName: 'oxfmt',
              parameters: { badFlagWithoutDashes: true },
            },
            {
              name: 'grp',
              maxConcurrency: 0,
              parallel: [
                {
                  id: 'dup',
                  kind: 'command',
                  command: '',
                  timeoutMs: -5,
                },
              ],
            },
          ],
        },
      },
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems).toEqual([
        'unknown option "unknownTop"',
        'options.skipEnv must be a valid environment variable name',
        'hooks["pre-commit"].mode must be "fail-fast" or "collect-all"',
        'hooks["pre-commit"].stages[0].parameters key "badFlagWithoutDashes" must start with "--"',
        'hooks["pre-commit"].stages[1].maxConcurrency must be an integer >= 1',
        'hooks["pre-commit"].stages[1].parallel[0].id "dup" is duplicated within the same hook',
        'hooks["pre-commit"].stages[1].parallel[0].command must be a non-empty string',
        'hooks["pre-commit"].stages[1].parallel[0].timeoutMs must be a positive integer <= 3600000',
      ]);
    }
  });
});

describe('published manifest & command-line contract', () => {
  const manifest = readJson('rush-plugin-manifest.json') as {
    plugins: Array<Record<string, unknown>>;
  };
  const commandLine = readJson('command-line.json') as {
    commands: Array<Record<string, unknown> & { name: string }>;
    parameters: Array<{ longName: string; associatedCommands: string[] }>;
  };
  const pkg = readJson('package.json') as {
    files: string[];
    dependencies?: Record<string, string>;
  };

  it('declares rush-hook-runner-plugin with hook-run, pre-commit, and pre-push and no optionsSchema', () => {
    expect(manifest.plugins).toHaveLength(1);
    const entry = manifest.plugins[0]!;
    expect(entry['pluginName']).toBe(PLUGIN_NAME);
    expect(entry['entryPoint']).toBe('./dist/plugin.cjs');
    expect(entry['commandLineJsonFilePath']).toBe('./command-line.json');
    expect((entry['associatedCommands'] as string[]).toSorted()).toEqual(
      Object.keys(COMMAND_HOOKS).toSorted(),
    );
    expect(entry).not.toHaveProperty('optionsSchema');
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.files).toEqual(
      expect.arrayContaining(['dist', 'rush-plugin-manifest.json', 'command-line.json']),
    );
  });

  it('matches PARAMETERS table with command-line.json declarations', () => {
    expect(commandLine.commands.map((c) => c.name).toSorted()).toEqual(
      Object.keys(COMMAND_HOOKS).toSorted(),
    );
    for (const [cmdName, expectedParams] of Object.entries(PARAMETERS)) {
      const actual = commandLine.parameters
        .filter((p) => p.associatedCommands.includes(cmdName))
        .map((p) => p.longName);
      expect(actual, cmdName).toEqual([...expectedParams]);
    }
  });
});

describe('RushHookRunnerPlugin', () => {
  const savedExitCode = process.exitCode;
  afterEach(() => {
    process.exitCode = savedExitCode;
  });

  it('taps hook-run, pre-commit, and pre-push and exits 2 on invalid options or missing --hook', async () => {
    const invalid = fakeSession();
    new RushHookRunnerPlugin({ nope: true }).apply(
      invalid.session as never,
      { rushJsonFolder: '/nowhere' } as never,
    );
    expect([...invalid.taps.keys()].toSorted()).toEqual(['hook-run', 'pre-commit', 'pre-push']);

    await expect(invalid.taps.get('pre-commit')!(fakeCommand({}))).rejects.toBeInstanceOf(
      RushAlreadyReportedError,
    );
    expect(process.exitCode).toBe(ExitCode.Usage);
    expect(invalid.lines.join('\n')).toContain(`${OPTIONS_FILE} is not valid`);

    const missingHook = fakeSession();
    new RushHookRunnerPlugin({ hooks: {} }).apply(
      missingHook.session as never,
      { rushJsonFolder: '/nowhere' } as never,
    );
    await expect(missingHook.taps.get('hook-run')!(fakeCommand({}))).rejects.toBeInstanceOf(
      RushAlreadyReportedError,
    );
    expect(process.exitCode).toBe(ExitCode.Usage);
    expect(missingHook.lines.join('\n')).toContain('Missing hook name');
  });
});
