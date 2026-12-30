import { describe, expect, it, vi } from 'vitest';

import RushCacheKeyPlugin, {
  type BuildCacheConfigurationLike,
  type CacheKeyOptions,
  type ExecutionRecordLike,
  type OperationLike,
  type ProjectConfigurationLike,
  type ProjectLike,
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

function operation(packageName: string, phase = 'build'): OperationLike {
  return {
    name: `${packageName} (${phase})`,
    associatedProject: { packageName },
    associatedPhase: { name: `_phase:${phase}` },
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
    readonly projectConfigurations?: ReadonlyMap<ProjectLike, ProjectConfigurationLike> | undefined;
    readonly graphHooks?: readonly string[];
    readonly hasOnGraphCreated?: boolean;
  } = {},
) {
  // `in`, not destructuring defaults: a default would replace an explicit undefined.
  const rushVersion = 'rushVersion' in setup ? setup.rushVersion : VERSION;
  const buildCache = 'buildCache' in setup ? setup.buildCache : CACHE;
  const {
    projectConfigurations,
    graphHooks = ['configureIteration', 'beforeLog'],
    hasOnGraphCreated = true,
  } = setup;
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
    await fn({ hooks: graph }, { buildCacheConfiguration: buildCache, projectConfigurations });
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

type CreateOperationsName = 'createOperationsAsync' | 'createOperations';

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
    // eslint-disable-next-line no-await-in-loop -- waterfall over operations.
    operations = await fn(operations, context);
  }
  return { given, operations };
}

async function startPhasedCommands(
  options: unknown,
  rushVersion: string | undefined,
  commands: ReadonlyArray<readonly string[] | undefined>,
  {
    name = 'createOperationsAsync',
    calls = 1,
  }: { name?: CreateOperationsName | 'none'; calls?: number } = {},
) {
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
  const perCommand: string[][] = [];
  const results: Array<Awaited<ReturnType<typeof createOperations>>> = [];

  for (const phases of commands) {
    const before = warnings.length;
    const hooks: Partial<Record<string, Hook>> = { onGraphCreatedAsync: hook() };
    if (name !== 'none') hooks[name] = hook();
    // eslint-disable-next-line no-await-in-loop -- one command at a time.
    for (const { fn } of runAnyPhasedCommand.taps) await fn({ hooks });
    if (name !== 'none') {
      for (let call = 0; call < calls; call++) {
        // eslint-disable-next-line no-await-in-loop -- sequential watch-mode iterations.
        results.push(await createOperations(hooks, name, phases));
      }
    }
    expect(hooks.onGraphCreatedAsync?.taps, 'off must not tap the graph').toEqual([]);
    perCommand.push(warnings.slice(before));
  }
  expect(printedByApply, 'apply() must print nothing').toEqual([]);
  return { warnings: perCommand, results };
}

