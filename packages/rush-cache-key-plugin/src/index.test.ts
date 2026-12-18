import { describe, expect, it } from 'vitest';

import RushCacheKeyPlugin, {
  type BuildCacheConfigurationLike,
  type CacheKeyOptions,
  type ExecutionRecordLike,
  type OperationLike,
  type RushSessionLike,
} from './index.js';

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
type Hook = ReturnType<typeof hook>;

const VERSION = '5.182.1';
const ON: CacheKeyOptions = { supportedRushVersions: [VERSION] };

function operation(packageName: string): OperationLike {
  return {
    name: `${packageName} (build)`,
    associatedProject: { packageName },
    associatedPhase: { name: '_phase:build' },
  };
}
const hashed = (stateHash: string): ExecutionRecordLike => ({ getStateHash: () => stateHash });
const noGit: ExecutionRecordLike = {
  getStateHash: () => {
    throw new Error('Git is not available');
  },
};
const CACHE: BuildCacheConfigurationLike = {
  buildCacheEnabled: true,
  getCacheEntryId: ({ projectName, phaseName, projectStateHash }) =>
    `${projectName}-${phaseName}-${projectStateHash}`,
};

/** A telemetry entry like the one Rush builds: one fresh object per non-silent operation. */
function entry(...names: string[]) {
  return {
    name: 'build',
    operationResults: Object.fromEntries(
      names.map((name) => [name, { result: 'Success' } as Record<string, unknown>]),
    ),
  };
}

/**
 * Applies the plugin and starts one phased command the way Rush does: runAnyPhasedCommand, then
 * onGraphCreatedAsync with a context. Returns the graph hooks the plugin tapped and what it printed.
 */
async function startCommand(
  options: unknown,
  setup: {
    readonly rushVersion?: string | undefined;
    readonly buildCache?: BuildCacheConfigurationLike | undefined;
    readonly graphHooks?: readonly string[];
    readonly hasOnGraphCreated?: boolean;
  } = {},
) {
  // `in`, not destructuring defaults: a default would replace an explicit undefined.
  const rushVersion = 'rushVersion' in setup ? setup.rushVersion : VERSION;
  const buildCache = 'buildCache' in setup ? setup.buildCache : CACHE;
  const { graphHooks = ['configureIteration', 'beforeLog'], hasOnGraphCreated = true } = setup;
  const warnings: string[] = [];
  const runAnyPhasedCommand = hook();
  const rushSession: RushSessionLike = {
    getLogger: () => ({ terminal: { writeWarningLine: (text) => warnings.push(text) } }),
    hooks: { runAnyPhasedCommand },
  };
  new RushCacheKeyPlugin(options as CacheKeyOptions).apply(rushSession, {
    rushConfigurationJson: rushVersion === undefined ? undefined : { rushVersion },
  });
  const printedByApply = [...warnings];

  const onGraphCreatedAsync = hook();
  const command = { hooks: hasOnGraphCreated ? { onGraphCreatedAsync } : {} };
  // eslint-disable-next-line no-await-in-loop -- Rush runs an async series hook's taps one at a time.
  for (const { fn } of runAnyPhasedCommand.taps) await fn(command);

  const graph: Record<string, Hook> = Object.fromEntries(graphHooks.map((name) => [name, hook()]));
  for (const { fn } of onGraphCreatedAsync.taps) {
    // eslint-disable-next-line no-await-in-loop -- Rush runs an async series hook's taps one at a time.
    await fn({ hooks: graph }, { buildCacheConfiguration: buildCache });
  }

  /** Calls configureIteration's taps as Rush does, with the records of one iteration. */
  const configure = (records: Map<OperationLike, ExecutionRecordLike>, iterationOptions = {}) => {
    for (const { fn } of graph.configureIteration?.taps ?? [])
      fn(records, new Map(), iterationOptions);
  };
  /** Calls beforeLog's taps as Rush does, on the entry it is about to write. */
  const log = (data: object) => {
    for (const { fn } of graph.beforeLog?.taps ?? []) fn(data);
  };
  return { warnings, printedByApply, graph, configure, log, onGraphCreatedAsync };
}

