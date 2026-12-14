import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import RushOperationPriorityPlugin, {
  type OperationPriorityOptions,
  type RushSessionLike,
} from './index.js';
import type { ExecutionRecordLike } from './priority.js';

type Fn = (...args: any[]) => any;
interface Tap {
  options: { name: string; stage?: number } | string;
  fn: Fn;
}

/** Minimal stand-in for tapable hooks: records each tap. */
function hook() {
  const taps: Tap[] = [];
  return {
    taps,
    tap(options: Tap['options'], fn: Fn) {
      taps.push({ options, fn });
    },
    tapPromise(options: Tap['options'], fn: Fn) {
      taps.push({ options, fn });
    },
  };
}

function session() {
  const lines = { line: [] as string[], warning: [] as string[] };
  const runAnyPhasedCommand = hook();
  const rushSession: RushSessionLike = {
    getLogger: () => ({
      terminal: {
        writeLine: (text) => lines.line.push(text),
        writeWarningLine: (text) => lines.warning.push(text),
      },
    }),
    hooks: { runAnyPhasedCommand },
  };
  return { lines, runAnyPhasedCommand, rushSession };
}

function record(packageName: string, weight = 1): ExecutionRecordLike {
  return {
    name: `${packageName} (test)`,
    associatedProject: { packageName },
    associatedPhase: { name: '_phase:test' },
    runner: {},
    enabled: true,
    weight,
  };
}

const VERSION = '5.181.0';
const OPTIONS: OperationPriorityOptions = {
  supportedRushVersions: [VERSION],
  priorities: { '_phase:test': { a: 300, b: 200, c: 150, d: 120, e: 100 } },
};
/** The phases `rush build` and `rush test` select in a repo whose test phase depends on build. */
const RUSH_BUILD = ['_phase:build'];
const RUSH_TEST = ['_phase:build', '_phase:test'];

/** Rush 5.178.1 and later name the hook createOperationsAsync; older releases, createOperations. */
type CreateOperationsName = 'createOperationsAsync' | 'createOperations';
type Hook = ReturnType<typeof hook>;

/**
 * Calls the command's create-operations hook the way Rush does: a waterfall over a set of
 * operations, with the command's phases as `phaseSelection` (`undefined` leaves it out).
 * Returns what the taps hand back, which must be the set they were given.
 */
async function createOperations(
  hooks: Partial<Record<string, Hook>>,
  name: CreateOperationsName,
  phases: readonly string[] | undefined,
) {
  const given = new Set(['an operation']);
  const context = phases
    ? { phaseSelection: new Set(phases.map((phase) => ({ name: phase }))) }
    : {};
  let operations: unknown = given;
  for (const { fn } of hooks[name]?.taps ?? []) {
    // eslint-disable-next-line no-await-in-loop -- a waterfall: each tap gets what the last returned.
    operations = await fn(operations, context);
  }
  return { given, operations };
}

/**
 * Drives the plugin the way Rush does: runAnyPhasedCommand, createOperationsAsync for `rush test`,
 * onGraphCreatedAsync, then one iteration of configureIteration, the queue sort (`sort`), and
 * beforeExecuteIterationAsync.
 */
async function runCommand(
  plugin: RushOperationPriorityPlugin,
  rushVersion: string | undefined,
  records: ExecutionRecordLike[],
  sort: (records: ExecutionRecordLike[]) => void = () => {},
  iterationOptions: object = {},
) {
  const { lines, runAnyPhasedCommand, rushSession } = session();
  plugin.apply(rushSession, {
    rushConfigurationJson: rushVersion === undefined ? undefined : { rushVersion },
  });
  // What apply() alone printed: all that a command other than a phased one would show.
  const atApply = structuredClone(lines);
  const command = { hooks: { onGraphCreatedAsync: hook(), createOperationsAsync: hook() } };
  const graph = { hooks: { configureIteration: hook(), beforeExecuteIterationAsync: hook() } };
  await Promise.all(runAnyPhasedCommand.taps.map(({ fn }) => fn(command)));
  await createOperations(command.hooks, 'createOperationsAsync', RUSH_TEST);
  await Promise.all(command.hooks.onGraphCreatedAsync.taps.map(({ fn }) => fn(graph, {})));
  const byOperation = new Map(records.map((r) => [{ op: r.name }, r]));
  const [configure] = graph.hooks.configureIteration.taps;
  const [before] = graph.hooks.beforeExecuteIterationAsync.taps;
  configure?.fn(byOperation, new Map(), iterationOptions);
  sort(records);
  const bail: unknown = before ? await before.fn(byOperation, iterationOptions) : undefined;
  return { lines, atApply, command, graph, bail };
}

/**
 * Off: apply() printed nothing (so `rush install`, `rush list` and other plugins' commands stay
 * quiet), no graph hook was tapped, and the phased command printed exactly one warning.
 */
