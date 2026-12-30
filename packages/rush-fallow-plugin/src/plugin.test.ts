import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlreadyReportedError } from '@rushstack/node-core-library';
import type { IGlobalCommand, RushConfiguration, RushSession } from '@rushstack/rush-sdk';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('./loadRun.js', () => ({ loadRun: vi.fn() }));

// Wrapped, not replaced, so one test can run the real scan with a fake engine and see what each
// fallow run is given. The other tests stop at `run` and never reach it.
vi.mock('./scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./scan.js')>();
  return { ...actual, scanPooled: vi.fn(actual.scanPooled) };
});

import { REPORT_OPTIONS, run } from './cliMain.js';
import type { NativeEngine } from './engine.js';
import { loadRun } from './loadRun.js';
import RushFallowPlugin, { PARAMETERS, VERB_ARGS, type CommandName } from './plugin.js';
import { scanPooled, type AsyncProcessRunner, type ProcessRunner, type RunWatch } from './scan.js';
import { noRepoConfig } from './testing/fallowConfig.js';
import { realTmpDir } from './testing/realTmpDir.js';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distPlugin = path.join(pkgDir, 'dist', 'plugin.cjs');

/** A space, both quotes, `$`, `;`, a backtick and a trailing backslash. */
const AWKWARD = `a b'c"d$e;f\`g\\`;

type Handler = (command: IGlobalCommand) => Promise<void>;
type ParameterValue = string | string[] | boolean | undefined;

/** A session that records the handler tapped for each command. */
function fakeSession(): { session: RushSession; handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  const session = {
    hooks: {
      runGlobalCustomCommand: {
        for: (name: string) => ({
          tapPromise: (_pluginName: string, handler: Handler) => {
            handlers.set(name, handler);
          },
        }),
      },
    },
  } as unknown as RushSession;
  return { session, handlers };
}

/**
 * A command whose parameters append their tokens the way ts-command-line's
 * do: a string as `--name value`, a string list as one pair per value, a
 * flag as `--name` when set, nothing when unset. Asking for a parameter the
 * command does not define throws, as Rush does.
 */
function fakeCommand(
  values: Record<string, ParameterValue>,
  events: string[] = [],
): IGlobalCommand & { setHandled: ReturnType<typeof vi.fn> } {
  return {
    actionName: 'fake',
    setHandled: vi.fn(() => {
      events.push('setHandled');
    }),
    getCustomParametersByLongName: (longName: string) => {
      if (!Object.hasOwn(values, longName)) {
        throw new Error(`The parameter "${longName}" is not defined for this command.`);
      }
      events.push(`read ${longName}`);
      const value = values[longName];
      return {
        appendToArgList(argList: string[]): void {
          if (value === undefined || value === false) return;
          if (value === true) {
            argList.push(longName);
            return;
          }
          for (const item of [value].flat()) argList.push(longName, item);
        },
      };
    },
  } as unknown as IGlobalCommand & { setHandled: ReturnType<typeof vi.fn> };
}

const unset = (name: CommandName): Record<string, ParameterValue> =>
  Object.fromEntries(PARAMETERS[name].map((longName) => [longName, undefined]));

function applyPlugin(repoRoot = '/repo/root'): Map<string, Handler> {
  const { session, handlers } = fakeSession();
  new RushFallowPlugin().apply(session, { rushJsonFolder: repoRoot } as RushConfiguration);
  return handlers;
}

