import { describe, expect, it } from 'vitest';

import { applyPriorities, restoreWeights, type ExecutionRecordLike } from './priority.js';

type TestRecord = ExecutionRecordLike & { dependencies?: Set<TestRecord>; operation?: object };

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
    expect(applyPriorities([disabled, noOp], PRIORITIES).size).toBe(0);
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

describe('restoreWeights', () => {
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

  it('ignores a dependency that Rush computed no critical path length for', () => {
    const outside = record('app-web', '_phase:build');
    const test = record('app-web', '_phase:test', { dependencies: new Set([outside]) });
    const applied = applyPriorities([test], PRIORITIES);
    test.criticalPathLength = 191;
    expect(restoreWeights(applied).ordered).toEqual(['app-web (test)']);
  });

  it('lists operations that tie on priority by name, in code-unit order', () => {
    // Created in the order a locale sort gives, so neither creation order nor a localeCompare
    // tiebreak passes: by code unit "Z" (0x5A) sorts before "a" (0x61).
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