function expectOff(run: Awaited<ReturnType<typeof runCommand>>) {
  expect(run.atApply, 'apply() must print nothing').toEqual({ line: [], warning: [] });
  expect(run.command.hooks.onGraphCreatedAsync.taps).toHaveLength(0);
  expect(run.lines.line).toEqual([]);
  expect(run.lines.warning).toHaveLength(1);
  return run;
}

/**
 * Starts one phased command for each entry of `commands`, given as the phases it selects, up to
 * the point where Rush creates its operations. `calls` is how often Rush calls the hook in one
 * command: in watch mode, Rush 5.177.2 and older call it again for each change.
 * Returns the warnings each command printed and what the hook handed back.
 */
async function startCommands(
  options: unknown,
  rushVersion: string | undefined,
  commands: ReadonlyArray<readonly string[] | undefined>,
  {
    name = 'createOperationsAsync',
    calls = 1,
  }: { name?: CreateOperationsName | 'none'; calls?: number } = {},
) {
  const plugin = new RushOperationPriorityPlugin(options as OperationPriorityOptions);
  const { lines, runAnyPhasedCommand, rushSession } = session();
  plugin.apply(rushSession, {
    rushConfigurationJson: rushVersion === undefined ? undefined : { rushVersion },
  });
  const atApply = structuredClone(lines);
  const warnings: string[][] = [];
  const results: Array<Awaited<ReturnType<typeof createOperations>>> = [];
  for (const phases of commands) {
    const before = lines.warning.length;
    const hooks: Partial<Record<string, Hook>> = { onGraphCreatedAsync: hook() };
    if (name !== 'none') hooks[name] = hook();
    // eslint-disable-next-line no-await-in-loop -- one command at a time, as Rush runs them.
    await Promise.all(runAnyPhasedCommand.taps.map(({ fn }) => fn({ hooks })));
    if (name !== 'none') {
      for (let call = 0; call < calls; call++) {
        // eslint-disable-next-line no-await-in-loop -- Rush awaits each call before the next.
        results.push(await createOperations(hooks, name, phases));
      }
    }
    expect(hooks.onGraphCreatedAsync?.taps, 'off must not tap the graph').toEqual([]);
    warnings.push(lines.warning.slice(before));
  }
  expect(atApply, 'apply() must print nothing').toEqual({ line: [], warning: [] });
  expect(lines.line).toEqual([]);
  return { warnings, results };
}

const OFF_BY_VERSION =
  '[operation-priority] Off: verified for Rush 5.181.0, this repo runs 5.182.1. Run this ' +
  "plugin's contract tests against the new version, then add it to supportedRushVersions in " +
  'common/config/rush-plugins/rush-operation-priority-plugin.json.';

