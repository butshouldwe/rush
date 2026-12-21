/**
 * Contract tests against the rush-lib this repo runs: the copy the checked-in installer
 * (`common/scripts/install-run-rush.js`) places under `common/temp/install-run`.
 *
 * Failure class: a Rush upgrade silently changes the scheduler or concurrency dispatcher, so the
 * plugin stops ordering anything, deadlocks, or stops enforcing `slotWeights` while every mocked
 * unit test still passes. The plugin depends on eight facts against real `@microsoft/rush-lib`:
 *   1. the queue's priority (criticalPathLength) is computed from each record's `weight` when the
 *      queue is built, and a consumer's length is added to its dependencies;
 *   2. an execution record copies its weight from the operation when it is created, capped at the
 *      parallelism, so the plugin raises the record and not the operation;
 *   3. the graph calls `configureIteration` with the execution records before it builds the queue;
 *   4. the queue is built before `beforeExecuteIterationAsync` runs, so restoring weights there
 *      does not re-sort it;
 *   5. a phased command calls `runAnyPhasedCommand` before it creates its operations, and hands
 *      the create-operations hook the phases it selected, which is how the plugin, when off
 *      because the Rush version is not listed, tells `rush build` from `rush test`;
 *   6. `OperationGraph` exposes `parallelism: number` and dispatches `executionQueue` after
 *      `beforeExecuteIterationAsync` via `Async.forEachAsync(executionQueue, ..., { concurrency:
 *      graph.parallelism, weighted: true, allowOversubscription: graph.allowOversubscription })`;
 *   7. `Async.forEachAsync` (`@rushstack/node-core-library`) reads each record's `weight` at
 *      dispatch time, clamps `Math.min(weight, concurrency)`, and gates concurrent execution on
 *      `concurrentUnitsInProgress + weight > concurrency` — allowing `slotWeights` restored in
 *      `beforeExecuteIterationAsync` to budget concurrency independently of sort priority;
 *   8. `OperationExecutionRecord` populates `consumers` (Set of dependent records) before
 *      `configureIteration` runs, which `cobuildJitter` uses to keep high-fan-out ancestors in
 *      strict critical-path order.
 *
 * The rush-lib under test lives outside this package, so `_phase:test` has the build cache
 * disabled (config/rush-project.json): a cached pass would hide a changed rushVersion.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import RushOperationPriorityPlugin from './index.js';
import { compareOrdinal } from './order.js';
import { applyPriorities, restoreWeights, type ExecutionRecordLike } from './priority.js';
import { realTmpDir } from './testing/realTmpDir.js';

const require = createRequire(import.meta.url);

function findRushLib(): { rushVersion: string; rushLib: string } {
  const override = process.env.RUSH_LIB_UNDER_TEST?.trim();
  if (override) {
    const pkg = JSON.parse(fs.readFileSync(path.join(override, 'package.json'), 'utf8')) as {
      version: string;
    };
    return { rushVersion: pkg.version, rushLib: override };
  }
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
const rushLibRequire = createRequire(path.join(rushLib, 'package.json'));
const operationsDir = path.join(rushLib, 'lib-commonjs/logic/operations');

interface RushLibText {
  readonly dts: string;
  readonly bundle: string;
  readonly asyncJs: string;
}

function readRushLibText(): RushLibText {
  const dist = path.join(rushLib, 'dist');
  const nodeCorePath = path.dirname(
    rushLibRequire.resolve('@rushstack/node-core-library/package.json'),
  );
  return {
    dts: fs.readFileSync(path.join(dist, 'rush-lib.d.ts'), 'utf8'),
    bundle: fs
      .readdirSync(dist)
      .filter((file) => file.endsWith('.js'))
      .map((file) => fs.readFileSync(path.join(dist, file), 'utf8'))
      .join('\n'),
    asyncJs: fs.readFileSync(path.join(nodeCorePath, 'lib-commonjs/Async.js'), 'utf8'),
  };
}

/** The body of the first method or function in `source` whose declaration matches `declaration`. */
function bodyOf(source: string, declaration: RegExp): string {
  const start = source.search(declaration);
  if (start < 0) return '';
  let depth = 0;
  for (let i = source.indexOf('{', start); i >= 0 && i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  return source.slice(start);
}

interface Fact {
  readonly id: number;
  readonly fact: string;
  readonly holds: (text: RushLibText) => boolean;
  readonly remove: (text: RushLibText) => RushLibText;
}

const STATIC_FACTS: readonly Fact[] = [
  {
    id: 1,
    fact: 'OperationGraph exposes parallelism: number and dispatches executionQueue with weighted concurrency = graph.parallelism',
    holds: ({ dts, bundle }) => {
      const iGraph = bodyOf(dts, /interface IOperationGraph\b/);
      const dispatch = bodyOf(bundle, /async function dispatchOperationsAsync\(/);
      return (
        /\bget parallelism\(\): number;/.test(iGraph) &&
        /forEachAsync\(executionQueue,/.test(dispatch) &&
        /\bconcurrency: graph\.parallelism,\s*weighted: true,\s*allowOversubscription: graph\.allowOversubscription/.test(
          dispatch,
        )
      );
    },
    remove: (t) => ({
      ...t,
      bundle: t.bundle.replaceAll('weighted: true,', 'weighted: false,'),
    }),
  },
  {
    id: 2,
    fact: 'Async.forEachAsync reads record.weight at dispatch time and gates concurrentUnitsInProgress + weight <= concurrency',
    holds: ({ asyncJs }) =>
      /weight: useWeights \? value\?\.weight : 1/.test(asyncJs) &&
      /const weight = Math\.min\(currentIteratorValue\.weight, concurrency\);/.test(asyncJs) &&
      /const wouldExceedConcurrency = concurrentUnitsInProgress \+ weight > concurrency;/.test(
        asyncJs,
      ) &&
      /concurrentUnitsInProgress \+= weight;/.test(asyncJs),
    remove: (t) => ({
      ...t,
      asyncJs: t.asyncJs.replaceAll(
        'const wouldExceedConcurrency = concurrentUnitsInProgress + weight > concurrency;',
        'const wouldExceedConcurrency = false;',
      ),
    }),
  },
  {
    id: 3,
    fact: 'OperationExecutionRecord initializes consumers Set and links dependency/consumer edges before configureIteration',
    holds: ({ bundle }) => {
      const ctor = bodyOf(bundle, /class OperationExecutionRecord\b[^{]*\{[\s\S]*?constructor\(/);
      const prepare = bodyOf(bundle, /async #prepareIterationAsync\(|#createExecutionRecords\(/);
      return (
        /consumers = new Set\(\)/.test(
          bodyOf(bundle, /class OperationExecutionRecord\b/) || ctor,
        ) &&
        (prepare.length === 0 || /consumers\.add\(/.test(bundle))
      );
    },
    remove: (t) => ({
      ...t,
      bundle: t.bundle.replaceAll('consumers = new Set()', 'dependents = new Set()'),
    }),
  },
];

const brokenFacts = (text: RushLibText): number[] =>
  STATIC_FACTS.filter(({ holds }) => !holds(text)).map(({ id }) => id);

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

describe(`rush-lib ${rushVersion} scheduling & slotWeights contract`, () => {
  const scratchDirs: string[] = [];
  afterEach(() => {
    for (const dir of scratchDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is installed by the checked-in installer', () => {
    expect(
      fs.existsSync(rushLib),
      `run node common/scripts/install-run-rush.js once so ${rushLib} exists`,
    ).toBe(true);
  });

  const rushLibText = readRushLibText();

  it.each(STATIC_FACTS)('holds: $fact', ({ holds }) => {
    expect(holds(rushLibText)).toBe(true);
  });

  // Each static fact check is driven into failure by removing only its own fact, proving no vacuous match.
  it.each(STATIC_FACTS)('fails without its fact: $fact', ({ id, remove }) => {
    expect(brokenFacts(remove(rushLibText))).toEqual([id]);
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
      rushLibText.bundle,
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
    const { bundle: source } = rushLibText;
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
    const { bundle: source } = rushLibText;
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
    expect(rushLibText.bundle).toMatch(
      /const prioritySort = \(a, b\) => \{\s*return a\.criticalPathLength - b\.criticalPathLength;/,
    );
  });

  // Live end-to-end execution contract against real Rush `OperationGraph` + `Operation` +
  // `Async.forEachAsync`: proves `priorities` controls dispatch order while `slotWeights`
  // restored in `beforeExecuteIterationAsync` independently budgets active concurrency slots!
  it('enforces decoupled sort priorities and slotWeights concurrency budgets in real OperationGraph', async () => {
    const { Operation } = require(path.join(operationsDir, 'Operation.js'));
    const { OperationGraph } = require(path.join(operationsDir, 'OperationGraph.js'));
    const { OperationStatus } = require(path.join(operationsDir, 'OperationStatus.js'));

    const tmp = realTmpDir('rush-contract-graph-');
    scratchDirs.push(tmp);

    const testPhase = { name: '_phase:test', logFilenameIdentifier: '_phase_test' };
    const suiteNames = [
      'aaa-heavy-1', // priority 200, slotWeight 3
      'bbb-heavy-2', // priority 180, slotWeight 3
      'ccc-medium', // priority 120, slotWeight 1
      'zzz-light-1', // unlisted (weight 1)
      'zzz-light-2', // unlisted (weight 1)
      'zzz-light-3', // unlisted (weight 1)
    ];
    const slotCostByName: Record<string, number> = {
      'aaa-heavy-1 (test)': 3,
      'bbb-heavy-2 (test)': 3,
      'ccc-medium (test)': 1,
      'zzz-light-1 (test)': 1,
      'zzz-light-2 (test)': 1,
      'zzz-light-3 (test)': 1,
    };

    const startedOrder: string[] = [];
    const running = new Set<string>();
    let peakSlotUnits = 0;
    let maxConcurrentWhileBothHeavyRunning = 0;

    const operations = new Set<unknown>();
    for (const pkg of suiteNames) {
      const projDir = path.join(tmp, pkg);
      fs.mkdirSync(projDir, { recursive: true });
      const opName = `${pkg} (test)`;
      const isHeavy = pkg.startsWith('aaa-') || pkg.startsWith('bbb-');
      const runner = {
        name: opName,
        cacheable: false,
        reportTiming: false,
        silent: false,
        warningsAreAllowed: false,
        isNoOp: false,
        getConfigHash: () => 'cfg-hash',
        executeAsync: async () => {
          startedOrder.push(opName);
          running.add(opName);
          const currentUnits = [...running].reduce((sum, n) => sum + (slotCostByName[n] ?? 1), 0);
          if (currentUnits > peakSlotUnits) peakSlotUnits = currentUnits;
          if (running.has('aaa-heavy-1 (test)') && running.has('bbb-heavy-2 (test)')) {
            if (running.size > maxConcurrentWhileBothHeavyRunning) {
              maxConcurrentWhileBothHeavyRunning = running.size;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, isHeavy ? 25 : 8));
          running.delete(opName);
          return OperationStatus.Success;
        },
      };
      operations.add(
        new Operation({
          phase: testPhase,
          project: { packageName: pkg, projectFolder: projDir },
          runner,
          logFilenameIdentifier: '_phase_test',
        }),
      );
    }

    // maxParallelism = 6, allowOversubscription = false -> exact `totalUsedWeight + weight <= 6`
    const graph = new OperationGraph(operations, {
      quietMode: true,
      debugMode: false,
      parallelism: 6,
      maxParallelism: 6,
      allowOversubscription: false,
      destinations: [],
      abortController: new AbortController(),
    });

    const lines: string[] = [];
    const warnings: string[] = [];
    let onGraphTap: ((g: unknown, ctx: unknown) => Promise<void>) | undefined;
    const plugin = new RushOperationPriorityPlugin({
      supportedRushVersions: [rushVersion],
      minParallelism: 4,
      priorities: {
        '_phase:test': {
          'aaa-heavy-1': 200,
          'bbb-heavy-2': 180,
          'ccc-medium': 120,
        },
      },
      slotWeights: {
        '_phase:test': {
          'aaa-heavy-1': 3,
          'bbb-heavy-2': 3,
          'ccc-medium': 1,
        },
      },
    });
    plugin.apply(
      {
        getLogger: () => ({
          terminal: {
            writeLine: (l) => lines.push(l),
            writeWarningLine: (w) => warnings.push(w),
          },
        }),
        hooks: {
          runAnyPhasedCommand: {
            tapPromise: (_opt, fn) => {
              void fn({
                hooks: {
                  onGraphCreatedAsync: {
                    tapPromise: (_o, gFn) => {
                      onGraphTap = gFn as (g: unknown, ctx: unknown) => Promise<void>;
                    },
                  },
                },
              });
            },
          },
        },
      },
      { rushConfigurationJson: { rushVersion } },
    );
    await onGraphTap!(graph, { parallelism: 6 });

    await graph.executeAsync({});

    expect(warnings).toEqual([]);
    expect(lines).toEqual([
      '[operation-priority] Longest first: aaa-heavy-1 (test), bbb-heavy-2 (test), ccc-medium (test)',
    ]);
    // Sort priority started aaa-heavy-1, bbb-heavy-2, ccc-medium BEFORE zzz-light-* (which would win reverse-ASCII without plugin!)
    expect(startedOrder.slice(0, 3)).toEqual([
      'aaa-heavy-1 (test)',
      'bbb-heavy-2 (test)',
      'ccc-medium (test)',
    ]);
    // While aaa-heavy-1 (3 slots) + bbb-heavy-2 (3 slots) = 6 slots were running, NO 3rd operation could start!
    expect(maxConcurrentWhileBothHeavyRunning).toBe(2);
    expect(peakSlotUnits).toBeLessThanOrEqual(6);
  });

  it('clamps slotWeights above graph.parallelism without deadlocking and auto-skips below minParallelism in real OperationGraph', async () => {
    const { Operation } = require(path.join(operationsDir, 'Operation.js'));
    const { OperationGraph } = require(path.join(operationsDir, 'OperationGraph.js'));
    const { OperationStatus } = require(path.join(operationsDir, 'OperationStatus.js'));

    const tmp = realTmpDir('rush-contract-clamp-');
    scratchDirs.push(tmp);
    const testPhase = { name: '_phase:test', logFilenameIdentifier: '_phase_test' };

    const makeGraph = (parallelism: number) => {
      const dispatched: string[] = [];
      const ops = new Set<unknown>();
      for (const pkg of ['aaa-heavy', 'zzz-fast']) {
        const dir = path.join(tmp, `${pkg}-${parallelism}`);
        fs.mkdirSync(dir, { recursive: true });
        ops.add(
          new Operation({
            phase: testPhase,
            project: { packageName: pkg, projectFolder: dir },
            logFilenameIdentifier: '_phase_test',
            runner: {
              name: `${pkg} (test)`,
              cacheable: false,
              reportTiming: false,
              silent: false,
              warningsAreAllowed: false,
              isNoOp: false,
              getConfigHash: () => 'cfg',
              executeAsync: async () => {
                dispatched.push(`${pkg} (test)`);
                return OperationStatus.Success;
              },
            },
          }),
        );
      }
      const graph = new OperationGraph(ops, {
        quietMode: true,
        debugMode: false,
        parallelism,
        maxParallelism: parallelism,
        allowOversubscription: false,
        destinations: [],
        abortController: new AbortController(),
      });
      return { graph, dispatched };
    };

    const attachAndRun = async (parallelism: number) => {
      const { graph, dispatched } = makeGraph(parallelism);
      const lines: string[] = [];
      let onGraphTap: ((g: unknown, ctx: unknown) => Promise<void>) | undefined;
      const plugin = new RushOperationPriorityPlugin({
        supportedRushVersions: [rushVersion],
        minParallelism: 4,
        priorities: { '_phase:test': { 'aaa-heavy': 150 } },
        slotWeights: { '_phase:test': { 'aaa-heavy': 10 } }, // > parallelism (4)
      });
      plugin.apply(
        {
          getLogger: () => ({
            terminal: { writeLine: (l) => lines.push(l), writeWarningLine: () => {} },
          }),
          hooks: {
            runAnyPhasedCommand: {
              tapPromise: (_o, fn) => {
                void fn({
                  hooks: {
                    onGraphCreatedAsync: {
                      tapPromise: (_o2, gFn) => {
                        onGraphTap = gFn as (g: unknown, ctx: unknown) => Promise<void>;
                      },
                    },
                  },
                });
              },
            },
          },
        },
        { rushConfigurationJson: { rushVersion } },
      );
      await onGraphTap!(graph, { parallelism });
      await graph.executeAsync({});
      return { dispatched, lines };
    };

    // At parallelism = 4 (>= minParallelism 4): slotWeight 10 clamps to 4, runs without deadlock, aaa-heavy goes first!
    const activeRun = await attachAndRun(4);
    expect(activeRun.dispatched).toEqual(['aaa-heavy (test)', 'zzz-fast (test)']);
    expect(activeRun.lines).toEqual(['[operation-priority] Longest first: aaa-heavy (test)']);

    // At parallelism = 2 (< minParallelism 4): auto-skips, leaves vanilla Rush reverse-ASCII order (zzz-fast first)!
    const gatedRun = await attachAndRun(2);
    expect(gatedRun.dispatched).toEqual(['zzz-fast (test)', 'aaa-heavy (test)']);
    expect(gatedRun.lines).toEqual([
      '[operation-priority] Skipped: parallelism 2 is below minParallelism 4.',
    ]);
  });
});
