import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlreadyReportedError } from '@rushstack/node-core-library';
import type { RushConfiguration, RushSession } from '@rushstack/rush-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RushSbomPlugin, { PARAMETERS, VERB_ARGS, type Implementation } from './plugin.js';
import { realTmpDir } from './testing/realTmpDir.js';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distPlugin = path.join(pkgDir, 'dist', 'plugin.cjs');

interface CommandLineJson {
  commands: Array<Record<string, unknown> & { name: string }>;
  parameters: Array<{ parameterKind: string; longName: string; associatedCommands: string[] }>;
}
const commandLine = JSON.parse(
  fs.readFileSync(path.join(pkgDir, 'command-line.json'), 'utf8'),
) as CommandLineJson;
const manifest = JSON.parse(
  fs.readFileSync(path.join(pkgDir, 'rush-plugin-manifest.json'), 'utf8'),
) as { plugins: Array<Record<string, unknown>> };

/** One value with a space, both quotes, `$`, `;`, a backtick and a trailing backslash. */
const AWKWARD = `a b'c"d$e;f\`g\\`;

type Handler = (command: unknown) => Promise<void>;

/** A RushSession whose hooks record each tap instead of running it. */
function fakeSession(): { session: RushSession; taps: Map<string, Handler>; tappers: string[] } {
  const taps = new Map<string, Handler>();
  const tappers: string[] = [];
  const session = {
    hooks: {
      runGlobalCustomCommand: {
        for: (commandName: string) => ({
          tapPromise: (pluginName: string, handler: Handler) => {
            tappers.push(pluginName);
            taps.set(commandName, handler);
          },
        }),
      },
    },
  };
  return { session: session as unknown as RushSession, taps, tappers };
}

const rushConfiguration = { rushJsonFolder: '/repo/root' } as unknown as RushConfiguration;

/**
 * A Rush global command for `commandName`. Its parameters are the ones
 * command-line.json declares for it, and they append themselves the way
 * ts-command-line's string, stringList and flag parameters do. Asking for an
 * undeclared parameter throws, as Rush does.
 */
function fakeCommand(commandName: string, values: Record<string, unknown>) {
  const declared = commandLine.parameters.filter((p) => p.associatedCommands.includes(commandName));
  return {
    setHandled: vi.fn(),
    getCustomParametersByLongName: vi.fn((longName: string) => {
      const parameter = declared.find((p) => p.longName === longName);
      if (!parameter) throw new Error(`no parameter ${longName} for ${commandName}`);
      const value = values[longName];
      return {
        appendToArgList(argList: string[]): void {
          switch (parameter.parameterKind) {
            case 'flag':
              if (value === true) argList.push(longName);
              return;
            case 'string':
              if (typeof value === 'string') argList.push(longName, value);
              return;
            case 'stringList':
              for (const item of (value as string[] | undefined) ?? [])
                argList.push(longName, item);
              return;
            default:
              throw new Error(`unexpected parameter kind ${parameter.parameterKind}`);
          }
        },
      };
    }),
  };
}

class TestPlugin extends RushSbomPlugin {
  constructor(private readonly implementation: Implementation) {
    super();
  }
  protected override loadImplementation(): Promise<Implementation> {
    return Promise.resolve(this.implementation);
  }
}

function tapped(exitCode: number) {
  const run = vi.fn<Implementation['run']>().mockResolvedValue(exitCode);
  const { session, taps, tappers } = fakeSession();
  new TestPlugin({ run }).apply(session, rushConfiguration);
  return { run, taps, tappers };
}

afterEach(() => {
  process.exitCode = undefined;
});

describe('command wiring', () => {
  it('VERB_ARGS and PARAMETERS match command-line.json', () => {
    const names = commandLine.commands.map((c) => c.name).toSorted();
    expect(Object.keys(VERB_ARGS).toSorted()).toEqual(names);
    expect(Object.keys(PARAMETERS).toSorted()).toEqual(names);
    for (const name of names) {
      expect(PARAMETERS[name], name).toEqual(
        commandLine.parameters
          .filter((p) => p.associatedCommands.includes(name))
          .map((p) => p.longName),
      );
    }
  });

  it('every command is a globalPlugin command that the manifest associates with this entry point', () => {
    for (const command of commandLine.commands) {
      expect(command.commandKind, command.name).toBe('globalPlugin');
      expect(command).not.toHaveProperty('shellCommand');
      expect(command).not.toHaveProperty('autoinstallerName');
    }
    expect(manifest.plugins).toHaveLength(1);
    expect(manifest.plugins[0]?.entryPoint).toBe('./dist/plugin.cjs');
    expect(manifest.plugins[0]?.associatedCommands).toEqual(
      commandLine.commands.map((c) => c.name),
    );
  });

  it('taps one hook per command under the plugin name', () => {
    const { taps, tappers } = tapped(0);
    expect([...taps.keys()].toSorted()).toEqual(Object.keys(VERB_ARGS).toSorted());
    expect(tappers.every((name) => name === 'rush-sbom-plugin')).toBe(true);
  });
});