describe('RushOperationPriorityPlugin', () => {
  // Failure class: a repo that leaves the plugin off on purpose, by not listing its Rush version,
  // got "Off: …" on every phased command, `rush build` included. It now says so only where it
  // would have acted: in a command that runs a phase in the priority table.
  describe.each<CreateOperationsName>(['createOperationsAsync', 'createOperations'])(
    'off only because the Rush version is not listed (hook %s)',
    (name) => {
      it.each([
        ['rush build', 'stays quiet', RUSH_BUILD, []],
        ['rush test', 'warns', RUSH_TEST, [OFF_BY_VERSION]],
        ['a command that runs only the test phase', 'warns', ['_phase:test'], [OFF_BY_VERSION]],
        ['a command whose phases Rush did not pass', 'warns', undefined, [OFF_BY_VERSION]],
      ])('%s %s', async (_command, _outcome, phases, expected) => {
        const { warnings, results } = await startCommands(OPTIONS, '5.182.1', [phases], { name });
        expect(warnings).toEqual([expected]);
        for (const { given, operations } of results) expect(operations).toBe(given);
      });

      it('warns once per command, though Rush creates operations again in watch mode', async () => {
        const { warnings, results } = await startCommands(
          OPTIONS,
          '5.182.1',
          [RUSH_BUILD, RUSH_TEST, RUSH_TEST],
          { name, calls: 3 },
        );
        expect(warnings).toEqual([[], [OFF_BY_VERSION], [OFF_BY_VERSION]]);
        expect(results).toHaveLength(9);
      });
    },
  );

  it('warns on every phased command when the command has no create-operations hook', async () => {
    const { warnings } = await startCommands(OPTIONS, '5.182.1', [RUSH_BUILD], { name: 'none' });
    expect(warnings).toEqual([[OFF_BY_VERSION]]);
  });

  it('stays quiet when the priority table is empty, as it does when on', async () => {
    const options = { supportedRushVersions: [VERSION] };
    const { warnings } = await startCommands(options, '5.182.1', [RUSH_BUILD, RUSH_TEST]);
    expect(warnings).toEqual([[], []]);
  });

  // An options or setup problem is never deliberate, so `rush build` reports it too.
  describe.each(['createOperationsAsync', 'createOperations', 'none'] as const)(
    '(hook %s)',
    (name) => {
      it.each([
        [
          'the options are not valid',
          { ...OPTIONS, priorities: { '_phase:test': { a: -5 } } },
          '5.182.1',
          /is not valid/,
        ],
        ['there are no options', {}, '5.182.1', /Off: no options/],
        [
          'no Rush version is listed',
          { priorities: OPTIONS.priorities },
          '5.182.1',
          /verified for Rush \(none\)/,
        ],
        ['the Rush version cannot be read', OPTIONS, undefined, /this repo runs \(unknown\)/],
      ])(
        'warns on rush build and rush test when %s',
        async (_problem, options, rushVersion, warning) => {
          const commands = [RUSH_BUILD, RUSH_TEST];
          const { warnings } = await startCommands(options, rushVersion, commands, { name });
          expect(warnings.map((w) => w.length)).toEqual([1, 1]);
          for (const [line] of warnings) expect(line).toMatch(warning);
        },
      );
    },
  );

  it('does nothing and warns on a Rush version it was not verified against', async () => {
    const plugin = new RushOperationPriorityPlugin(OPTIONS);
    const run = await runCommand(plugin, '5.166.0', []);
    const { lines } = expectOff(run);
    expect(lines.warning[0]).toMatch(/Off: verified for Rush 5\.181\.0, this repo runs 5\.166\.0/);
    expect(lines.warning[0]).toContain('rush-operation-priority-plugin.json');
  });

  it('is off when it cannot read the Rush version', async () => {
    const plugin = new RushOperationPriorityPlugin(OPTIONS);
    const { lines } = expectOff(await runCommand(plugin, undefined, []));
    expect(lines.warning[0]).toMatch(/this repo runs \(unknown\)/);
  });

  it('is off when no Rush version is listed', async () => {
    const plugin = new RushOperationPriorityPlugin({ priorities: OPTIONS.priorities });
    const { lines } = expectOff(await runCommand(plugin, VERSION, []));
    expect(lines.warning[0]).toMatch(/verified for Rush \(none\)/);
  });

  // Failure class: a repo registers the plugin before it commits the options file. Rush passes
  // {} (the manifest has no optionsSchema), and the plugin must stay off without failing Rush.
  it.each([
    ['no options at all', undefined],
    ['the {} Rush passes for a missing file', {}],
  ])('is off, with a warning that names the file, given %s', async (_name, options) => {
    const plugin = new RushOperationPriorityPlugin(options);
    const { lines } = expectOff(await runCommand(plugin, VERSION, []));
    expect(lines.warning).toEqual([
      '[operation-priority] Off: no options. Add supportedRushVersions and priorities to ' +
        'common/config/rush-plugins/rush-operation-priority-plugin.json.',
    ]);
  });

  it('is off, and lists the problems, when the options are not valid', async () => {
    const invalid = { supportedRushVersions: [VERSION], priorities: { '_phase:test': { a: -5 } } };
    const plugin = new RushOperationPriorityPlugin(invalid as unknown as OperationPriorityOptions);
    const { lines } = expectOff(await runCommand(plugin, VERSION, []));
    expect(lines.warning[0]).toContain(
      'Off: common/config/rush-plugins/rush-operation-priority-plugin.json is not valid: ' +
        '"priorities._phase:test.a" must be a whole number of seconds, 0 or more.',
    );
  });

  it('prints nothing in apply() when it is on', async () => {
    const { atApply } = await runCommand(new RushOperationPriorityPlugin(OPTIONS), VERSION, []);
    expect(atApply).toEqual({ line: [], warning: [] });
  });

  // Failure class: a repo lists a Rush release older than the operation graph. Rush 5.177.2 and
  // older have no onGraphCreatedAsync, so tapping it threw and the phased command failed.
  it.each([
    ['the command has no onGraphCreatedAsync', undefined, 'onGraphCreatedAsync'],
    [
      'the graph has no configureIteration',
      { hooks: { beforeExecuteIterationAsync: hook() } },
      'configureIteration',
    ],
    [
      'the graph has no beforeExecuteIterationAsync',
      { hooks: { configureIteration: hook() } },
      'beforeExecuteIterationAsync',
    ],
  ])('is off with one warning, and does not throw, when %s', async (_name, graph, missing) => {
    const old = '5.177.2';
    const plugin = new RushOperationPriorityPlugin({ ...OPTIONS, supportedRushVersions: [old] });
    const { lines, runAnyPhasedCommand, rushSession } = session();
    plugin.apply(rushSession, { rushConfigurationJson: { rushVersion: old } });
    expect(lines, 'apply() must print nothing').toEqual({ line: [], warning: [] });
    const onGraphCreatedAsync = hook();
    const command = { hooks: graph ? { onGraphCreatedAsync } : {} };
    await Promise.all(runAnyPhasedCommand.taps.map(({ fn }) => fn(command)));
    await Promise.all(onGraphCreatedAsync.taps.map(({ fn }) => fn(graph, {})));
    expect(lines.warning).toEqual([
      `[operation-priority] Off: Rush ${old} has no ${missing} hook, which this plugin needs. ` +
        'It supports Rush 5.181.0 and later.',
    ]);
    const graphHooks = Object.values(graph?.hooks ?? {}) as Array<{ taps: unknown[] }>;
    expect(graphHooks.flatMap((h) => h.taps)).toEqual([]);
  });

  it('taps both graph hooks after the built-ins, prioritizes, restores weights, logs the order', async () => {
    const records = ['e', 'a', 'd', 'b', 'c', 'z'].map((name) => record(name));
    let weightsAtSort: unknown[] = [];
    const { lines, graph, bail } = await runCommand(
      new RushOperationPriorityPlugin(OPTIONS),
      VERSION,
      records,
      (rs) => {
        weightsAtSort = rs.map((r) => r.weight);
        for (const r of rs) r.criticalPathLength = r.weight as number;
      },
    );
    expect(graph.hooks.configureIteration.taps[0]!.options).toMatchObject({ stage: 1000 });
    expect(graph.hooks.beforeExecuteIterationAsync.taps[0]!.options).toMatchObject({ stage: 1000 });
    expect(bail, 'beforeExecuteIterationAsync must not end the iteration').toBeUndefined();
    expect(weightsAtSort).toEqual([100, 300, 120, 200, 150, 1]);
    expect(records.map((r) => r.weight)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(lines.line).toEqual([
      '[operation-priority] Longest first: a (test), b (test), c (test) and 2 more',
    ]);
    expect(lines.warning).toEqual([]);
  });

  it('leaves an iteration extension alone, since its queue is already sorted', async () => {
    const records = [record('a')];
    const { lines } = await runCommand(
      new RushOperationPriorityPlugin(OPTIONS),
      VERSION,
      records,
      () => {},
      { startedOperations: new Set() },
    );
    expect(records[0]!.weight).toBe(1);
    expect(lines).toEqual({ line: [], warning: [] });
  });

  it('warns when Rush did not order the prioritized operations', async () => {
    const records = [record('a')];
    const { lines } = await runCommand(
      new RushOperationPriorityPlugin(OPTIONS),
      VERSION,
      records,
      (rs) => {
        for (const r of rs) r.criticalPathLength = 1;
      },
    );
    expect(lines.line).toEqual([]);
    expect(lines.warning[0]).toMatch(/did not order 1 prioritized operation\(s\) \(a \(test\)\)/);
    expect(records[0]!.weight).toBe(1);
  });

  it('stays quiet when nothing listed is selected', async () => {
    const plugin = new RushOperationPriorityPlugin(OPTIONS);
    const { lines } = await runCommand(plugin, VERSION, [record('z')]);
    expect(lines).toEqual({ line: [], warning: [] });
  });
});

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function readPackageJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(packageRoot, file), 'utf8')) as Record<
    string,
    unknown
  >;
}

