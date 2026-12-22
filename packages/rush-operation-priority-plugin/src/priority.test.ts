import { describe, expect, it } from 'vitest';

import {
  applyPriorities,
  computeCobuildJitter,
  fnv1a,
  planIterationPriorities,
  restoreWeights,
  type ExecutionRecordLike,
} from './priority.js';

type TestRecord = ExecutionRecordLike & {
  dependencies?: Set<TestRecord>;
  consumers?: Set<TestRecord>;
  operation?: object;
};

/** A Rush-shaped execution record: Rush has already set its weight (0 for a no-op, else capped). */
function record(
  packageName: string,
  phaseName: string,
  extra: Partial<TestRecord> = {},
): TestRecord {
  return {
    name: `${packageName} (${phaseName.replace('_phase:', '')})`,
    associatedProject: { packageName },
    associatedPhase: { name: phaseName },
    runner: {},
    enabled: true,
    weight: 1,
    ...extra,
  };
}

const PRIORITIES = {
  '_phase:test': { 'app-web': 191, '@scope/ui-kit': 157, tiny: 1, zero: 0, fractional: 2.5 },
};

describe('applyPriorities', () => {
  it('raises listed records to their expected duration and remembers the weight Rush gave them', () => {
    const app = record('app-web', '_phase:test');
    const kit = record('@scope/ui-kit', '_phase:test', { weight: 3 });
    const applied = applyPriorities([app, kit], PRIORITIES);
    expect(app.weight).toBe(191);
    expect(kit.weight).toBe(157);
    expect(applied.get(kit)).toEqual({ priority: 157, previousWeight: 3 });
  });

  it('does not cap the priority at the parallelism, as Rush caps operation weights', () => {
    const app = record('app-web', '_phase:test', { weight: 32 });
    applyPriorities([app], PRIORITIES);
    expect(app.weight).toBe(191);
  });

  it('leaves unlisted packages, other phases and records without a project alone', () => {
    const other = record('docs-site', '_phase:test');
    const build = record('app-web', '_phase:build');
    const bare: TestRecord = { weight: 1 };
    expect(applyPriorities([other, build, bare], PRIORITIES).size).toBe(0);
    expect(other.weight).toBe(1);
    expect(build.weight).toBe(1);
  });

  it('leaves dependencies alone: Rush carries the priority to them through the critical path', () => {
    const build = record('app-web', '_phase:build');
    const test = record('app-web', '_phase:test', { dependencies: new Set([build]) });
    const applied = applyPriorities([build, test], PRIORITIES);
    expect(build.weight).toBe(1);
    expect([...applied.keys()]).toEqual([test]);
  });

  it('skips records that will not run: disabled ones and no-op runners', () => {
    const disabled = record('app-web', '_phase:test', { enabled: false });
    const noOp = record('@scope/ui-kit', '_phase:test', { runner: { isNoOp: true }, weight: 0 });
    expect(
      applyPriorities([disabled, noOp], PRIORITIES, {
        slotWeights: { '_phase:test': { 'app-web': 3, '@scope/ui-kit': 3 } },
      }).size,
    ).toBe(0);
    expect(disabled.weight).toBe(1);
    expect(noOp.weight).toBe(0);
  });

  it('skips plan entries without a weight, as Rush passes when it extends a running iteration', () => {
    const planEntry: TestRecord = { operation: {}, enabled: true };
    expect(applyPriorities([planEntry], PRIORITIES).size).toBe(0);
  });

  it('ignores values that would not raise priority or are not whole seconds', () => {
    const records = ['tiny', 'zero', 'fractional'].map((name) => record(name, '_phase:test'));
    const configured = record('app-web', '_phase:test', { weight: 200 });
    expect(applyPriorities([...records, configured], PRIORITIES).size).toBe(0);
    expect([...records, configured].map((r) => r.weight)).toEqual([1, 1, 1, 200]);
  });

  it('copes with missing options', () => {
    expect(applyPriorities([record('app-web', '_phase:test')], undefined).size).toBe(0);
  });
});

