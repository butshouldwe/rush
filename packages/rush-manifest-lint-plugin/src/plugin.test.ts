import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlreadyReportedError as RushAlreadyReportedError } from '@rushstack/node-core-library';
import { afterEach, describe, expect, it } from 'vitest';
import { ALREADY_REPORTED_ERROR_UUID, AlreadyReportedError } from './alreadyReportedError.js';
import { OPTIONS_FILE } from './options.js';
import { COMMANDS, PARAMETERS, RushManifestLintPlugin, runCommand } from './plugin.js';
import { realTmpDir } from './testing/realTmpDir.js';
import { ExitCode, type RushConfigurationLike } from './types.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (file: string) =>
  JSON.parse(fs.readFileSync(path.join(packageRoot, file), 'utf8')) as Record<string, unknown>;

// Failure class: Rush stops recognising the plugin's "already reported" error,
// so it prints a second generic error and every typed exit code becomes 1.
describe('AlreadyReportedError interop (parity pin with @rushstack/node-core-library)', () => {
  it('is an instance of the real class, through its version-independent TypeUuid check', () => {
    expect(new AlreadyReportedError()).toBeInstanceOf(RushAlreadyReportedError);
  });

  it('pins the same type UUID the real class registers', () => {
    const real = RushAlreadyReportedError.prototype as unknown as Record<symbol, unknown>;
    expect(real[Symbol.for('TypeUuid.classPrototypeUuid')]).toBe(ALREADY_REPORTED_ERROR_UUID);
  });
});

interface CommandLineJson {
  commands: Array<Record<string, unknown> & { name: string; description: string }>;
  parameters: Array<{
    parameterKind: string;
    longName: string;
    description: string;
    associatedCommands: string[];
  }>;
}

// Failure class: command-line.json, rush-plugin-manifest.json, and plugin.ts drift out of sync.
describe('published contract', () => {
  const manifest = readJson('rush-plugin-manifest.json') as {
    plugins: Array<Record<string, unknown>>;
  };
  const commandLine = readJson('command-line.json') as unknown as CommandLineJson;
  const pkg = readJson('package.json') as {
    files: string[];
    dependencies?: Record<string, string>;
  };

  it('declares zero runtime dependencies so the plugin tarball stays self-contained', () => {
    expect(pkg.dependencies).toBeUndefined();
  });

  it('declares exactly the commands handled by RushManifestLintPlugin, all as globalPlugin', () => {
    const plugin = manifest.plugins[0]!;
    const handled = Object.keys(COMMANDS).toSorted();
    expect(commandLine.commands.map((c) => c.name).toSorted()).toEqual(handled);
    expect((plugin['associatedCommands'] as string[]).toSorted()).toEqual(handled);
    for (const cmd of commandLine.commands) {
      expect(cmd['commandKind']).toBe('globalPlugin');
      expect(cmd).not.toHaveProperty('shellCommand');
    }
  });

  it('keeps PARAMETERS in plugin.ts pinned to command-line.json per command', () => {
    for (const cmdName of Object.keys(COMMANDS)) {
      const fromJson = commandLine.parameters
        .filter((p) => p.associatedCommands.includes(cmdName))
        .map((p) => p.longName);
      expect(PARAMETERS[cmdName]).toEqual(fromJson);
    }
  });

  it('publishes dist, schemas, rush-plugin-manifest.json, and command-line.json, with no optionsSchema', () => {
    const plugin = manifest.plugins[0]!;
    expect(plugin['entryPoint']).toBe('./dist/plugin.cjs');
    expect(plugin['commandLineJsonFilePath']).toBe('./command-line.json');
    expect(plugin).not.toHaveProperty('optionsSchema');
    expect(pkg.files).toEqual(
      expect.arrayContaining(['dist', 'schemas', 'rush-plugin-manifest.json', 'command-line.json']),
    );
  });
});

function fakeSession() {
  const taps = new Map<string, (command: unknown) => Promise<void>>();
  const lines: string[] = [];
  const errLines: string[] = [];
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
        writeErrorLine: (line: string) => errLines.push(line),
      },
    }),
  };
  return { session, taps, lines, errLines };
}

function fakeCommand(
  commandName: 'manifest-lint' | 'manifest-format',
  values: Record<string, unknown>,
  declared: readonly string[] = PARAMETERS[commandName]!,
) {
  const command = {
    handled: false,
    setHandled() {
      command.handled = true;
    },
    getCustomParametersByLongName(longName: string) {
      if (!declared.includes(longName)) {
        throw new Error(`unknown parameter ${longName}`);
      }
      const val = values[longName];
      if (longName === '--project') {
        return { values: Array.isArray(val) ? val : [] };
      }
      return { value: val };
    },
  };
  return command;
}