describe('RushCacheKeyPlugin', () => {
  it('adds the state hash and the cache entry ID to every operation result, blocked ones too', async () => {
    const { warnings, configure, log } = await startCommand(ON);
    // configureIteration has every record of the iteration, including those Rush will block.
    configure(
      new Map([
        [operation('a'), hashed('aaa')],
        [operation('blocked-by-a'), hashed('bbb')],
      ]),
    );
    const data = entry('a (build)', 'blocked-by-a (build)');
    data.operationResults['blocked-by-a (build)']!.result = 'Blocked';
    log(data);
    expect(data.operationResults).toEqual({
      'a (build)': { result: 'Success', stateHash: 'aaa', cacheEntryId: 'a-_phase:build-aaa' },
      'blocked-by-a (build)': {
        result: 'Blocked',
        stateHash: 'bbb',
        cacheEntryId: 'blocked-by-a-_phase:build-bbb',
      },
    });
    expect(warnings).toEqual([]);
  });

  it('adds only the state hash when the command runs without the build cache', async () => {
    const { configure, log } = await startCommand(ON, { buildCache: undefined });
    configure(new Map([[operation('a'), hashed('aaa')]]));
    const data = entry('a (build)');
    log(data);
    expect(data.operationResults['a (build)']).toEqual({ result: 'Success', stateHash: 'aaa' });
  });

  it('taps after Rush, under its own name', async () => {
    const { graph, onGraphCreatedAsync } = await startCommand(ON);
    expect(onGraphCreatedAsync.taps.map((t) => t.options)).toEqual(['RushCacheKeyPlugin']);
    for (const name of ['configureIteration', 'beforeLog']) {
      expect(graph[name]?.taps.map((t) => t.options)).toEqual([
        { name: 'RushCacheKeyPlugin', stage: 1000 },
      ]);
    }
  });

  it('starts each iteration afresh, and keeps the records of an iteration Rush extends', async () => {
    const { configure, log } = await startCommand(ON);
    configure(new Map([[operation('a'), hashed('a1')]]));
    configure(new Map([[operation('b'), hashed('b1')]]), { startedOperations: new Set() });
    const first = entry('a (build)', 'b (build)');
    log(first);
    expect(first.operationResults['a (build)']?.stateHash).toBe('a1');
    expect(first.operationResults['b (build)']?.stateHash).toBe('b1');

    // The next iteration (watch mode) knows only its own records.
    configure(new Map([[operation('a'), hashed('a2')]]));
    const second = entry('a (build)');
    log(second);
    expect(second.operationResults['a (build)']?.stateHash).toBe('a2');
  });

  describe('never fails the command', () => {
    it('warns once when state hashes cannot be read, and annotates the rest', async () => {
      const { warnings, configure, log } = await startCommand(ON);
      expect(() =>
        configure(
          new Map([
            [operation('a'), noGit],
            [operation('b'), hashed('bbb')],
          ]),
        ),
      ).not.toThrow();
      const data = entry('a (build)', 'b (build)');
      expect(() => log(data)).not.toThrow();
      expect(data.operationResults['b (build)']?.stateHash).toBe('bbb');
      expect(data.operationResults['a (build)']).toEqual({ result: 'Success' });
      // A second iteration with the same problem does not repeat the warning.
      configure(new Map([[operation('a'), noGit]]));
      log(entry('a (build)'));
      expect(warnings).toEqual([
        '[cache-key] Could not read the state hash of 1 and the cache entry ID of 0 operation(s): ' +
          'Git is not available. Their telemetry records carry no cache key; the rest do.',
      ]);
    });

    it('turns an error inside a tap into a warning instead of throwing', async () => {
      const { warnings, configure, log } = await startCommand(ON);
      const explodingRecords = {
        [Symbol.iterator]: () => {
          throw new Error('records moved');
        },
      } as unknown as Map<OperationLike, ExecutionRecordLike>;
      expect(() => configure(explodingRecords)).not.toThrow();
      const explodingEntry = {
        get operationResults(): never {
          throw new Error('entry moved');
        },
      };
      expect(() => log(explodingEntry)).not.toThrow();
      expect(warnings).toEqual([
        "[cache-key] Reading state hashes failed, so this command's telemetry may carry no cache " +
          'keys: records moved',
      ]);
    });

    it('warns when the entry names an operation configureIteration never saw', async () => {
      const { warnings, configure, log } = await startCommand(ON);
      configure(new Map([[operation('a'), hashed('aaa')]]));
      log(entry('a (build)', 'unseen (build)'));
      expect(warnings).toEqual([
        "[cache-key] 1 operation(s) in Rush 5.182.1's telemetry entry were not in " +
          'configureIteration, so they carry no cache key: the hook order this plugin relies on ' +
          'may have changed.',
      ]);
    });

    it.each([
      ['onGraphCreatedAsync', { hasOnGraphCreated: false }],
      ['configureIteration', { graphHooks: ['beforeLog'] }],
      ['beforeLog', { graphHooks: ['configureIteration'] }],
    ])('turns itself off with a warning when Rush has no %s hook', async (missing, setup) => {
      const { warnings, graph } = await startCommand(ON, setup);
      expect(warnings).toEqual([
        `[cache-key] Off: Rush 5.182.1 has no ${missing} hook, which this plugin needs. ` +
          'It supports Rush 5.181.0 and later.',
      ]);
      for (const name of Object.keys(graph)) expect(graph[name]?.taps).toEqual([]);
    });
  });

  describe('is off, with a warning in phased commands only, when', () => {
    it.each([
      [
        'the Rush version is not listed',
        { supportedRushVersions: ['5.181.0'] },
        "verified for Rush 5.181.0, this repo runs 5.182.1. Run this plugin's contract tests " +
          'against the new version, then add it to supportedRushVersions in ' +
          'common/config/rush-plugins/rush-cache-key-plugin.json.',
      ],
      [
        'the options file is missing',
        {},
        'no supportedRushVersions. List the Rush versions it is verified for in ' +
          'common/config/rush-plugins/rush-cache-key-plugin.json.',
      ],
      [
        'the options file is invalid',
        { supportedRushVersions: '5.182.1', extra: true },
        'common/config/rush-plugins/rush-cache-key-plugin.json is not valid: unknown field ' +
          '"extra"; "supportedRushVersions" must be an array of version strings.',
      ],
    ])('%s', async (_case, options, why) => {
      const { warnings, printedByApply, onGraphCreatedAsync } = await startCommand(options);
      expect(printedByApply, 'rush install and rush list stay quiet').toEqual([]);
      expect(warnings).toEqual([`[cache-key] Off: ${why}`]);
      expect(onGraphCreatedAsync.taps).toEqual([]);
    });

    it('rush.json has no rushVersion', async () => {
      const { warnings } = await startCommand(ON, { rushVersion: undefined });
      expect(warnings).toEqual([
        "[cache-key] Off: verified for Rush 5.182.1, this repo runs (unknown). Run this plugin's " +
          'contract tests against the new version, then add it to supportedRushVersions in ' +
          'common/config/rush-plugins/rush-cache-key-plugin.json.',
      ]);
    });
  });
});