describe('restoreWeights & decoupled slotWeights', () => {
  it('restores every prioritized weight and reports Rush-ordered operations longest first', () => {
    const kit = record('@scope/ui-kit', '_phase:test', { weight: 2 });
    const app = record('app-web', '_phase:test');
    const applied = applyPriorities([kit, app], PRIORITIES);
    kit.criticalPathLength = 157;
    app.criticalPathLength = 191;
    expect(restoreWeights(applied)).toEqual({
      ordered: ['app-web (test)', '@scope/ui-kit (test)'],
      unordered: [],
    });
    expect(kit.weight).toBe(2);
    expect(app.weight).toBe(1);
  });

  it('decouples sort priority from concurrency slotWeights and clamps at maxParallelism', () => {
    const app = record('app-web', '_phase:test');
    const kit = record('@scope/ui-kit', '_phase:test');
    const docs = record('docs-site', '_phase:test');
    const slotWeights = {
      '_phase:test': { 'app-web': 3, '@scope/ui-kit': 10, 'docs-site': 2 },
    };
    const applied = applyPriorities([app, kit, docs], PRIORITIES, { slotWeights });

    // During queue sorting: prioritized ops hold their duration in seconds; slot-only op stays 1.
    expect(app.weight).toBe(191);
    expect(kit.weight).toBe(157);
    expect(docs.weight).toBe(1);

    app.criticalPathLength = 191;
    kit.criticalPathLength = 157;
    docs.criticalPathLength = 1;

    // Before execution: slotWeights apply, clamped to maxParallelism = 6, without reporting docs as reordered.
    const result = restoreWeights(applied, { maxParallelism: 6 });
    expect(result).toEqual({
      ordered: ['app-web (test)', '@scope/ui-kit (test)'],
      unordered: [],
    });
    expect(app.weight).toBe(3);
    expect(kit.weight).toBe(6); // Math.min(6, 10)
    expect(docs.weight).toBe(2);
  });

  it('accepts slotWeights passed directly to restoreWeights when applyPriorities ran with 2 args', () => {
    const app = record('app-web', '_phase:test');
    const applied = applyPriorities([app], PRIORITIES);
    app.criticalPathLength = 191;
    restoreWeights(applied, {
      maxParallelism: 8,
      slotWeights: { '_phase:test': { 'app-web': 3 } },
    });
    expect(app.weight).toBe(3);
  });

  it('flags records whose critical path length does not reflect their priority', () => {
    const app = record('app-web', '_phase:test');
    const kit = record('@scope/ui-kit', '_phase:test');
    const applied = applyPriorities([app, kit], PRIORITIES);
    app.criticalPathLength = 1;
    const result = restoreWeights(applied);
    expect(result.unordered).toEqual(['app-web (test)', '@scope/ui-kit (test)']);
    expect(result.ordered).toEqual([]);
    expect(app.weight).toBe(1);
  });

  // Failure class: Rush 5.180.0 and older do not add a consumer's critical path length to its
  // dependencies. The prioritized test's own length reflects its priority, but its build does not
  // start early, so the test does not either. The log must not claim an order Rush did not make.
  it('flags a record whose dependency did not inherit its priority', () => {
    const build = record('app-web', '_phase:build');
    const test = record('app-web', '_phase:test', { dependencies: new Set([build]) });
    const applied = applyPriorities([build, test], PRIORITIES);
    build.criticalPathLength = 1;
    test.criticalPathLength = 191;
    expect(restoreWeights(applied)).toEqual({ ordered: [], unordered: ['app-web (test)'] });
    expect(test.weight).toBe(1);
  });

  it('counts a record as ordered when its dependencies inherited its priority', () => {
    const build = record('app-web', '_phase:build');
    const test = record('app-web', '_phase:test', { dependencies: new Set([build]) });
    const applied = applyPriorities([build, test], PRIORITIES);
    build.criticalPathLength = 192;
    test.criticalPathLength = 191;
    expect(restoreWeights(applied)).toEqual({ ordered: ['app-web (test)'], unordered: [] });
  });

  it('ignores a disabled dependency or one Rush computed no critical path length for', () => {
    const outside = record('app-web', '_phase:build');
    const disabledDep = record('shared-lib', '_phase:build', {
      enabled: false,
      criticalPathLength: 0,
    });
    const test = record('app-web', '_phase:test', {
      dependencies: new Set([outside, disabledDep]),
    });
    const applied = applyPriorities([test], PRIORITIES);
    test.criticalPathLength = 191;
    expect(restoreWeights(applied).ordered).toEqual(['app-web (test)']);
  });

  it('lists operations that tie on priority by name, in code-unit order', () => {
    const alpha = record('alpha', '_phase:test');
    const zeta = record('Zeta', '_phase:test');
    const applied = applyPriorities([alpha, zeta], { '_phase:test': { alpha: 60, Zeta: 60 } });
    alpha.criticalPathLength = 60;
    zeta.criticalPathLength = 60;
    expect(restoreWeights(applied).ordered).toEqual(['Zeta (test)', 'alpha (test)']);
  });

  it('names a record from its project and phase when it has no name', () => {
    const unnamed = record('app-web', '_phase:test', { name: undefined });
    const applied = applyPriorities([unnamed], PRIORITIES);
    unnamed.criticalPathLength = 191;
    expect(restoreWeights(applied).ordered).toEqual(['app-web (test)']);
  });

  it('reports nothing when nothing was prioritized', () => {
    expect(restoreWeights(new Map())).toEqual({ ordered: [], unordered: [] });
  });
});

