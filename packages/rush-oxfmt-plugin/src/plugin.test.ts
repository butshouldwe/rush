import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlreadyReportedError as RushAlreadyReportedError } from '@rushstack/node-core-library';
import { afterEach, describe, expect, it } from 'vitest';
import { ALREADY_REPORTED_ERROR_UUID, AlreadyReportedError } from './alreadyReportedError.js';
import { ALTERNATE_NAMES, DEFAULT_NAMES, optionsFileFor, type CommandNames } from './names.js';
import { OPTIONS_FILE } from './options.js';
import { COMMANDS, RushOxfmtPlugin, commandsFor, runCommand } from './plugin.js';
import RushOxfmtPluginAlternateNames from './pluginAlternateNames.js';
import { MESSY_TS, TIDY_TS, TestRepo, captureIo } from './testRepo.js';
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

interface CommandLineJson {
  commands: Array<Record<string, unknown> & { name: string; description: string }>;
  parameters: Array<{ longName: string; description: string; associatedCommands: string[] }>;
}

/** One manifest entry per set of names. Rush registers a plugin by `pluginName`. */
const ENTRIES: ReadonlyArray<{ names: CommandNames; entryPoint: string; commandLine: string }> = [
  { names: DEFAULT_NAMES, entryPoint: './dist/plugin.cjs', commandLine: 'command-line.json' },
  {
    names: ALTERNATE_NAMES,
    entryPoint: './dist/plugin-alternate-names.cjs',
    commandLine: 'command-line.alternate-names.json',
  },
];

// Failure class: a command-line file, the manifest and the code disagree about
// which commands exist, so Rush either never loads the plugin for a command or
// fails with "no plugin called setHandled()".
describe('published contract', () => {
  const manifest = readJson('rush-plugin-manifest.json') as {
    plugins: Array<Record<string, unknown>>;
  };
  const pkg = readJson('package.json') as {
    files: string[];
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };

  it('has one manifest entry per set of names, and no other', () => {
    expect(manifest.plugins.map((plugin) => plugin.pluginName)).toEqual(
      ENTRIES.map((entry) => entry.names.pluginName),
    );
  });

  it('gives the two entries no command name in common', () => {
    const [first, second] = ENTRIES.map((entry) => Object.keys(commandsFor(entry.names)));
    expect(first!.filter((name) => second!.includes(name))).toEqual([]);
  });

  describe.each(ENTRIES)('$names.pluginName', ({ names, entryPoint, commandLine: file }) => {
    const plugin = manifest.plugins.find((entry) => entry.pluginName === names.pluginName)!;
    const commandLine = readJson(file) as unknown as CommandLineJson;
    const handled = Object.keys(commandsFor(names)).toSorted();

    it('declares exactly the commands the code handles, all as globalPlugin commands', () => {
      const declared = commandLine.commands.map((command) => command.name);
      expect(declared.toSorted()).toEqual(handled);
      expect((plugin.associatedCommands as string[]).toSorted()).toEqual(handled);
      for (const command of commandLine.commands) {
        expect(command.commandKind).toBe('globalPlugin');
        expect(command).not.toHaveProperty('shellCommand');
      }
    });

    it('offers every parameter to every command', () => {
      for (const parameter of commandLine.parameters) {
        expect(parameter.associatedCommands.toSorted(), parameter.longName).toEqual(handled);
      }
    });

    it('points at files the package publishes', () => {
      expect(plugin.entryPoint).toBe(entryPoint);
      expect(plugin.commandLineJsonFilePath).toBe(`./${file}`);
      expect(pkg.files).toEqual(expect.arrayContaining(['dist', file]));
    });

    it('names its own options file in the --base description', () => {
      const base = commandLine.parameters.find((parameter) => parameter.longName === '--base')!;
      expect(base.description).toContain(optionsFileFor(names.pluginName));
    });

    // Failure class: with an optionsSchema, Rush refuses both commands until the
    // options file exists, and rejects a wrong value itself with exit 1 instead
    // of the family's configuration exit code 2.
    it('declares no optionsSchema, so the plugin checks its own options', () => {
      expect(plugin).not.toHaveProperty('optionsSchema');
    });
  });

  // Failure class: a fix lands in one command-line file and not the other, so
  // the two entries describe or scope the same commands differently.
  it('keeps the alternate command-line file in step with the default one', () => {
    const rename: Record<string, string> = {
      [DEFAULT_NAMES.format]: ALTERNATE_NAMES.format,
      [DEFAULT_NAMES.check]: ALTERNATE_NAMES.check,
    };
    const text = (value: string) =>
      value
        .replaceAll(`\`rush ${DEFAULT_NAMES.format}\``, `\`rush ${ALTERNATE_NAMES.format}\``)
        .replaceAll(
          optionsFileFor(DEFAULT_NAMES.pluginName),
          optionsFileFor(ALTERNATE_NAMES.pluginName),
        );
    const fromDefault = readJson('command-line.json') as unknown as CommandLineJson;
    const expected = {
      ...fromDefault,
      commands: fromDefault.commands.map((command) => ({
        ...command,
        name: rename[command.name] ?? command.name,
        description: text(command.description),
      })),
      parameters: fromDefault.parameters.map((parameter) => ({
        ...parameter,
        description: text(parameter.description),
        associatedCommands: parameter.associatedCommands.map((name) => rename[name] ?? name),
      })),
    };
    expect(readJson('command-line.alternate-names.json')).toEqual(expected);
  });

  it('keeps oxfmt a peer, never a pinned dependency', () => {
    expect(pkg.dependencies?.oxfmt).toBeUndefined();
    expect(pkg.peerDependencies?.oxfmt).toMatch(/^>=0\.67\.0/);
  });
});

