/**
 * Contract tests against the rush-lib this repo runs: the copy the checked-in installer
 * (`common/scripts/install-run-rush.js`) places under `common/temp/install-run`.
 *
 * Failure class: a Rush upgrade silently changes the scheduler, so the plugin stops ordering
 * anything (or starts taking concurrency slots) while every unit test still passes. The plugin
 * depends on five facts, and each test below pins one:
 *   1. the queue's priority (criticalPathLength) is computed from each record's `weight` when the
 *      queue is built, and a consumer's length is added to its dependencies;
 *   2. an execution record copies its weight from the operation when it is created, capped at the
 *      parallelism, so the plugin raises the record and not the operation;
 *   3. the graph calls `configureIteration` with the execution records before it builds the queue;
 *   4. the queue is built before `beforeExecuteIterationAsync` runs, so restoring weights there
 *      does not re-sort it;
 *   5. a phased command calls `runAnyPhasedCommand` before it creates its operations, and hands
 *      the create-operations hook the phases it selected, which is how the plugin, when off
 *      because the Rush version is not listed, tells `rush build` from `rush test`.
 *
 * The rush-lib under test lives outside this package, so `_phase:test` has the build cache
 * disabled (config/rush-project.json): a cached pass would hide a changed rushVersion.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { compareOrdinal } from './order.js';
import { applyPriorities, restoreWeights, type ExecutionRecordLike } from './priority.js';

const require = createRequire(import.meta.url);

function findRushLib(): { rushVersion: string; rushLib: string } {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(dir, 'rush.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('no rush.json above this package');
    dir = parent;
  }
  const rushJson = fs.readFileSync(path.join(dir, 'rush.json'), 'utf8');
  const rushVersion = /"rushVersion"\s*:\s*"([^"]+)"/.exec(rushJson)?.[1];
  if (!rushVersion) throw new Error('rush.json has no rushVersion');
  const rushLib = path.join(
    dir,
    'common/temp/install-run',
    `@microsoft+rush@${rushVersion}`,
    'node_modules/@microsoft/rush-lib',
  );
  return { rushVersion, rushLib };
}

// An unrun check is not a pass: a missing rush-lib fails here instead of skipping.
const { rushVersion, rushLib } = findRushLib();
const operationsDir = path.join(rushLib, 'lib-commonjs/logic/operations');

/** rush-lib ships its code as webpack bundles; lib-commonjs only re-exports from them. */
function bundleSource(): string {
  const dist = path.join(rushLib, 'dist');
  return fs
    .readdirSync(dist)
    .filter((file) => file.endsWith('.js'))
    .map((file) => fs.readFileSync(path.join(dist, file), 'utf8'))
    .join('\n');
}