describe('rush sbom', () => {
  it('passes every parameter to run as exact argument values, in command-line.json order', async () => {
    const { run, taps } = tapped(0);
    const command = fakeCommand('sbom', {
      '--scenario': [AWKWARD, 'web'],
      '--target-folder': AWKWARD,
      '--out': `${AWKWARD}/out\\`,
      '--fail-on-invalid': true,
      '--json': true,
      '--json-file': `${AWKWARD}.json`,
    });
    await taps.get('sbom')!(command);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toEqual([
      '--scenario',
      AWKWARD,
      '--scenario',
      'web',
      '--target-folder',
      AWKWARD,
      '--out',
      `${AWKWARD}/out\\`,
      '--fail-on-invalid',
      '--json',
      '--json-file',
      `${AWKWARD}.json`,
    ]);
    expect(run.mock.calls[0]?.[1]).toEqual({
      repoRoot: '/repo/root',
      invokedFolder: process.cwd(),
    });
  });

  it('passes no arguments when no parameter is set', async () => {
    const { run, taps } = tapped(0);
    await taps.get('sbom')!(fakeCommand('sbom', {}));
    expect(run.mock.calls[0]?.[0]).toEqual([]);
  });

  it('marks the command handled before running it', async () => {
    const { run, taps } = tapped(0);
    const command = fakeCommand('sbom', {});
    await taps.get('sbom')!(command);
    expect(command.setHandled).toHaveBeenCalledTimes(1);
    expect(command.setHandled.mock.invocationCallOrder[0]!).toBeLessThan(
      run.mock.invocationCallOrder[0]!,
    );
  });

  it('exit code 0 returns normally and leaves process.exitCode alone', async () => {
    const { taps } = tapped(0);
    await expect(taps.get('sbom')!(fakeCommand('sbom', {}))).resolves.toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });

  it.each([1, 2, 3])(
    'exit code %i sets process.exitCode and throws AlreadyReportedError',
    async (code) => {
      const { taps } = tapped(code);
      const error = await taps.get('sbom')!(fakeCommand('sbom', {})).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(AlreadyReportedError);
      expect(process.exitCode).toBe(code);
    },
  );
});

// The built entry point, as Rush loads it: require() of dist/plugin.cjs.
// Skips (rather than fails) when dist/ has not been built.
describe.skipIf(!fs.existsSync(distPlugin))('dist/plugin.cjs', () => {
  const require = createRequire(import.meta.url);

  it('default-exports the plugin class, whose loader imports run from the ESM build', async () => {
    const loaded = require(distPlugin) as { default: new () => RushSbomPlugin };
    const plugin = new loaded.default();
    expect(plugin.pluginName).toBe('rush-sbom-plugin');
    expect(typeof plugin.apply).toBe('function');
    const implementation = await (
      plugin as unknown as { loadImplementation(): Promise<Implementation> }
    ).loadImplementation();
    expect(typeof implementation.run).toBe('function');
  });

  it('reports a usage failure from the real run as exit 2 through AlreadyReportedError', async () => {
    const repo = realTmpDir('sbom-plugin-');
    fs.writeFileSync(path.join(repo, 'rush.json'), '{"projects":[]}');
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const loaded = require(distPlugin) as { default: new () => RushSbomPlugin };
      const { session, taps } = fakeSession();
      new loaded.default().apply(session, {
        rushJsonFolder: repo,
      } as unknown as RushConfiguration);
      const error = await taps.get('sbom')!(fakeCommand('sbom', {})).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(AlreadyReportedError);
      expect(process.exitCode).toBe(2);
      expect(written.join('')).toContain('No deploy scenarios found');
    } finally {
      stderr.mockRestore();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