/** A stand-in for the slice of RushSession and IGlobalCommand the plugin touches. */
function fakeSession() {
  const taps = new Map<string, (command: unknown) => Promise<void>>();
  const tappedAs = new Set<string>();
  const loggers = new Set<string>();
  const lines: string[] = [];
  const session = {
    hooks: {
      runGlobalCustomCommand: {
        for: (name: string) => ({
          tapPromise: (plugin: string, fn: (command: unknown) => Promise<void>) => {
            tappedAs.add(plugin);
            taps.set(name, fn);
          },
        }),
      },
    },
    getLogger: (name: string) => (
      loggers.add(name),
      {
        terminal: {
          writeLine: (line: string) => lines.push(line),
          writeErrorLine: (line: string) => lines.push(line),
        },
      }
    ),
  };
  return { session, taps, tappedAs, loggers, lines };
}

/** The parameters command-line.json declares, as Rush's cached copy of it would. */
const DECLARED = ['--all', '--staged', '--changed', '--base', '--fetch'];

function fakeCommand(values: Record<string, unknown>, declared: readonly string[] = DECLARED) {
  const command = {
    handled: false,
    setHandled() {
      command.handled = true;
    },
    getCustomParametersByLongName(longName: string) {
      // Rush 5.182.1 throws for a parameter the command does not declare (commons.js 15920).
      if (!declared.includes(longName)) {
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

  it('reads --fetch as a flag and implies --changed', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.commitAll();
    const { taps, lines } = apply(repo.root);
    const failure = taps.get('oxfmt-check')!(
      fakeCommand({ '--staged': false, '--changed': false, '--fetch': true }),
    );
    await expect(failure).rejects.toBeInstanceOf(AlreadyReportedError);
    expect(process.exitCode).toBe(ExitCode.Usage);
    // No base and no origin/HEAD: --fetch put the run in --changed scope, which needs one.
    expect(lines.join('\n')).toContain('No base ref for --changed');
  });

  it('runs with --fetch off when Rush’s cached command-line file predates it', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.commitAll();
    const { taps, lines } = apply(repo.root);
    const command = fakeCommand({ '--staged': false, '--changed': false, '--base': 'HEAD' }, [
      '--staged',
      '--changed',
      '--base',
    ]);
    await taps.get('oxfmt')!(command);
    expect(command.handled).toBe(true);
    expect(lines.join('\n')).toContain('since HEAD');
    expect(lines.join('\n')).not.toContain('fetch');
  });

  // Failure class: a caller left on the bare command after the repo moved from a bare
  // staged-only command (for example a git hook installed from an older commit, which every
  // worktree of a clone shares) rewrites every file in the repo.
  it('formats only the staged files on a bare run when defaultScope is "staged"', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.write('staged.ts', MESSY_TS);
    repo.write('untracked.ts', MESSY_TS);
    repo.git('add', 'staged.ts');
    const { taps } = apply(repo.root, { defaultScope: 'staged' });
    await taps.get('oxfmt')!(fakeCommand({ '--staged': false, '--changed': false }));
    expect(repo.staged('staged.ts')).toBe(TIDY_TS);
    expect(repo.read('untracked.ts')).toBe(MESSY_TS);
  });

  it('checks the changed files on a bare run when defaultScope is "changed"', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.commitAll();
    const { taps, lines } = apply(repo.root, { defaultScope: 'changed', baseRef: 'HEAD' });
    await taps.get('oxfmt-check')!(fakeCommand({ '--staged': false, '--changed': false }));
    expect(lines.join('\n')).toContain('since HEAD');
  });

  it('refuses a bare run when defaultScope is "none", and touches no file', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.write('a.ts', MESSY_TS);
    const { taps, lines } = apply(repo.root, { defaultScope: 'none' });
    const failure = taps.get('oxfmt')!(fakeCommand({ '--staged': false, '--changed': false }));
    await expect(failure).rejects.toBeInstanceOf(RushAlreadyReportedError);
    expect(process.exitCode).toBe(ExitCode.Usage);
    expect(lines.join('\n')).toContain(
      `\`rush oxfmt\` was given no scope, and defaultScope is "none" in ${OPTIONS_FILE}. ` +
        'Pass --staged, --changed or --all.',
    );
    expect(repo.read('a.ts')).toBe(MESSY_TS);
  });

  it('formats the whole repo with --all, whatever defaultScope says', async () => {
    for (const defaultScope of ['staged', 'changed', 'none'] as const) {
      const repo = TestRepo.init();
      repos.push(repo);
      repo.write('a.ts', MESSY_TS);
      const { taps } = apply(repo.root, { defaultScope });
      const command = fakeCommand({ '--all': true, '--staged': false, '--changed': false });
      await taps.get('oxfmt')!(command);
      expect(command.handled).toBe(true);
      expect(repo.read('a.ts')).toBe(TIDY_TS);
    }
  });

  it('lets a scope flag override defaultScope', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.commitAll();
    const { taps, lines } = apply(repo.root, { defaultScope: 'none' });
    await taps.get('oxfmt-check')!(
      fakeCommand({ '--staged': false, '--changed': false, '--base': 'HEAD' }),
    );
    expect(lines.join('\n')).toContain('since HEAD');
  });

  it('applies defaultScope when Rush’s cached command-line file predates --all', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.write('staged.ts', MESSY_TS);
    repo.write('untracked.ts', MESSY_TS);
    repo.git('add', 'staged.ts');
    const stale = ['--staged', '--changed', '--base', '--fetch'];
    const { taps } = apply(repo.root, { defaultScope: 'staged' });
    const command = fakeCommand({ '--staged': false, '--changed': false }, stale);
    await taps.get('oxfmt')!(command);
    expect(command.handled).toBe(true);
    expect(repo.staged('staged.ts')).toBe(TIDY_TS);
    expect(repo.read('untracked.ts')).toBe(MESSY_TS);
  });

  it('covers the whole repo on a bare run when defaultScope is not set', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.write('a.ts', MESSY_TS);
    const { taps } = apply(repo.root, {});
    await taps.get('oxfmt')!(fakeCommand({ '--staged': false, '--changed': false }));
    expect(repo.read('a.ts')).toBe(TIDY_TS);
  });
});