// Failure class: the manifest drifts from the code, or regains an optionsSchema. With a schema,
// Rush refuses every command, `rush install` included, in a repo that has no options file yet,
// because this plugin has no associated commands and loads for all of them (Rush 5.181.0).
describe('published contract', () => {
  const pkg = readPackageJson('package.json') as { name: string; files: string[] };
  const manifest = readPackageJson('rush-plugin-manifest.json') as {
    plugins: Array<Record<string, unknown>>;
  };

  it('declares one plugin, named as the code names it, with no optionsSchema', () => {
    expect(pkg.name).toBe('@butshouldwe/rush-operation-priority-plugin');
    expect(manifest.plugins).toHaveLength(1);
    const [plugin] = manifest.plugins;
    expect(plugin!.pluginName).toBe(new RushOperationPriorityPlugin().pluginName);
    expect(plugin).not.toHaveProperty('optionsSchema');
  });

  it('loads for every phased command: no associated commands and no command-line.json', () => {
    const [plugin] = manifest.plugins;
    expect(plugin).not.toHaveProperty('associatedCommands');
    expect(plugin).not.toHaveProperty('commandLineJsonFilePath');
  });

  it('points its entry point at the published CommonJS build', () => {
    const [plugin] = manifest.plugins;
    expect(plugin!.entryPoint).toBe('dist/index.cjs');
    expect(pkg.files).toContain('dist');
  });
});