describe('RushCacheKeyPlugin', () => {
  it('adds state hash, cache entry ID, and cacheability posture to every operation result, blocked ones too', async () => {
    const opA = operation('a');
    const opBlocked = operation('blocked-by-a');
    const projectConfigurations = new Map<ProjectLike, ProjectConfigurationLike>([
      [opA.associatedProject, { getCacheDisabledReason: () => undefined }],
      // opBlocked's project lacks rush-project.json -> cacheDisabled: true, cacheable: false
    ]);
    const { warnings, configure, log } = await startCommand(ON, { projectConfigurations });
    configure(
      new Map([
        [opA, hashed('aaa')],
        [opBlocked, hashed('bbb')],
      ]),
    );
    const data = entry('a (build)', 'blocked-by-a (build)');
    data.operationResults['blocked-by-a (build)']!.result = 'Blocked';
    log(data);
    expect(data.operationResults).toEqual({
      'a (build)': {
        result: 'Success',
        stateHash: 'aaa',
        cacheEntryId: 'a-_phase:build-aaa',
        cacheable: true,
        cacheDisabled: false,
      },
      'blocked-by-a (build)': {
        result: 'Blocked',
        stateHash: 'bbb',
        cacheEntryId: 'blocked-by-a-_phase:build-bbb',
        cacheable: false,
        cacheDisabled: true,
      },
    });
    expect(warnings).toEqual([]);
  });

  it.each([
    { name: 'clean', reason: undefined, eligibility: { cacheable: true, cacheDisabled: false } },
    {
      name: 'hotlinked',
      reason:
        'Caching has been disabled for this project because it is in a subspace with hotlinked dependencies.',
      eligibility: { cacheable: false, cacheDisabled: true },
    },
  ])(
    'reads the active Rush host helper for $name outputless operations with an empty map',
    async ({ reason, eligibility }) => {
      const op = {
        ...operation('a', 'lint'),
        settings: { operationName: '_phase:lint', outputFolderNames: [] },
      };
      const getCacheDisabledReasonForProject = vi.fn(() => reason);
      vi.stubGlobal('___rush___rushLibModule', {
        RushProjectConfiguration: { getCacheDisabledReasonForProject },
      });
      try {
        const { configure, log, warnings } = await startCommand(
          { supportedRushVersions: ['5.183.0'] },
          { rushVersion: '5.183.0', projectConfigurations: new Map() },
        );
        configure(new Map([[op, hashed('aaa')]]));
        const data = entry('a (lint)');
        log(data);
        expect(getCacheDisabledReasonForProject).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            projectConfiguration: undefined,
            project: op.associatedProject,
            phaseName: '_phase:lint',
            operationSettings: op.settings,
          }),
        );
        expect(data.operationResults['a (lint)']).toEqual({
          result: 'Success',
          stateHash: 'aaa',
          cacheEntryId: 'a-_phase:lint-aaa',
          ...eligibility,
        });
        expect(warnings).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('omits unknown outputless eligibility when the host helper and project configs are unavailable', async () => {
    vi.stubGlobal('___rush___rushLibModule', undefined);
    try {
      const { configure, log } = await startCommand(
        { supportedRushVersions: ['5.183.0'] },
        { rushVersion: '5.183.0', projectConfigurations: new Map() },
      );
      const op = {
        ...operation('a', 'lint'),
        settings: { operationName: '_phase:lint', outputFolderNames: [] },
      };
      configure(new Map([[op, hashed('aaa')]]));
      const data = entry('a (lint)');
      log(data);
      expect(data.operationResults['a (lint)']).toEqual({
        result: 'Success',
        stateHash: 'aaa',
        cacheEntryId: 'a-_phase:lint-aaa',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('adds only the state hash when the command runs without the build cache', async () => {
    const { configure, log } = await startCommand(ON, { buildCache: undefined });
    configure(new Map([[operation('a'), hashed('aaa')]]));
    const data = entry('a (build)');
    log(data);
    expect(data.operationResults['a (build)']).toEqual({ result: 'Success', stateHash: 'aaa' });
  });

  it('annotates only configured phases without warning about skipped phases', async () => {
    const { warnings, configure, log } = await startCommand({
      supportedRushVersions: [VERSION],
      phases: ['_phase:test'],
    });
    configure(
      new Map([
        [operation('a', 'build'), hashed('aaa')],
        [operation('a', 'test'), hashed('bbb')],
      ]),
    );
    const data = entry('a (build)', 'a (test)');
    log(data);
    expect(data.operationResults).toEqual({
      'a (build)': { result: 'Success' },
      'a (test)': {
        result: 'Success',
        stateHash: 'bbb',
        cacheEntryId: 'a-_phase:test-bbb',
        cacheable: true,
        cacheDisabled: false,
      },
    });
    expect(warnings).toEqual([]);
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
    const OFF_BY_VERSION =
      '[cache-key] Off: verified for Rush 5.181.0, this repo runs 5.182.1. Run this ' +
      "plugin's contract tests against the new version, then add it to supportedRushVersions in " +
      'common/config/rush-plugins/rush-cache-key-plugin.json.';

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

    // Parity with rush-operation-priority-plugin: when `phases` scopes the plugin and it is off
    // deliberately because the Rush version is not listed, only commands running one of those
    // phases warn, once per command even across watch-mode create-operations calls.
    describe.each<CreateOperationsName>(['createOperationsAsync', 'createOperations'])(
      'off only because the Rush version is not listed, scoped by phases (hook %s)',
      (name) => {
        const scopedOptions: CacheKeyOptions = {
          supportedRushVersions: ['5.181.0'],
          phases: ['_phase:test'],
        };

        it.each([
          ['rush build', ['_phase:build'], []],
          ['rush test', ['_phase:build', '_phase:test'], [OFF_BY_VERSION]],
          ['a command without phaseSelection', undefined, [OFF_BY_VERSION]],
        ])('%s', async (_cmd, phases, expected) => {
          const { warnings, results } = await startPhasedCommands(
            scopedOptions,
            '5.182.1',
            [phases],
            {
              name,
            },
          );
          expect(warnings).toEqual([expected]);
          for (const { given, operations } of results) expect(operations).toBe(given);
        });

        it('warns once per command across repeated watch-mode createOperations calls', async () => {
          const { warnings, results } = await startPhasedCommands(
            scopedOptions,
            '5.182.1',
            [['_phase:build'], ['_phase:build', '_phase:test'], ['_phase:build', '_phase:test']],
            { name, calls: 3 },
          );
          expect(warnings).toEqual([[], [OFF_BY_VERSION], [OFF_BY_VERSION]]);
          expect(results).toHaveLength(9);
        });
      },
    );

    it('warns on every phased command when scoped by phases if the command has no create-operations hook', async () => {
      const { warnings } = await startPhasedCommands(
        { supportedRushVersions: ['5.181.0'], phases: ['_phase:test'] },
        '5.182.1',
        [['_phase:build']],
        { name: 'none' },
      );
      expect(warnings).toEqual([[OFF_BY_VERSION]]);
    });
  });
});