describe('minParallelism auto-gating', () => {
  it('auto-skips overrides when maxParallelism is below global minParallelism', () => {
    const app = record('app-web', '_phase:test');
    const planned = planIterationPriorities([app], PRIORITIES, {
      minParallelism: 6,
      maxParallelism: 4,
      slotWeights: { '_phase:test': { 'app-web': 3 } },
    });
    expect(planned.applied.size).toBe(0);
    expect(app.weight).toBe(1);
    expect(planned.skippedPhases).toEqual([{ phase: '_phase:test', minParallelism: 6 }]);
  });

  it('applies overrides when maxParallelism meets or exceeds minParallelism', () => {
    const app = record('app-web', '_phase:test');
    const planned = planIterationPriorities([app], PRIORITIES, {
      minParallelism: 6,
      maxParallelism: 6,
    });
    expect(planned.applied.size).toBe(1);
    expect(app.weight).toBe(191);
    expect(planned.skippedPhases).toEqual([]);
  });

  it('gates per-phase independently when minParallelism is a phase map', () => {
    const build = record('app-web', '_phase:build');
    const test = record('app-web', '_phase:test');
    const planned = planIterationPriorities(
      [build, test],
      {
        '_phase:build': { 'app-web': 45 },
        '_phase:test': { 'app-web': 191 },
      },
      {
        minParallelism: { '_phase:test': 6, '_phase:build': 2 },
        maxParallelism: 4,
      },
    );
    expect(build.weight).toBe(45);
    expect(test.weight).toBe(1);
    expect(planned.skippedPhases).toEqual([{ phase: '_phase:test', minParallelism: 6 }]);
  });
});

describe('cobuildJitter (FNV-1a)', () => {
  it('matches standard 32-bit FNV-1a test vectors', () => {
    expect(fnv1a('')).toBe(0x811c9dc5);
    expect(fnv1a('a')).toBe(0xe40c292c);
    expect(fnv1a('foobar')).toBe(0xbf9cf968);
  });

  it('keeps jitter bounded to [-maxJitterSeconds, +maxJitterSeconds]', () => {
    for (let i = 0; i < 100; i++) {
      const delta = computeCobuildJitter(`runner-${i % 8}`, `pkg-${i}`, 3);
      expect(delta).toBeGreaterThanOrEqual(-3);
      expect(delta).toBeLessThanOrEqual(3);
      expect(Number.isInteger(delta)).toBe(true);
    }
  });

  it('stays inactive unless cobuildJitter is enabled and both RUSH_COBUILD_* env vars are set', () => {
    const leaf = record('app-web', '_phase:test');
    applyPriorities(
      [leaf],
      { '_phase:test': { 'app-web': 50 } },
      {
        cobuildJitter: true,
        env: { RUSH_COBUILD_CONTEXT_ID: 'ctx-1' }, // missing RUSH_COBUILD_RUNNER_ID
      },
    );
    expect(leaf.weight).toBe(50);
  });

  it('keeps high-fan-out ancestors strictly unjittered while spreading low-fan-out leaves across runners', () => {
    const priorities = {
      '_phase:build': {
        '@scope/foundation': 80,
        'leaf-a': 40,
        'leaf-b': 40,
        'leaf-c': 40,
        'leaf-d': 40,
        'leaf-e': 40,
      },
    };

    const runForRunner = (runnerId: string) => {
      const leaves = ['leaf-a', 'leaf-b', 'leaf-c', 'leaf-d', 'leaf-e'].map((pkg) =>
        record(pkg, '_phase:build'),
      );
      const foundation = record('@scope/foundation', '_phase:build', {
        consumers: new Set(leaves), // 5 consumers >= fanOutThreshold (3)
      });
      const all = [foundation, ...leaves];
      const planned = planIterationPriorities(all, priorities, {
        cobuildJitter: { enabled: true, maxJitterSeconds: 3, fanOutThreshold: 3 },
        env: {
          RUSH_COBUILD_CONTEXT_ID: 'ci-run-42',
          RUSH_COBUILD_RUNNER_ID: runnerId,
        },
      });
      for (const r of all) r.criticalPathLength = r.weight as number;
      const restored = restoreWeights(planned.applied);
      return {
        foundationSortWeight: planned.applied.get(foundation)?.priority,
        leafSortWeights: leaves.map((l) => planned.applied.get(l)?.priority),
        restored,
        restoredWeights: all.map((r) => r.weight),
      };
    };

    const r1 = runForRunner('runner-1');
    const r2 = runForRunner('runner-2');

    // High-fan-out ancestor keeps exact unjittered weight on every runner.
    expect(r1.foundationSortWeight).toBe(80);
    expect(r2.foundationSortWeight).toBe(80);
    // Low-fan-out leaves spread differently across distinct runner IDs.
    expect(r1.leafSortWeights).not.toEqual(r2.leafSortWeights);
    // And restoreWeights accepts the jittered criticalPathLength with zero false warnings.
    expect(r1.restored.unordered).toEqual([]);
    expect(r2.restored.unordered).toEqual([]);
    expect(r1.restoredWeights).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('never drops a small prioritized operation below 2 even on maximum negative jitter', () => {
    for (let i = 0; i < 50; i++) {
      const leaf = record(`pkg-${i}`, '_phase:test');
      applyPriorities(
        [leaf],
        { '_phase:test': { [`pkg-${i}`]: 2 } },
        {
          cobuildJitter: { enabled: true, maxJitterSeconds: 5 },
          env: { RUSH_COBUILD_CONTEXT_ID: 'ctx', RUSH_COBUILD_RUNNER_ID: `runner-${i}` },
        },
      );
      expect(leaf.weight).toBeGreaterThanOrEqual(2);
    }
  });
});