/** The body of the first method or function in `source` whose declaration matches `declaration`. */
function bodyOf(source: string, declaration: RegExp): string {
  const start = source.search(declaration);
  expect(start, `${declaration} is still in rush-lib`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  return source.slice(start);
}

interface QueueRecord extends ExecutionRecordLike {
  name: string;
  status: unknown;
  consumers: Set<QueueRecord>;
  dependencies: Set<QueueRecord>;
}
interface Queue extends AsyncIterable<QueueRecord> {
  complete(record: QueueRecord): void;
}

const isAppTest = (rec: QueueRecord) =>
  rec.associatedPhase?.name === '_phase:test' && rec.associatedProject?.packageName === 'app-web';

async function dispatchOrder(queue: Queue, success: unknown): Promise<string[]> {
  const dispatched: string[] = [];
  for await (const rec of queue) {
    dispatched.push(rec.name);
    rec.status = success;
    queue.complete(rec);
  }
  return dispatched;
}

describe(`rush-lib ${rushVersion} scheduling contract`, () => {
  it('is installed by the checked-in installer', () => {
    expect(
      fs.existsSync(rushLib),
      `run node common/scripts/install-run-rush.js once so ${rushLib} exists`,
    ).toBe(true);
  });

  /**
   * Builds Rush-shaped execution records (one build and one test per package, the test waiting on
   * its build) and Rush's real queue over them. `beforeQueue` runs where `configureIteration`
   * does: after the records exist and before the queue is built.
   */
  function rushShapedQueue<T>(packages: string[], beforeQueue: (records: QueueRecord[]) => T) {
    const { AsyncOperationQueue } = require(path.join(operationsDir, 'AsyncOperationQueue.js'));
    const { OperationStatus } = require(path.join(operationsDir, 'OperationStatus.js'));
    const records: QueueRecord[] = [];
    for (const packageName of packages) {
      const shared = { associatedProject: { packageName }, runner: {}, enabled: true, weight: 1 };
      const build: QueueRecord = {
        ...shared,
        name: `${packageName} (build)`,
        associatedPhase: { name: '_phase:build' },
        status: OperationStatus.Ready,
        consumers: new Set(),
        dependencies: new Set(),
        criticalPathLength: undefined,
      };
      const test: QueueRecord = {
        ...shared,
        name: `${packageName} (test)`,
        associatedPhase: { name: '_phase:test' },
        status: OperationStatus.Waiting,
        consumers: new Set(),
        dependencies: new Set([build]),
        criticalPathLength: undefined,
      };
      build.consumers.add(test);
      records.push(build, test);
    }
    // The graph creates records in name order.
    records.sort((a, b) => compareOrdinal(a.name, b.name));
    const applied = beforeQueue(records);
    // OperationGraph's prioritySort, asserted to be unchanged in a later test.
    const queue: Queue = new AsyncOperationQueue(
      records,
      (a: QueueRecord, b: QueueRecord) => a.criticalPathLength! - b.criticalPathLength!,
    );
    return { queue, records, applied, success: OperationStatus.Success as unknown };
  }

  // Names that sort after app-web win Rush's ties, so they would start first without the plugin.
  const PACKAGES = ['aaa-lib', 'app-web', 'tools-cli', 'web-api'];

  it('dispatches a prioritized test and its build first, then restores weights', async () => {
    const { queue, records, applied, success } = rushShapedQueue(PACKAGES, (rs) =>
      applyPriorities(rs, { '_phase:test': { 'app-web': 191 } }),
    );
    expect(restoreWeights(applied)).toEqual({ ordered: ['app-web (test)'], unordered: [] });
    expect(new Set(records.map((rec) => rec.weight)), 'concurrency weights are back to 1').toEqual(
      new Set([1]),
    );
    const dispatched = await dispatchOrder(queue, success);
    expect(dispatched.slice(0, 2), dispatched.join(', ')).toEqual([
      'app-web (build)',
      'app-web (test)',
    ]);
  });

  it("carries a test's priority to the build it waits for, so only the test is raised", async () => {
    const { queue, records, success } = rushShapedQueue(PACKAGES, (rs) => {
      for (const rec of rs) if (isAppTest(rec)) rec.weight = 191;
    });
    const build = records.find((rec) => rec.name === 'app-web (build)');
    expect(
      build?.criticalPathLength,
      "rush-lib no longer adds a consumer's critical path length to its dependencies; " +
        'raise them in applyPriorities again',
    ).toBe(192);
    const dispatched = await dispatchOrder(queue, success);
    expect(dispatched[0], dispatched.join(', ')).toBe('app-web (build)');
  });

  it('copies the weight onto the execution record when it is created, capped', () => {
    const constructor = bodyOf(
      bundleSource(),
      /class OperationExecutionRecord\b[^{]*\{[\s\S]*?constructor\(/,
    );
    expect(
      constructor,
      'the record no longer takes its weight from the operation; check what the queue sorts on',
    ).toMatch(
      /this\.weight = runner\.isNoOp \? 0 : \(0, ?[\w$]+\.coerceParallelism\)\(operation\.weight, context\.maxParallelism\)/,
    );
  });

  it('calls configureIteration with the execution records, before it builds the queue', () => {
    const source = bundleSource();
    expect(
      source.search(/hooks\.configureIteration\.call\(executionRecords,/),
      'the graph still passes its execution records to configureIteration',
    ).toBeGreaterThan(0);
    const execute = bodyOf(source, /async #executeInnerAsync\(/);
    const queueBuilt = execute.search(
      /new [\w$.]*AsyncOperationQueue\(executionRecords\.values\(\), prioritySort/,
    );
    const beforeHook = execute.indexOf('hooks.beforeExecuteIterationAsync.promise(');
    expect(queueBuilt, 'the iteration builds its queue from the execution records').toBeGreaterThan(
      0,
    );
    expect(beforeHook, 'beforeExecuteIterationAsync runs after the queue is built').toBeGreaterThan(
      queueBuilt,
    );
    expect(
      execute.slice(queueBuilt, beforeHook),
      'nothing is dispatched before beforeExecuteIterationAsync',
    ).not.toMatch(/assignOperations|executeOperation/);
  });

  it('calls runAnyPhasedCommand, then creates operations with the selected phases', () => {
    const source = bundleSource();
    const runAny = source.indexOf('runAnyPhasedCommand.promise(this)');
    expect(runAny, 'a phased command still calls runAnyPhasedCommand').toBeGreaterThan(0);
    // createOperationsAsync from Rush 5.178.1, createOperations before it.
    const create = /hooks\.createOperations(?:Async)?\.promise\(new Set\(\), ([\w$]+)\)/.exec(
      source.slice(runAny),
    );
    expect(create, 'it then creates its operations through the hook').not.toBeNull();
    const [, contextName = ''] = create ?? [];
    const declared = new RegExp(`const ${contextName.replaceAll('$', '\\$')} = \\{`);
    const context = bodyOf(source.slice(runAny, runAny + (create?.index ?? 0)), declared);
    expect(context, 'the context it passes names the selected phases').toMatch(
      /\bphaseSelection: /,
    );
  });

  it('still sorts the queue by critical path length', () => {
    expect(bundleSource()).toMatch(
      /const prioritySort = \(a, b\) => \{\s*return a\.criticalPathLength - b\.criticalPathLength;/,
    );
  });
});