describe('RushManifestLintPlugin', () => {
  const scratchDirs: string[] = [];
  const savedExitCode = process.exitCode;
  const savedCwd = process.cwd();

  afterEach(() => {
    process.chdir(savedCwd);
    process.exitCode = savedExitCode;
    for (const d of scratchDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function makeMiniRepo(): { root: string; rushConfig: RushConfigurationLike } {
    const root = realTmpDir('rush-manifest-plugin-test-');
    scratchDirs.push(root);
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    fs.mkdirSync(path.join(root, 'packages', 'pkg-a'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'packages', 'pkg-a', 'package.json'),
      '{\n  "name": "@scope/pkg-a",\n  "version": "1.0.0"\n}\n',
    );
    const projects = [{ packageName: '@scope/pkg-a', projectFolder: 'packages/pkg-a' }];
    fs.writeFileSync(path.join(root, 'rush.json'), JSON.stringify({ projects }, null, 2) + '\n');
    spawnSync('git', ['add', '-A'], { cwd: root });
    spawnSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '-m',
        'init',
      ],
      { cwd: root },
    );
    return {
      root,
      rushConfig: {
        rushJsonFolder: root,
        rushConfigurationJson: { projects },
      },
    };
  }

  it('marks commands handled and returns normally when clean', async () => {
    const { rushConfig } = makeMiniRepo();
    const fake = fakeSession();
    new RushManifestLintPlugin({}).apply(fake.session as never, rushConfig as never);

    const cmd = fakeCommand('manifest-lint', { '--all': true });
    await expect(fake.taps.get('manifest-lint')!(cmd)).resolves.toBeUndefined();
    expect(cmd.handled).toBe(true);
    expect(fake.lines.join('\n')).toContain('1 workspace manifest(s) checked, 0 violations');
  });

  it('sets typed exitCode and throws AlreadyReportedError on lint violations and invalid options', async () => {
    const { root, rushConfig } = makeMiniRepo();
    fs.writeFileSync(
      path.join(root, 'packages', 'pkg-a', 'package.json'),
      '{\n  "name": "@scope/wrong",\n  "version": "1.0.0"\n}\n',
    );

    const fake = fakeSession();
    new RushManifestLintPlugin({}).apply(fake.session as never, rushConfig as never);
    await expect(
      fake.taps.get('manifest-lint')!(fakeCommand('manifest-lint', { '--all': true })),
    ).rejects.toBeInstanceOf(RushAlreadyReportedError);
    expect(process.exitCode).toBe(ExitCode.Violation);

    // Invalid options file -> exit 2
    const badFake = fakeSession();
    new RushManifestLintPlugin({ badKey: 123 }).apply(
      badFake.session as never,
      rushConfig as never,
    );
    await expect(
      badFake.taps.get('manifest-lint')!(fakeCommand('manifest-lint', { '--all': true })),
    ).rejects.toBeInstanceOf(RushAlreadyReportedError);
    expect(process.exitCode).toBe(ExitCode.Usage);
    expect(badFake.errLines.join('\n')).toContain(`${OPTIONS_FILE} is not valid`);
  });

  it('resolves relative --json-file paths against process.cwd() and tolerates stale cached command-line.json', async () => {
    const { root, rushConfig } = makeMiniRepo();
    const subDir = path.join(root, 'packages', 'pkg-a');
    process.chdir(subDir);

    const fake = fakeSession();
    new RushManifestLintPlugin({}).apply(fake.session as never, rushConfig as never);

    // Simulate a cached command-line.json missing --fetch:
    const cmd = fakeCommand(
      'manifest-format',
      { '--all': true, '--check': true, '--json-file': 'local-report.json' },
      ['--all', '--staged', '--changed', '--base', '--check', '--json', '--json-file'],
    );
    await expect(fake.taps.get('manifest-format')!(cmd)).resolves.toBeUndefined();
    const writtenPath = path.join(subDir, 'local-report.json');
    expect(fs.existsSync(writtenPath)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(writtenPath, 'utf8')) as {
      status: string;
      exitCode: number;
    };
    expect(parsed).toMatchObject({ status: 'success', exitCode: 0 });
  });

  it('rejects conflicting CLI scope combinations with exit 2', () => {
    const io = { out: () => {}, err: () => {} };
    const cfg: RushConfigurationLike = { rushJsonFolder: '/nowhere' };
    expect(
      runCommand({
        mode: 'lint',
        staged: true,
        changed: true,
        rushConfiguration: cfg,
        options: {},
        io,
      }),
    ).toBe(ExitCode.Usage);
    expect(
      runCommand({
        mode: 'lint',
        all: true,
        projects: ['@a/b'],
        rushConfiguration: cfg,
        options: {},
        io,
      }),
    ).toBe(ExitCode.Usage);
    expect(
      runCommand({
        mode: 'format',
        changed: true,
        projects: ['@a/b'],
        rushConfiguration: cfg,
        options: {},
        io,
      }),
    ).toBe(ExitCode.Usage);
    expect(
      runCommand({
        mode: 'lint',
        rushConfiguration: cfg,
        options: { defaultScope: 'none' },
        io,
      }),
    ).toBe(ExitCode.Usage);
  });
});