let runSpy: Mock<typeof run>;
beforeEach(() => {
  runSpy = vi.fn<typeof run>(async () => 0);
  vi.mocked(loadRun).mockReset().mockResolvedValue(runSpy);
  process.exitCode = undefined;
});
afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('RushFallowPlugin', () => {
  it('taps one handler per command', () => {
    expect([...applyPlugin().keys()]).toEqual(['fallow-report', 'fallow-mcp']);
  });

  it('passes fallow-report parameters to run as an exact argument array', async () => {
    const command = fakeCommand({
      ...unset('fallow-report'),
      '--changed-since': AWKWARD,
      '--project': [AWKWARD, 'web-app'],
      '--out': AWKWARD,
      '--concurrency': '50%',
      '--fail-on-findings': true,
      '--json': false,
    });
    await applyPlugin().get('fallow-report')!(command);
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(runSpy.mock.calls[0]![0]).toEqual([
      '--changed-since',
      AWKWARD,
      '--project',
      AWKWARD,
      '--project',
      'web-app',
      '--out',
      AWKWARD,
      '--concurrency',
      '50%',
      '--fail-on-findings',
    ]);
  });

  it('passes --base to run as one argument, exactly as given', async () => {
    const command = fakeCommand({ ...unset('fallow-report'), '--base': AWKWARD });
    await applyPlugin().get('fallow-report')!(command);
    expect(runSpy.mock.calls[0]![0]).toEqual(['--base', AWKWARD]);
  });

  it('passes every fallow-report parameter, in command-line.json order', async () => {
    const values = Object.fromEntries(
      PARAMETERS['fallow-report'].map((longName) => [
        longName,
        longName === '--fail-on-findings' || longName === '--json'
          ? true
          : `${longName}=${AWKWARD}`,
      ]),
    );
    await applyPlugin().get('fallow-report')!(fakeCommand(values));
    expect(runSpy.mock.calls[0]![0]).toEqual(
      PARAMETERS['fallow-report'].flatMap((longName) =>
        values[longName] === true ? [longName] : [longName, `${longName}=${AWKWARD}`],
      ),
    );
  });

  it('runs fallow-mcp as the mcp subcommand with no other arguments', async () => {
    await applyPlugin().get('fallow-mcp')!(fakeCommand({}));
    expect(runSpy.mock.calls[0]![0]).toEqual(['mcp']);
  });

  it('marks the command handled before reading parameters or running', async () => {
    const events: string[] = [];
    runSpy.mockImplementation(async () => {
      events.push('run');
      return 0;
    });
    const command = fakeCommand(unset('fallow-report'), events);
    await applyPlugin().get('fallow-report')!(command);
    expect(command.setHandled).toHaveBeenCalledTimes(1);
    expect(events[0]).toBe('setHandled');
    expect(events.at(-1)).toBe('run');
  });

  it("passes Rush's repository root, the invoked folder and RUSH_PARALLELISM as context", async () => {
    vi.stubEnv('RUSH_PARALLELISM', '25%');
    await applyPlugin('/the/repo').get('fallow-report')!(fakeCommand(unset('fallow-report')));
    expect(runSpy.mock.calls[0]![1]).toEqual({
      repoRoot: '/the/repo',
      invokedFolder: process.cwd(),
      parallelism: '25%',
    });
  });

  it('code 0 returns normally and leaves the exit code alone', async () => {
    await expect(
      applyPlugin().get('fallow-report')!(fakeCommand(unset('fallow-report'))),
    ).resolves.toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });

  it.each([1, 2, 3])(
    'code %i sets process.exitCode and throws AlreadyReportedError',
    async (code) => {
      runSpy.mockResolvedValue(code);
      for (const name of ['fallow-report', 'fallow-mcp'] as const) {
        process.exitCode = undefined;
        // eslint-disable-next-line no-await-in-loop -- one command at a time, each with a fresh exit code.
        const failure = await applyPlugin().get(name)!(fakeCommand(unset(name))).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure, name).toBeInstanceOf(AlreadyReportedError);
        expect(process.exitCode, name).toBe(code);
      }
    },
  );
});

const gitHead: ProcessRunner = () => ({ status: 0, stdout: 'abc123\n', stderr: '' });

// Until command-line.json declared it, Rush refused --stall-timeout before the plugin ran (0.6.0
// and 0.6.1). This follows the value from Rush's parsed parameter, through the plugin and the real
// `run` and pooled scan, to the watch on each fallow run.
describe('--stall-timeout given to Rush', () => {
  const STUB_ENGINE: NativeEngine = {
    command: 'fallow',
    prefixArgs: [],
    verification: 'verified',
  };
  const COMBINED = JSON.stringify({
    kind: 'combined',
    schema_version: 1,
    dead_code: { schema_version: 1, total_findings: 0, findings: [] },
    architecture: { schema_version: 1, total_findings: 0, findings: [] },
  });
  const DEAD_CODE = JSON.stringify({
    kind: 'dead-code',
    schema_version: 1,
    total_findings: 0,
    findings: [],
  });

  it.each([
    ['60', { stallMs: 60_000 }],
    ['0', undefined],
  ] as const)(
    '--stall-timeout %s reaches the stall watch of every fallow run',
    async (seconds, watch) => {
      const repoRoot = realTmpDir('fallow-plugin-stall-');
      try {
        const projectDir = path.join(repoRoot, 'apps', 'web');
        fs.mkdirSync(projectDir, { recursive: true });
        fs.writeFileSync(
          path.join(repoRoot, 'rush.json'),
          JSON.stringify({ projects: [{ packageName: 'web-app', projectFolder: 'apps/web' }] }),
        );
        const runs: Array<{ pass: string; watch: RunWatch | undefined }> = [];
        const exec: AsyncProcessRunner = async (_command, args, cwd, _timeoutMs, given) => {
          let pass = args.join(' ');
          if (args.includes('--config')) pass = 'root';
          else if (cwd === projectDir) pass = 'project';
          runs.push({ pass, watch: given });
          const stdout = args[0] === 'dead-code' ? DEAD_CODE : COMBINED;
          return noRepoConfig(args) ?? { status: 0, stdout, stderr: '' };
        };
        const actual = await vi.importActual<typeof import('./scan.js')>('./scan.js');
        vi.mocked(scanPooled).mockImplementationOnce((repo, plan, pool) =>
          actual.scanPooled(repo, plan, { ...pool, engine: STUB_ENGINE, exec, gitExec: gitHead }),
        );
        vi.mocked(loadRun).mockResolvedValue(run);
        const stderr: string[] = [];
        vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
          stderr.push(String(chunk));
          return true;
        });

        const handler = applyPlugin(repoRoot).get('fallow-report')!;
        const command = fakeCommand({ ...unset('fallow-report'), '--stall-timeout': seconds });
        const outcome = await handler(command).then(
          () => 'exit 0',
          () => `exit ${String(process.exitCode)}: ${stderr.join('')}`,
        );

        expect(outcome).toBe('exit 0');
        expect(runs.map(({ pass }) => pass)).toEqual(expect.arrayContaining(['root', 'project']));
        for (const { pass, watch: given } of runs) expect(given, pass).toEqual(watch);
      } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
      }
    },
  );
});