describe('RushOxfmtPluginAlternateNames', () => {
  const repos: TestRepo[] = [];
  const savedExitCode = process.exitCode;
  afterEach(() => {
    for (const repo of repos.splice(0)) repo.dispose();
    process.exitCode = savedExitCode;
  });

  function apply(repoRoot: string, options: unknown = {}) {
    const fake = fakeSession();
    const rushConfiguration = { rushJsonFolder: repoRoot } as never;
    new RushOxfmtPluginAlternateNames(options).apply(fake.session as never, rushConfiguration);
    return fake;
  }

  it('is the manifest entry Rush registers by its own pluginName', () => {
    expect(new RushOxfmtPluginAlternateNames().pluginName).toBe(ALTERNATE_NAMES.pluginName);
    expect(new RushOxfmtPlugin().pluginName).toBe(DEFAULT_NAMES.pluginName);
  });

  it('taps only its own command names, so it can sit beside a repo-defined oxfmt', () => {
    const { taps, tappedAs } = apply('/nowhere');
    expect([...taps.keys()].toSorted()).toEqual(['oxfmt-plugin', 'oxfmt-plugin-check']);
    expect(tappedAs).toEqual(new Set([ALTERNATE_NAMES.pluginName]));
  });

  it('points an unformatted check at its own format command', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.write('a.ts', MESSY_TS);
    for (const [Plugin, check, hint] of [
      [
        RushOxfmtPluginAlternateNames,
        'oxfmt-plugin-check',
        'Run `rush oxfmt-plugin` to format them.',
      ],
      [RushOxfmtPlugin, 'oxfmt-check', 'Run `rush oxfmt` to format them.'],
    ] as const) {
      const fake = fakeSession();
      new Plugin({}).apply(fake.session as never, { rushJsonFolder: repo.root } as never);
      const failure = fake.taps.get(check)!(fakeCommand({ '--staged': false, '--changed': false }));
      await expect(failure).rejects.toBeInstanceOf(RushAlreadyReportedError);
      expect(process.exitCode).toBe(ExitCode.Unformatted);
      expect(fake.lines).toContain(hint);
      expect(fake.loggers).toEqual(new Set([new Plugin().pluginName]));
    }
  });

  it('names its own options file when the options are not valid', async () => {
    const { taps, lines } = apply('/nowhere', { excludes: ['dist/**'] });
    const failure = taps.get('oxfmt-plugin-check')!(
      fakeCommand({ '--staged': false, '--changed': false }),
    );
    await expect(failure).rejects.toBeInstanceOf(RushAlreadyReportedError);
    expect(process.exitCode).toBe(ExitCode.Usage);
    const output = lines.join('\n');
    expect(output).toContain(
      'rush-oxfmt-plugin: common/config/rush-plugins/rush-oxfmt-plugin-alternate-names.json is not valid',
    );
    expect(output).not.toContain(`${OPTIONS_FILE} `);
  });

  it('names its own options file when --changed has no base ref', async () => {
    const repo = TestRepo.init();
    repos.push(repo);
    repo.commitAll();
    const { taps, lines } = apply(repo.root);
    const failure = taps.get('oxfmt-plugin')!(
      fakeCommand({ '--staged': false, '--changed': true }),
    );
    await expect(failure).rejects.toBeInstanceOf(RushAlreadyReportedError);
    expect(process.exitCode).toBe(ExitCode.Usage);
    expect(lines.join('\n')).toContain(
      'set "baseRef" in common/config/rush-plugins/rush-oxfmt-plugin-alternate-names.json',
    );
  });
});

