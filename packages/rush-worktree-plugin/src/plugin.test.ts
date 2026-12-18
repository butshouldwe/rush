import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlreadyReportedError } from '@rushstack/node-core-library';
import type { IGlobalCommand, RushConfiguration, RushSession } from '@rushstack/rush-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run, type RunContext } from './cliMain.js';
import { PARAMETERS, RushWorktreePlugin, VERB_ARGS, type RunFunction } from './plugin.js';
import { realTmpDir } from './testing/realTmpDir.js';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const builtPlugin = path.join(pkgDir, 'dist', 'plugin.cjs');

interface CommandLineJson {
  commands: Array<Record<string, unknown> & { name: string; commandKind: string }>;
  parameters: Array<{ longName: string; parameterKind: string; associatedCommands: string[] }>;
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(pkgDir, file), 'utf8')) as T;
}

const commandLine = readJson<CommandLineJson>('command-line.json');

/** A parameter value as Rush parsed it. */
type Value = string | boolean | readonly string[] | undefined;

/** The tokens ts-command-line's appendToArgList writes for one parameter of
 * each kind this plugin defines. */
function tokensFor(longName: string, kind: string, value: Value): string[] {
  if (value === undefined || value === false) return [];
  if (kind === 'flag') return value === true ? [longName] : [];
  if (kind === 'stringList') return (value as readonly string[]).flatMap((v) => [longName, v]);
  return [longName, String(value)];
}

interface FakeCommand {
  command: IGlobalCommand;
  calls: string[];
}

/** A Rush global command whose parameters hold `values`, recording the order
 * of the plugin's calls into it. `undefinedInRush` names parameters Rush does
 * not define, as when its cached command-line.json is from an older release. */
function fakeCommand(
  commandName: string,
  values: Record<string, Value>,
  undefinedInRush: readonly string[] = [],
): FakeCommand {
  const calls: string[] = [];
  const kinds = new Map(
    commandLine.parameters
      .filter(
        (p) => p.associatedCommands.includes(commandName) && !undefinedInRush.includes(p.longName),
      )
      .map((p) => [p.longName, p.parameterKind]),
  );
  const command = {
    actionName: commandName,
    setHandled: () => calls.push('setHandled'),
    getCustomParametersByLongName: (longName: string) => {
      const kind = kinds.get(longName);
      if (kind === undefined) {
        throw new Error(
          `The command "${commandName}" does not have a custom parameter "${longName}".`,
        );
      }
      calls.push(longName);
      return {
        appendToArgList: (argv: string[]) =>
          argv.push(...tokensFor(longName, kind, values[longName])),
      };
    },
  };
  return { command: command as unknown as IGlobalCommand, calls };
}

type Hook = (command: IGlobalCommand) => Promise<void>;

/** Applies the plugin to a session that records each tapped hook. */
function applyPlugin(load: () => Promise<RunFunction>): Map<string, Hook> {
  const hooks = new Map<string, Hook>();
  const session = {
    hooks: {
      runGlobalCustomCommand: {
        for: (name: string) => ({
          tapPromise: (_pluginName: string, hook: Hook) => hooks.set(name, hook),
        }),
      },
    },
  };
  const rushConfiguration = { rushJsonFolder: '/repo/root' };
  new RushWorktreePlugin({}, load).apply(
    session as unknown as RushSession,
    rushConfiguration as unknown as RushConfiguration,
  );
  return hooks;
}

interface Recorded {
  argv: string[];
  context: RunContext;
}

/** A `run` that records its arguments and resolves to `exitCode`. */
function recordingRun(exitCode: number, calls: string[] = []) {
  const recorded: Recorded[] = [];
  const load = async (): Promise<RunFunction> => async (argv, context) => {
    calls.push('run');
    recorded.push({ argv, context });
    return exitCode;
  };
  return { load, recorded };
}

/** One value with a space, both quotes, `$`, `;`, a backtick and a trailing
 * backslash. */
const AWKWARD = `a b 'c' "d" $e ;f \`g\` h\\`;

