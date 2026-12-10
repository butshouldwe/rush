import { describe, expect, it } from 'vitest';

import OperationPriorityRushPlugin, {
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
  plugin: OperationPriorityRushPlugin,
  rushVersion: string | undefined,
  records: ExecutionRecordLike[],
  sort: (records: ExecutionRecordLike[]) => void = () => {},
  iterationOptions: object = {},
) {
  const { lines, runAnyPhasedCommand, rushSession } = session();
  plugin.apply(rushSession, {
    rushConfigurationJson: rushVersion === undefined ? undefined : { rushVersion },
  });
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
  return { lines, runAnyPhasedCommand, graph, bail };
}

describe('OperationPriorityRushPlugin', () => {
  it('does nothing and warns on a Rush version it was not verified against', async () => {
    const plugin = new OperationPriorityRushPlugin(OPTIONS);
    const { lines, runAnyPhasedCommand } = await runCommand(plugin, '5.166.0', []);
    expect(runAnyPhasedCommand.taps).toHaveLength(0);
    expect(lines.warning[0]).toMatch(/Off: verified for Rush 5\.181\.0, this repo runs 5\.166\.0/);
    expect(lines.warning[0]).toContain('operation-priority-rush-plugin.json');
  });

  it('is off when it cannot read the Rush version', async () => {
    const plugin = new OperationPriorityRushPlugin(OPTIONS);
    const { lines, runAnyPhasedCommand } = await runCommand(plugin, undefined, []);
    expect(runAnyPhasedCommand.taps).toHaveLength(0);
    expect(lines.warning[0]).toMatch(/this repo runs \(unknown\)/);
  });

  it('is off when no Rush version is listed', async () => {
    const { lines } = await runCommand(new OperationPriorityRushPlugin(), VERSION, []);
    expect(lines.warning[0]).toMatch(/verified for Rush \(none\)/);
  });

  it('taps both graph hooks after the built-ins, prioritizes, restores weights, logs the order', async () => {
    const records = ['e', 'a', 'd', 'b', 'c', 'z'].map((name) => record(name));
    let weightsAtSort: unknown[] = [];
    const { lines, graph, bail } = await runCommand(
      new OperationPriorityRushPlugin(OPTIONS),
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
      new OperationPriorityRushPlugin(OPTIONS),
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
      new OperationPriorityRushPlugin(OPTIONS),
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
    const plugin = new OperationPriorityRushPlugin(OPTIONS);
    const { lines } = await runCommand(plugin, VERSION, [record('z')]);
    expect(lines).toEqual({ line: [], warning: [] });
  });
});
