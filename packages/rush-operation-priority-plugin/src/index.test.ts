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

/**
 * Drives the plugin the way Rush does: runAnyPhasedCommand, onGraphCreatedAsync, then one
 * iteration of configureIteration, the queue sort (`sort`), and beforeExecuteIterationAsync.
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
  const command = { hooks: { onGraphCreatedAsync: hook() } };
  const graph = { hooks: { configureIteration: hook(), beforeExecuteIterationAsync: hook() } };
  await Promise.all(runAnyPhasedCommand.taps.map(({ fn }) => fn(command)));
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

describe('RushOperationPriorityPlugin', () => {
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