let previousExitCode: typeof process.exitCode;
beforeEach(() => {
  previousExitCode = process.exitCode;
  process.exitCode = undefined;
});
afterEach(() => {
  process.exitCode = previousExitCode;
});

describe('RushWorktreePlugin', () => {
  it('taps one hook per command', () => {
    const hooks = applyPlugin(recordingRun(0).load);
    expect([...hooks.keys()]).toEqual([
      'worktree-create',
      'worktree-remove',
      'worktree-template',
      'worktree-list',
    ]);
  });

  it('marks the command handled before reading parameters or running', async () => {
    const calls: string[] = [];
    const hook = applyPlugin(recordingRun(0, calls).load).get('worktree-create')!;
    const fake = fakeCommand('worktree-create', { '--branch': 'feat/x' });
    await hook(fake.command);
    const order = [...fake.calls, ...calls];
    expect(order[0]).toBe('setHandled');
    expect(order.at(-1)).toBe('run');
  });

  it('passes every create parameter to run as exact argv tokens', async () => {
    const { load, recorded } = recordingRun(0);
    const fake = fakeCommand('worktree-create', {
      '--branch': 'feat/x',
      '--from': AWKWARD,
      '--to': ['@scope/one', AWKWARD],
      '--start-point': AWKWARD,
      '--base': 'origin/main',
      '--offline': true,
      '--no-install': true,
      '--no-warm-claude': false,
      '--no-share-store': true,
      '--no-pre-create': true,
      '--layout': 'in-repo',
      '--json': true,
      '--json-file': AWKWARD,
    });
    await applyPlugin(load).get('worktree-create')!(fake.command);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.argv).toEqual([
      'create',
      '--branch',
      'feat/x',
      '--from',
      AWKWARD,
      '--to',
      '@scope/one',
      '--to',
      AWKWARD,
      '--start-point',
      AWKWARD,
      '--base',
      'origin/main',
      '--offline',
      '--no-install',
      '--no-share-store',
      '--no-pre-create',
      '--layout',
      'in-repo',
      '--json',
      '--json-file',
      AWKWARD,
    ]);
    expect(fake.calls.slice(1)).toEqual(PARAMETERS['worktree-create']);
  });

  it('passes every remove parameter to run as exact argv tokens', async () => {
    const { load, recorded } = recordingRun(0);
    const fake = fakeCommand('worktree-remove', {
      '--branch': 'feat/x',
      '--from': AWKWARD,
      '--merged-into': AWKWARD,
      '--force': true,
      '--json': true,
    });
    await applyPlugin(load).get('worktree-remove')!(fake.command);
    expect(recorded[0]!.argv).toEqual([
      'remove',
      '--branch',
      'feat/x',
      '--from',
      AWKWARD,
      '--force',
      '--merged-into',
      AWKWARD,
      '--json',
    ]);
    expect(fake.calls.slice(1)).toEqual(PARAMETERS['worktree-remove']);
  });

  it('passes --detach and --name for create, and --name for remove, as exact argv tokens', async () => {
    const { load, recorded } = recordingRun(0);
    const hooks = applyPlugin(load);
    const create = fakeCommand('worktree-create', { '--detach': AWKWARD, '--name': 'review/x' });
    const remove = fakeCommand('worktree-remove', { '--name': 'review/x', '--force': true });
    await hooks.get('worktree-create')!(create.command);
    await hooks.get('worktree-remove')!(remove.command);
    expect(recorded.map((r) => r.argv)).toEqual([
      ['create', '--detach', AWKWARD, '--name', 'review/x'],
      ['remove', '--name', 'review/x', '--force'],
    ]);
  });

  it('passes every list parameter to run as exact argv tokens', async () => {
    const { load, recorded } = recordingRun(0);
    const fake = fakeCommand('worktree-list', {
      '--from': AWKWARD,
      '--offline': true,
      '--layout': 'in-repo',
      '--json': true,
    });
    await applyPlugin(load).get('worktree-list')!(fake.command);
    expect(recorded[0]!.argv).toEqual([
      'list',
      '--from',
      AWKWARD,
      '--offline',
      '--layout',
      'in-repo',
      '--json',
    ]);
    expect(fake.calls.slice(1)).toEqual(PARAMETERS['worktree-list']);
  });

  it('hands run the Rush repo root and the invoked folder', async () => {
    const { load, recorded } = recordingRun(0);
    await applyPlugin(load).get('worktree-remove')!(
      fakeCommand('worktree-remove', { '--branch': 'b' }).command,
    );
    expect(recorded[0]!.context).toEqual({
      repoRoot: '/repo/root',
      invokedFolder: process.cwd(),
      cwd: process.cwd(),
      // the launcher Node started, so a create can reuse that Rush engine
      invokingRush: { entry: process.argv[1], repoRoot: '/repo/root' },
    });
  });

  it('exit code 0 resolves and leaves process.exitCode alone', async () => {
    const hook = applyPlugin(recordingRun(0).load).get('worktree-create')!;
    await expect(
      hook(fakeCommand('worktree-create', { '--branch': 'b' }).command),
    ).resolves.toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });

  it.each([1, 2])(
    'exit code %i sets process.exitCode and throws AlreadyReportedError',
    async (code) => {
      const hook = applyPlugin(recordingRun(code).load).get('worktree-remove')!;
      let thrown: unknown;
      try {
        await hook(fakeCommand('worktree-remove', { '--branch': 'b' }).command);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AlreadyReportedError);
      expect(process.exitCode).toBe(code);
    },
  );

  it('runs without a parameter Rush does not define, and says how to refresh its copy', async () => {
    // A repository that moved to this release without a `rush update` still has
    // the older command-line.json in its autoinstaller's cache, so Rush defines
    // neither --no-post-create nor --no-hydrate for worktree-create.
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { load, recorded } = recordingRun(0);
      const fake = fakeCommand('worktree-create', { '--branch': 'feat/x', '--offline': true }, [
        '--no-hydrate',
        '--no-post-create',
      ]);
      await expect(
        applyPlugin(load).get('worktree-create')!(fake.command),
      ).resolves.toBeUndefined();

      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.argv).toEqual(['create', '--branch', 'feat/x', '--offline']);
      expect(fake.calls.slice(1)).toEqual(
        PARAMETERS['worktree-create']!.filter(
          (name) => name !== '--no-hydrate' && name !== '--no-post-create',
        ),
      );
      const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(written).toBe(
        "rush-worktree-plugin: Rush's cached copy of this plugin's command-line.json has no " +
          '--no-hydrate, --no-post-create, so worktree-create runs without them. ' +
          'Run "rush update" to refresh the copy.\n',
      );
      expect(process.exitCode).toBeUndefined();
    } finally {
      stderr.mockRestore();
    }
  });

  it('writes nothing to stderr when Rush defines every parameter', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { load } = recordingRun(0);
      await applyPlugin(load).get('worktree-create')!(
        fakeCommand('worktree-create', { '--branch': 'b' }).command,
      );
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('--json-file through the globalPlugin path', () => {
  /** Runs the template command's hook with the real `run`, as Rush does,
   * and returns what it printed and the exit code it left. */
  async function templateThroughRush(values: Record<string, Value>) {
    let stdout = '';
    let stderr = '';
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    let thrown: unknown;
    try {
      const hook = applyPlugin(async () => run).get('worktree-template')!;
      await hook(fakeCommand('worktree-template', values).command);
    } catch (error) {
      thrown = error;
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    return { stdout, stderr, thrown, exitCode: process.exitCode };
  }

  it('writes the file, prints its path, and refuses the same path the second time', async () => {
    const repo = realTmpDir('plugin-json-file-');
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
      const file = path.join(repo, 'result.json');
      const values = { '--from': repo, '--json-file': file };

      const first = await templateThroughRush(values);
      expect(first.thrown).toBeUndefined();
      expect(first.exitCode).toBeUndefined();
      expect(first.stdout.endsWith(`Result: ${file}\n`)).toBe(true);
      const written = fs.readFileSync(file, 'utf8');
      expect(JSON.parse(written)).toMatchObject({
        status: 'success',
        exitCode: 0,
        data: { exists: false },
      });

      const second = await templateThroughRush(values);
      expect(second.thrown).toBeInstanceOf(AlreadyReportedError);
      expect(second.exitCode).toBe(2);
      expect(second.stderr).toContain(`--json-file ${file} already exists`);
      expect(second.stdout).toBe('');
      expect(fs.readFileSync(file, 'utf8')).toBe(written);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('the plugin constants match command-line.json', () => {
  const names = commandLine.commands.map((c) => c.name);

  it('VERB_ARGS names exactly the commands, each running its own verb', () => {
    expect(Object.keys(VERB_ARGS)).toEqual(names);
    for (const name of names) {
      expect(VERB_ARGS[name], name).toEqual([name.replace(/^worktree-/, '')]);
    }
  });

  it('PARAMETERS lists each command’s parameters in command-line.json order', () => {
    expect(Object.keys(PARAMETERS)).toEqual(names);
    for (const name of names) {
      const expected = commandLine.parameters
        .filter((p) => p.associatedCommands.includes(name))
        .map((p) => p.longName);
      expect(PARAMETERS[name], name).toEqual(expected);
    }
    // Every defined parameter reaches at least one command.
    expect(new Set(Object.values(PARAMETERS).flat())).toEqual(
      new Set(commandLine.parameters.map((p) => p.longName)),
    );
  });

  it('every command is a globalPlugin command with no shell command', () => {
    for (const command of commandLine.commands) {
      expect(command.commandKind, command.name).toBe('globalPlugin');
      expect(command, command.name).not.toHaveProperty('shellCommand');
      expect(command, command.name).not.toHaveProperty('autoinstallerName');
    }
  });

  it('the manifest loads dist/plugin.cjs for exactly these commands', () => {
    const manifest = readJson<{
      plugins: Array<{ entryPoint: string; associatedCommands: string[] }>;
    }>('rush-plugin-manifest.json');
    expect(manifest.plugins).toHaveLength(1);
    expect(manifest.plugins[0]!.entryPoint).toBe('./dist/plugin.cjs');
    expect(manifest.plugins[0]!.associatedCommands).toEqual(names);
  });
});

// Proves the built CommonJS entry loads dist/index.mjs and runs it. Skips
// when dist/ has not been built, like the bin smoke in cli.test.ts.
describe.skipIf(!fs.existsSync(builtPlugin))('dist/plugin.cjs smoke', () => {
  it('loads the ESM build and maps a usage error to exit 2 through AlreadyReportedError', () => {
    const script = `
      const { AlreadyReportedError } = require('@rushstack/node-core-library');
      const Plugin = require(${JSON.stringify(builtPlugin)}).default;
      let hook;
      const session = { hooks: { runGlobalCustomCommand: { for: () => ({ tapPromise: (_n, fn) => { hook = hook || fn; } }) } } };
      new Plugin({}).apply(session, { rushJsonFolder: process.cwd() });
      const values = { '--branch': 'b', '--layout': 'nested' };
      const command = {
        setHandled() {},
        getCustomParametersByLongName: (name) => ({
          appendToArgList: (argv) => { if (values[name] !== undefined) argv.push(name, values[name]); },
        }),
      };
      hook(command).then(
        () => { process.stdout.write('resolved'); },
        (err) => { process.stdout.write(err instanceof AlreadyReportedError ? 'already-reported' : String(err)); },
      );
    `;
    const result = spawnSync(process.execPath, ['-e', script], { cwd: pkgDir, encoding: 'utf8' });
    expect(result.stdout).toBe('already-reported');
    expect(result.stderr).toContain('layout must be one of sibling, in-repo');
    expect(result.status).toBe(2);
  });
});
