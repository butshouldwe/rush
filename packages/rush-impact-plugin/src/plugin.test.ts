import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlreadyReportedError as RushAlreadyReportedError } from '@rushstack/node-core-library';
import { afterEach, describe, expect, it } from 'vitest';
import { ALREADY_REPORTED_ERROR_UUID, AlreadyReportedError } from './alreadyReportedError.js';
import { OPTIONS_FILE, PLUGIN_NAME, readOptions } from './options.js';
import { COMMAND_NAME, PARAMETERS, RushImpactPlugin } from './plugin.js';
import { realTmpDir } from './testing/realTmpDir.js';
import { ExitCode } from './types.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (file: string) =>
  JSON.parse(fs.readFileSync(path.join(packageRoot, file), 'utf8')) as Record<string, unknown>;

describe('AlreadyReportedError interop (parity pin with @rushstack/node-core-library)', () => {
  it('is an instance of the real class via TypeUuid', () => {
    expect(new AlreadyReportedError()).toBeInstanceOf(RushAlreadyReportedError);
  });

  it('pins the exact TypeUuid registered by @rushstack/node-core-library', () => {
    const real = RushAlreadyReportedError.prototype as unknown as Record<symbol, unknown>;
    expect(real[Symbol.for('TypeUuid.classPrototypeUuid')]).toBe(ALREADY_REPORTED_ERROR_UUID);
  });
});

describe('readOptions', () => {
  it('accepts undefined and empty object', () => {
    expect(readOptions(undefined)).toEqual({ ok: true, options: {} });
    expect(readOptions({})).toEqual({ ok: true, options: {} });
  });

  it('accepts valid options', () => {
    expect(
      readOptions({
        $schema: 'https://example.com/schema.json',
        baseRef: 'origin/main',
        defaultClosure: 'both',
        rootTriggers: ['rush.json', 'pnpm-lock.yaml'],
        ignoreGlobs: ['docs/**'],
      }),
    ).toEqual({
      ok: true,
      options: {
        baseRef: 'origin/main',
        defaultClosure: 'both',
        rootTriggers: ['rush.json', 'pnpm-lock.yaml'],
        ignoreGlobs: ['docs/**'],
      },
    });
  });

  it('reports every problem for invalid options', () => {
    const result = readOptions({
      unknownField: true,
      baseRef: '',
      defaultClosure: 'sideways',
      rootTriggers: ['a', 'a'],
      ignoreGlobs: [''],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems).toEqual([
        'unknown option "unknownField"',
        '"baseRef" must be a non-empty string',
        '"defaultClosure" must be one of "direct", "dependents", "dependencies", "both"',
        '"rootTriggers" lists the same glob more than once',
        '"ignoreGlobs" must be an array of non-empty strings',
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

  it('declares rush-impact-plugin with no optionsSchema and zero runtime dependencies', () => {
    expect(manifest.plugins).toHaveLength(1);
    const entry = manifest.plugins[0]!;
    expect(entry['pluginName']).toBe(PLUGIN_NAME);
    expect(entry['entryPoint']).toBe('./dist/plugin.cjs');
    expect(entry['commandLineJsonFilePath']).toBe('./command-line.json');
    expect(entry['associatedCommands']).toEqual([COMMAND_NAME]);
    expect(entry).not.toHaveProperty('optionsSchema');
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.files).toEqual(
      expect.arrayContaining(['dist', 'rush-plugin-manifest.json', 'command-line.json']),
    );
  });

  it('keeps PARAMETERS in exact order with command-line.json', () => {
    expect(commandLine.commands.map((c) => c.name)).toEqual([COMMAND_NAME]);
    expect(commandLine.commands[0]!['commandKind']).toBe('globalPlugin');
    expect(commandLine.parameters.map((p) => p.longName)).toEqual([...PARAMETERS]);
    for (const param of commandLine.parameters) {
      expect(param.associatedCommands).toEqual([COMMAND_NAME]);
    }
  });
});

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

function fakeCommand(scalars: Record<string, unknown>, lists: Record<string, string[]> = {}) {
  const cmd = {
    handled: false,
    setHandled() {
      cmd.handled = true;
    },
    getCustomParametersByLongName(longName: string) {
      if (longName in lists) return { values: lists[longName] };
      return { value: scalars[longName] };
    },
  };
  return cmd;
}

describe('RushImpactPlugin', () => {
  const savedExitCode = process.exitCode;
  const scratch: string[] = [];
  afterEach(() => {
    process.exitCode = savedExitCode;
    for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports invalid options file with exit 2 and throws AlreadyReportedError', async () => {
    const { session, taps, lines } = fakeSession();
    new RushImpactPlugin({ badKey: 1 }).apply(
      session as never,
      { rushJsonFolder: '/nowhere', projects: [] } as never,
    );
    const cmd = fakeCommand({});
    await expect(taps.get('impact')!(cmd)).rejects.toBeInstanceOf(RushAlreadyReportedError);
    expect(cmd.handled).toBe(true);
    expect(process.exitCode).toBe(ExitCode.Usage);
    expect(lines.join('\n')).toContain(`${OPTIONS_FILE} is not valid`);
  });

  it('refuses non-git directories with exit 2 and AlreadyReportedError', async () => {
    const nonGit = realTmpDir('rush-impact-nongit-');
    scratch.push(nonGit);
    const { session, taps, lines } = fakeSession();
    new RushImpactPlugin({}).apply(
      session as never,
      { rushJsonFolder: nonGit, projects: [] } as never,
    );
    const cmd = fakeCommand({ '--staged': true });
    await expect(taps.get('impact')!(cmd)).rejects.toBeInstanceOf(RushAlreadyReportedError);
    expect(process.exitCode).toBe(ExitCode.Usage);
    expect(lines.join('\n')).toContain('not inside a git working tree');
  });
});
