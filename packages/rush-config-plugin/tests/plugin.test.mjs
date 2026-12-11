// The Rush plugin entry point as it ships: dist/plugin.cjs, loaded the way Rush loads it.
import { afterEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { AlreadyReportedError } from '@rushstack/node-core-library';
import { run } from '../dist/run.js';
import { fixture } from './support.mjs';

const require = createRequire(import.meta.url);
const packageRoot = path.resolve(import.meta.dirname, '..');
const readPackageJson = (file) => JSON.parse(fs.readFileSync(path.join(packageRoot, file), 'utf8'));
const commandLine = readPackageJson('command-line.json');
const manifest = readPackageJson('rush-plugin-manifest.json');
const pluginEntry = path.join(packageRoot, manifest.plugins[0].entryPoint);
const pluginModule = require(pluginEntry);
const { ENGINE_COMMANDS, PARAMETERS, PLUGIN_NAME, VERB_ARGS, applyCommands } = pluginModule;

/** Every character a shell would act on, ending in a backslash. */
const awkward = `a b ' " $HOME ; \`echo hi\` \\`;

afterEach(() => {
  process.exitCode = undefined;
});

/** A ts-command-line parameter: `appendToArgList` adds the tokens for its parsed value. */
function fakeParameter(definition, value) {
  return {
    longName: definition.longName,
    appendToArgList(argv) {
      if (value === undefined) return;
      if (definition.parameterKind === 'flag') {
        if (value) argv.push(definition.longName);
      } else if (definition.parameterKind === 'stringList') {
        for (const item of value) argv.push(definition.longName, item);
      } else argv.push(definition.longName, value);
    },
  };
}

/** The parameters command-line.json associates with `commandName`, in file order. */
const definitionsFor = (commandName) =>
  commandLine.parameters.filter((p) => p.associatedCommands.includes(commandName));

/** Records the hooks `applyCommands` taps, like Rush's `runGlobalCustomCommand` HookMap. */
function fakeSession() {
  const taps = new Map();
  return {
    taps,
    hooks: {
      runGlobalCustomCommand: {
        for(commandName) {
          return {
            tapPromise(pluginName, handler) {
              taps.set(commandName, { pluginName, handler });
            },
          };
        },
      },
    },
  };
}

/** A global command whose parameters hold `values` (by long name); unknown names throw as in Rush. */
function fakeCommand(commandName, values, events = []) {
  const parameters = new Map(
    definitionsFor(commandName).map((d) => [d.longName, fakeParameter(d, values[d.longName])]),
  );
  return {
    actionName: commandName,
    setHandled() {
      events.push('setHandled');
    },
    getCustomParametersByLongName(longName) {
      const parameter = parameters.get(longName);
      if (!parameter) throw new Error(`No parameter ${longName} for ${commandName}`);
      return parameter;
    },
  };
}

const rushConfiguration = { rushJsonFolder: path.join(packageRoot, 'no-such-repo') };
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/**
 * Taps the plugin with a recording `run` that resolves to `exitCode`, and a `loadRush` that
 * supplies `host` (none by default). The default loader is tested on its own, in a child
 * process: outside Rush, rush-sdk would search this repository for a Rush.
 */
function tapped(exitCode = 0, host = undefined) {
  const session = fakeSession();
  const calls = [];
  const events = [];
  const rushLoads = [];
  applyCommands(
    session,
    rushConfiguration,
    async () => async (argv, context) => {
      events.push('run');
      calls.push({ argv, context });
      return exitCode;
    },
    async () => {
      rushLoads.push('loadRush');
      return host;
    },
  );
  return { session, calls, events, rushLoads };
}

test('VERB_ARGS and PARAMETERS match command-line.json, and the manifest names every command', () => {
  const names = commandLine.commands.map((c) => c.name);
  expect(names).toHaveLength(13);
  expect(Object.keys(VERB_ARGS)).toEqual(names);
  expect(Object.keys(PARAMETERS)).toEqual(names);
  for (const name of names) {
    expect(VERB_ARGS[name]).toEqual([name.slice('config-'.length)]);
    expect(PARAMETERS[name]).toEqual(definitionsFor(name).map((p) => p.longName));
  }
  expect(new Set(Object.values(PARAMETERS).flat())).toEqual(
    new Set(commandLine.parameters.map((p) => p.longName)),
  );
  // By name, not a count: two branches that each add a parameter must conflict here, not merge
  // silently to the same wrong number.
  expect(commandLine.parameters.map((p) => p.longName)).toEqual([
    '--root',
    '--project',
    '--domain',
    '--optional',
    '--result-file',
    '--json-file',
    '--invocation-id',
    '--json',
    '--allow-empty',
    '--require-present',
    '--request-file',
    '--plan-file',
    '--operation-id',
    '--document-file',
    '--pointer',
    '--value',
    '--contract-version',
  ]);
  expect(commandLine.commands.every((c) => c.commandKind === 'globalPlugin')).toBe(true);
  for (const command of commandLine.commands) {
    expect(command).not.toHaveProperty('shellCommand');
    expect(command).not.toHaveProperty('autoinstallerName');
  }
  expect(manifest.plugins[0]).toMatchObject({
    pluginName: PLUGIN_NAME,
    entryPoint: './dist/plugin.cjs',
    associatedCommands: names,
  });
});

test('the default export is the class Rush constructs, and apply taps every command', () => {
  const Plugin = pluginModule.default || pluginModule;
  const plugin = new Plugin({ formatVersion: 1, domains: [] });
  expect(plugin.pluginName).toBe('rush-config-plugin');
  const session = fakeSession();
  plugin.apply(session, rushConfiguration);
  expect([...session.taps.keys()]).toEqual(Object.keys(VERB_ARGS));
  for (const { pluginName } of session.taps.values()) expect(pluginName).toBe(PLUGIN_NAME);
});

test.each(commandLine.commands.map((c) => c.name))(
  '%s passes every parameter value to run unchanged, as an argument array',
  async (commandName) => {
    const { session, calls, events } = tapped();
    const values = {};
    const expected = [...VERB_ARGS[commandName]];
    for (const definition of definitionsFor(commandName)) {
      const { longName, parameterKind } = definition;
      if (parameterKind === 'flag') {
        values[longName] = true;
        expected.push(longName);
      } else if (parameterKind === 'stringList') {
        values[longName] = [`${awkward}1`, awkward];
        expected.push(longName, `${awkward}1`, longName, awkward);
      } else {
        values[longName] = `${longName}=${awkward}`;
        expected.push(longName, `${longName}=${awkward}`);
      }
    }
    await session.taps.get(commandName).handler(fakeCommand(commandName, values, events));
    expect(events).toEqual(['setHandled', 'run']);
    expect(calls).toEqual([
      {
        argv: expected,
        context: { repoRoot: rushConfiguration.rushJsonFolder, invokedFolder: process.cwd() },
      },
    ]);
    expect(process.exitCode).toBeUndefined();
  },
);

test('validate and discover get the running Rush; no other command loads it', async () => {
  expect([...ENGINE_COMMANDS]).toEqual(['config-validate', 'config-discover']);
  const host = { Rush: { version: '5.182.1' } };
  for (const commandName of Object.keys(VERB_ARGS)) {
    const { session, calls, rushLoads } = tapped(0, host);
    // eslint-disable-next-line no-await-in-loop -- one command at a time, as Rush runs them.
    await session.taps.get(commandName).handler(fakeCommand(commandName, {}));
    const engine = ENGINE_COMMANDS.has(commandName);
    expect(rushLoads, commandName).toEqual(engine ? ['loadRush'] : []);
    expect(calls[0].context.rushLib, commandName).toBe(engine ? host : undefined);
  }
});

test('the shipped entry point reaches the host Rush through rush-sdk, loading it only for validate', () => {
  // A child process plays Rush: it initialises rush-sdk the way PluginLoaderBase does (the global
  // Rush sets before it requires a plugin), then runs one ordinary command and validate.
  const script = `
    // HostOnly stands for a class the host has and rush-sdk 5.182.1's export list does not.
    const host = { Rush: { version: '0.0.0-host' }, RushConfiguration: class {}, HostOnly: {} };
    globalThis.___rush___rushLibModule = host;
    const sdkFiles = () =>
      Object.keys(require.cache).filter((file) => /[\\/]@rushstack[\\/]rush-sdk[\\/]/.test(file)).length;
    const plugin = require(${JSON.stringify(pluginEntry)});
    const taps = new Map();
    const session = { hooks: { runGlobalCustomCommand: { for: (name) => ({
      tapPromise: (_plugin, handler) => taps.set(name, handler) }) } } };
    const command = { setHandled() {}, getCustomParametersByLongName: () => ({ appendToArgList() {} }) };
    const seen = {};
    plugin.applyCommands(session, { rushJsonFolder: process.cwd() }, async () => async (argv, context) => {
      seen[argv[0]] =
        context.rushLib === undefined
          ? null
          : context.rushLib.Rush === host.Rush && context.rushLib.HostOnly === host.HostOnly;
      return 0;
    });
    (async () => {
      const loaded = { required: sdkFiles() };
      await taps.get('config-get')(command);
      loaded.get = sdkFiles();
      await taps.get('config-validate')(command);
      loaded.validate = sdkFiles();
      process.stdout.write(JSON.stringify({ loaded, seen }));
    })();
  `;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  const { loaded, seen } = JSON.parse(result.stdout);
  expect(seen).toEqual({ get: null, validate: true });
  expect(loaded.required).toBe(0);
  expect(loaded.get).toBe(0);
  expect(loaded.validate).toBeGreaterThan(0);
});

test('parameters left unset add nothing to the argument array', async () => {
  const { session, calls } = tapped();
  await session.taps
    .get('config-get')
    .handler(fakeCommand('config-get', { '--project': ['lib-a'], '--optional': false }));
  expect(calls[0].argv).toEqual(['get', '--project', 'lib-a']);
});

test('exit code 0 returns normally', async () => {
  const { session } = tapped(0);
  await expect(
    session.taps.get('config-discover').handler(fakeCommand('config-discover', {})),
  ).resolves.toBeUndefined();
  expect(process.exitCode).toBeUndefined();
});

test.each([1, 2, 3, 4])(
  'exit code %i is kept in process.exitCode behind an AlreadyReportedError',
  async (code) => {
    const { session } = tapped(code);
    const outcome = await session.taps
      .get('config-validate')
      .handler(fakeCommand('config-validate', {}))
      .then(
        () => undefined,
        (error) => error,
      );
    expect(outcome).toBeInstanceOf(AlreadyReportedError);
    expect(process.exitCode).toBe(code);
  },
);

test('the default loader runs the shipped implementation against the Rush repository', async () => {
  const f = fixture();
  const resultFile = path.join(f.root, 'discover.json');
  const session = fakeSession();
  new pluginModule.default().apply(session, { rushJsonFolder: f.root });
  await session.taps.get('config-discover').handler(
    fakeCommand('config-discover', {
      '--result-file': resultFile,
      '--invocation-id': 'plugin-default-loader',
    }),
  );
  const envelope = read(resultFile);
  expect(envelope).toMatchObject({
    invocationId: 'plugin-default-loader',
    operation: 'discover',
    status: 'success',
  });
  expect(envelope.data.projects.map((p) => p.name)).toEqual(['@example/app']);

  const missing = path.join(f.root, 'get-unknown.json');
  // The failure is reported on stderr, as it is under rush; capture it so the
  // diagnostic is asserted instead of landing in the test log.
  let stderr = '';
  const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  const failure = await session.taps
    .get('config-get')
    .handler(
      fakeCommand('config-get', {
        '--project': ['nope'],
        '--domain': ['tool'],
        '--result-file': missing,
      }),
    )
    .then(
      () => undefined,
      (error) => error,
    )
    .finally(() => stderrWrite.mockRestore());
  expect(failure).toBeInstanceOf(AlreadyReportedError);
  expect(stderr).toContain('UNKNOWN_PROJECT');
  expect(process.exitCode).toBe(2);
  expect(read(missing).diagnostics[0].code).toBe('UNKNOWN_PROJECT');
});

test('run takes the repository from its context, so a subfolder behaves like the root', async () => {
  const f = fixture();
  const subfolder = path.join(f.root, 'apps', 'app', 'config');
  const args = ['get', '--project', '@example/app', '--domain', 'tool', '--invocation-id', 'same'];
  const cwd = process.cwd();
  const env = { ...process.env };
  const fromRoot = path.join(f.root, 'root.json');
  expect(await run([...args, '--result-file', fromRoot], { invokedFolder: f.root })).toBe(0);
  // A relative result file resolves against the folder the command was typed in.
  expect(
    await run([...args, '--result-file', 'sub.json'], {
      invokedFolder: subfolder,
      repoRoot: f.root,
    }),
  ).toBe(0);
  // Without a repository in the context, the nearest rush.json above the folder is used.
  const discovered = path.join(f.root, 'discovered.json');
  expect(await run([...args, '--result-file', discovered], { invokedFolder: subfolder })).toBe(0);
  expect(read(path.join(subfolder, 'sub.json'))).toEqual(read(fromRoot));
  expect(read(discovered)).toEqual(read(fromRoot));
  expect(read(fromRoot).data.values).toEqual({ channel: null });
  // run leaves the process as it found it.
  expect(process.cwd()).toBe(cwd);
  expect(process.env).toEqual(env);
  expect(process.exitCode).toBeUndefined();
});

test('through Rush, --json-file writes the result, prints its path and refuses an existing one', async () => {
  const f = fixture();
  const session = fakeSession();
  new pluginModule.default().apply(session, { rushJsonFolder: f.root });
  const discover = (values) =>
    session.taps
      .get('config-discover')
      .handler(fakeCommand('config-discover', { '--invocation-id': 'json-file', ...values }))
      .then(
        () => undefined,
        (error) => error,
      );
  let stdout = '';
  let stderr = '';
  const stdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  const jsonFile = path.join(f.root, 'discover.json');
  const legacyFile = path.join(f.root, 'discover-legacy.json');
  const both = path.join(f.root, 'both.json');
  let outcomes;
  try {
    outcomes = {
      written: await discover({ '--json-file': jsonFile }),
      existing: await discover({ '--json-file': jsonFile }),
      legacy: await discover({ '--result-file': legacyFile }),
      both: await discover({ '--json-file': both, '--result-file': both }),
    };
  } finally {
    stdoutWrite.mockRestore();
    stderrWrite.mockRestore();
  }
  expect(outcomes.written).toBeUndefined();
  expect(stdout).toContain(`Result: ${jsonFile}\n`);
  const envelope = read(jsonFile);
  expect(envelope).toMatchObject({
    invocationId: 'json-file',
    operation: 'discover',
    status: 'success',
    exitCode: 0,
  });
  expect(envelope.data.projects.map((p) => p.name)).toEqual(['@example/app']);
  // A second run to the same path fails before it publishes anything, and the file is unchanged.
  expect(outcomes.existing).toBeInstanceOf(AlreadyReportedError);
  expect(stderr).toContain('Result path already exists');
  expect(read(jsonFile)).toEqual(envelope);
  // The deprecated name writes the same result.
  expect(outcomes.legacy).toBeUndefined();
  expect(stdout).toContain(`Result: ${legacyFile}\n`);
  expect(read(legacyFile)).toEqual(envelope);
  // One output, so one of the two names at most.
  expect(outcomes.both).toBeInstanceOf(AlreadyReportedError);
  expect(stderr).toContain('--result-file is a deprecated alias of --json-file');
  expect(fs.existsSync(both)).toBe(false);
  expect(process.exitCode).toBe(2);
});
