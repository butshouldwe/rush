import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlreadyReportedError as RushAlreadyReportedError } from '@rushstack/node-core-library';
import { afterEach, describe, expect, it } from 'vitest';
import { ALREADY_REPORTED_ERROR_UUID, AlreadyReportedError } from './alreadyReportedError.js';
import { OPTIONS_FILE } from './options.js';
import { COMMANDS, RushOxfmtPlugin, runCommand } from './plugin.js';
import { MESSY_TS, TestRepo, captureIo } from './testRepo.js';
import { ExitCode } from './types.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (file: string) =>
  JSON.parse(fs.readFileSync(path.join(packageRoot, file), 'utf8')) as Record<string, unknown>;

// Failure class: Rush stops recognising the plugin's "already reported" error,
// so it prints a second, generic error and every typed exit code becomes 1.
describe('AlreadyReportedError interop (parity pin with @rushstack/node-core-library)', () => {
  it('is an instance of the real class, through its version-independent TypeUuid check', () => {
    expect(new AlreadyReportedError()).toBeInstanceOf(RushAlreadyReportedError);
  });

  it('pins the same type UUID the real class registers', () => {
    const real = RushAlreadyReportedError.prototype as unknown as Record<symbol, unknown>;
    expect(real[Symbol.for('TypeUuid.classPrototypeUuid')]).toBe(ALREADY_REPORTED_ERROR_UUID);
  });
});

// Failure class: command-line.json, the manifest and the code disagree about
// which commands exist, so Rush either never loads the plugin for a command or
// fails with "no plugin called setHandled()".
describe('published contract', () => {
  const manifest = readJson('rush-plugin-manifest.json') as {
    plugins: Array<Record<string, unknown>>;
  };
  const commandLine = readJson('command-line.json') as {
    commands: Array<Record<string, unknown>>;
    parameters: Array<{ longName: string; associatedCommands: string[] }>;
  };
  const plugin = manifest.plugins[0]!;

  it('declares exactly the commands the code handles, all as globalPlugin commands', () => {
    const names = commandLine.commands.map((command) => command.name);
    expect(names.toSorted()).toEqual(Object.keys(COMMANDS).toSorted());
    expect((plugin.associatedCommands as string[]).toSorted()).toEqual(names.toSorted());
    for (const command of commandLine.commands) {
      expect(command.commandKind).toBe('globalPlugin');
      expect(command).not.toHaveProperty('shellCommand');
    }
  });

  it('offers every parameter to every command', () => {
    for (const parameter of commandLine.parameters) {
      expect(parameter.associatedCommands.toSorted(), parameter.longName).toEqual(
        Object.keys(COMMANDS).toSorted(),
      );
    }
  });

  it('points at files the package publishes', () => {
    const pkg = readJson('package.json') as { files: string[] };
    expect(plugin.pluginName).toBe('rush-oxfmt-plugin');
    expect(plugin.entryPoint).toBe('./dist/plugin.cjs');
    expect(pkg.files).toEqual(expect.arrayContaining(['dist', 'command-line.json']));
  });

  // Failure class: with an optionsSchema, Rush refuses both commands until the
  // options file exists, and rejects a wrong value itself with exit 1 instead
  // of the family's configuration exit code 2.
  it('declares no optionsSchema, so the plugin checks its own options', () => {
    expect(plugin).not.toHaveProperty('optionsSchema');
  });

  it('keeps oxfmt a peer, never a pinned dependency', () => {
    const pkg = readJson('package.json') as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.oxfmt).toBeUndefined();
    expect(pkg.peerDependencies?.oxfmt).toMatch(/^>=0\.67\.0/);
  });
});

/** A stand-in for the slice of RushSession and IGlobalCommand the plugin touches. */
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

function fakeCommand(values: Record<string, unknown>) {
  const command = {
    handled: false,
    setHandled() {
      command.handled = true;
    },
    getCustomParametersByLongName(longName: string) {
      if (!['--staged', '--changed', '--base'].includes(longName)) {
        throw new Error(`unknown parameter ${longName}`);
      }
      return { value: values[longName] };
    },
  };
  return command;
}

describe('RushOxfmtPlugin', () => {
  const repos: TestRepo[] = [];
  const savedExitCode = process.exitCode;
  afterEach(() => {
    for (const repo of repos.splice(0)) repo.dispose();
    process.exitCode = savedExitCode;
  });

  function apply(repoRoot: string, options: unknown = {}) {
    const fake = fakeSession();
    const rushConfiguration = { rushJsonFolder: repoRoot } as never;
    new RushOxfmtPlugin(options).apply(fake.session as never, rushConfiguration);
    return fake;
  }

  it('taps every command it declares', () => {
    expect([...apply('/nowhere').taps.keys()].toSorted()).toEqual(Object.keys(COMMANDS).toSorted());
  });

  it('marks the command handled and returns normally on success', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    const { taps, lines } = apply(repo.root);
    const command = fakeCommand({ '--staged': false, '--changed': false });
    await expect(taps.get('oxfmt-check')!(command)).resolves.toBeUndefined();
    expect(command.handled).toBe(true);
    expect(lines.join('\n')).toContain('no files in scope');
  });

  it('sets the typed exit code and throws an already-reported error on failure', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.write('a.ts', MESSY_TS);
    const { taps } = apply(repo.root);
    const failure = taps.get('oxfmt-check')!(
      fakeCommand({ '--staged': false, '--changed': false }),
    );
    await expect(failure).rejects.toBeInstanceOf(RushAlreadyReportedError);
    expect(process.exitCode).toBe(ExitCode.Unformatted);
  });

  it('runs on every default with no options file (Rush then passes {})', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    const { taps, lines } = apply(repo.root, {});
    await taps.get('oxfmt-check')!(fakeCommand({ '--staged': false, '--changed': false }));
    expect(lines.join('\n')).toContain('no files in scope');
  });

  it('exits 2 and lists every problem when the options are not valid', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.write('a.ts', MESSY_TS);
    const { taps, lines } = apply(repo.root, { baseRef: '', excludes: ['dist/**'] });
    const failure = taps.get('oxfmt-check')!(
      fakeCommand({ '--staged': false, '--changed': false }),
    );
    await expect(failure).rejects.toBeInstanceOf(RushAlreadyReportedError);
    expect(process.exitCode).toBe(ExitCode.Usage);
    const output = lines.join('\n');
    expect(output).toContain(`${OPTIONS_FILE} is not valid`);
    expect(output).toContain('unknown option "excludes"');
    expect(output).toContain('"baseRef" must be a non-empty string');
    expect(output).not.toContain('a.ts');
  });

  it('reads --base as a string and implies --changed', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.commitAll();
    const { taps, lines } = apply(repo.root);
    await taps.get('oxfmt')!(
      fakeCommand({ '--staged': false, '--changed': false, '--base': 'HEAD' }),
    );
    expect(lines.join('\n')).toContain('since HEAD');
  });
});

describe('runCommand', () => {
  it('refuses --staged combined with --changed or --base (exit 2)', () => {
    for (const flags of [
      { changed: true, base: undefined },
      { changed: false, base: 'main' },
    ]) {
      const io = captureIo();
      const code = runCommand({
        mode: 'check',
        staged: true,
        ...flags,
        repoRoot: '/nowhere',
        options: {},
        io,
      });
      expect(code).toBe(ExitCode.Usage);
      expect(io.errLines.join('\n')).toContain('--staged cannot be combined');
    }
  });
});