describe('runCommand', () => {
  it('refuses --staged combined with --changed, --base or --fetch (exit 2)', () => {
    for (const flags of [
      { changed: true, base: undefined },
      { changed: false, base: 'main' },
      { changed: false, base: undefined, fetch: true },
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

  it('refuses --all combined with --staged, --changed, --base or --fetch (exit 2)', () => {
    for (const flags of [
      { staged: true, changed: false, base: undefined },
      { staged: false, changed: true, base: undefined },
      { staged: false, changed: false, base: 'main' },
      { staged: false, changed: false, base: undefined, fetch: true },
    ]) {
      const io = captureIo();
      const code = runCommand({
        mode: 'write',
        all: true,
        ...flags,
        repoRoot: '/nowhere',
        options: {},
        io,
      });
      expect(code).toBe(ExitCode.Usage);
      expect(io.errLines.join('\n')).toContain('--all cannot be combined');
    }
  });

  it('names the entry’s own command and options file when it refuses a bare run', () => {
    for (const [names, mode, command] of [
      [DEFAULT_NAMES, 'check', 'oxfmt-check'],
      [ALTERNATE_NAMES, 'write', 'oxfmt-plugin'],
      [ALTERNATE_NAMES, 'check', 'oxfmt-plugin-check'],
    ] as const) {
      const io = captureIo();
      const code = runCommand({
        mode,
        staged: false,
        changed: false,
        base: undefined,
        repoRoot: '/nowhere',
        options: { defaultScope: 'none' },
        io,
        names,
      });
      expect(code).toBe(ExitCode.Usage);
      expect(io.errLines.join('\n')).toContain(
        `\`rush ${command}\` was given no scope, and defaultScope is "none" in ` +
          `${optionsFileFor(names.pluginName)}.`,
      );
    }
  });
});