describe('the plugin constants match the shipped definitions', () => {
  const commandLine = JSON.parse(
    fs.readFileSync(path.join(pkgDir, 'command-line.json'), 'utf8'),
  ) as {
    commands: Array<Record<string, unknown> & { name: string }>;
    parameters: Array<{ longName: string; associatedCommands: string[] }>;
  };
  const manifest = JSON.parse(
    fs.readFileSync(path.join(pkgDir, 'rush-plugin-manifest.json'), 'utf8'),
  ) as { plugins: Array<{ entryPoint: string; associatedCommands: string[] }> };

  it('VERB_ARGS and PARAMETERS name exactly the commands in command-line.json', () => {
    const names = commandLine.commands.map((command) => command.name);
    expect(Object.keys(VERB_ARGS)).toEqual(names);
    expect(Object.keys(PARAMETERS)).toEqual(names);
    expect(VERB_ARGS).toEqual({ 'fallow-report': [], 'fallow-mcp': ['mcp'] });
  });

  it("PARAMETERS lists each command's parameters in command-line.json order", () => {
    for (const name of Object.keys(PARAMETERS) as CommandName[]) {
      expect(PARAMETERS[name], name).toEqual(
        commandLine.parameters
          .filter((parameter) => parameter.associatedCommands.includes(name))
          .map((parameter) => parameter.longName),
      );
    }
  });

  // Rush rejects a parameter command-line.json does not declare before the plugin runs, so an
  // option the CLI parses but Rush does not know is reachable only through the fallow-rush bin.
  // --stall-timeout was one (0.6.0 and 0.6.1).
  it('declares for fallow-report every option the fallow-rush CLI parses, help aside', () => {
    const declared = commandLine.parameters
      .filter((parameter) => parameter.associatedCommands.includes('fallow-report'))
      .map((parameter) => parameter.longName)
      .toSorted();
    const parsed = Object.keys(REPORT_OPTIONS)
      .filter((name) => name !== 'help')
      .map((name) => `--${name}`)
      .toSorted();
    expect(declared).toEqual(parsed);
  });

  it('every command is a globalPlugin command, and the manifest associates each one', () => {
    for (const command of commandLine.commands) {
      expect(command.commandKind, command.name).toBe('globalPlugin');
      expect(command, command.name).not.toHaveProperty('shellCommand');
      expect(command, command.name).not.toHaveProperty('autoinstallerName');
    }
    expect(manifest.plugins).toHaveLength(1);
    expect(manifest.plugins[0]!.entryPoint).toBe('./dist/plugin.cjs');
    expect(manifest.plugins[0]!.associatedCommands).toEqual(Object.keys(VERB_ARGS));
  });
});

// The built bundle as Rush loads it: require() of dist/plugin.cjs, which
// imports the ESM implementation when a command runs. Skips when dist/ has
// not been built, so a build-free `vitest run` still passes. The bundle is
// loaded inside each test, not in the describe body: vitest still runs a
// skipped describe's body to collect its tests, so a load there throws.
describe.skipIf(!fs.existsSync(distPlugin))('dist/plugin.cjs', () => {
  const load = () =>
    createRequire(import.meta.url)(distPlugin) as {
      default: typeof RushFallowPlugin;
      VERB_ARGS: unknown;
      PARAMETERS: unknown;
    };

  it('default-exports the plugin class with the same constants', () => {
    const loaded = load();
    expect(typeof loaded.default).toBe('function');
    expect(typeof loaded.default.prototype.apply).toBe('function');
    expect(loaded.VERB_ARGS).toEqual(VERB_ARGS);
    expect(loaded.PARAMETERS).toEqual(PARAMETERS);
  });

  it('runs the real implementation and keeps its exit code', async () => {
    const stderr: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    const { session, handlers } = fakeSession();
    new (load().default)().apply(session, { rushJsonFolder: pkgDir } as RushConfiguration);
    const failure = await handlers.get('fallow-report')!(
      fakeCommand({ ...unset('fallow-report'), '--pass-timeout': AWKWARD }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AlreadyReportedError);
    expect(process.exitCode).toBe(2);
    expect(stderr.join('')).toContain(`invalid --pass-timeout "${AWKWARD}"`);
  });
});
