import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkCategories, PROJECT_PASS_CATEGORIES } from './categories.js';
import { buildRollup, MAPPED_CHECK_CATEGORIES } from './rollup.js';
import { fallowCombinedOutputSchema, fallowDeadCodeOutputSchema } from './schemas.js';
import type { FallowCombinedOutput, FallowDeadCodeOutput, RushProject } from './types.js';

/**
 * Recorded output of the real pinned fallow 4.1.0 binary (see
 * __fixtures__/README.md for regeneration). These tests pin the plugin to
 * fallow's *actual* JSON shapes — schema drift on a fallow upgrade must land
 * here first, not in production.
 */
const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__');

function load<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(fixturesDir, name), 'utf8')) as T;
}

const combined = load<FallowCombinedOutput>('fallow-4.1.0-combined.json');
const deadCode = load<FallowDeadCodeOutput>('fallow-4.1.0-dead-code.json');

// The recorded project is single-package; attribute everything to one project.
const projects: RushProject[] = [{ packageName: 'fixture-gen', projectFolder: 'src' }];

describe('against recorded fallow 4.1.0 output', () => {
  it('validates against the v4 Zod schemas at protocol_version 1 and schema_version 1', () => {
    expect(combined.protocol_version).toBe(1);
    expect(combined.schema_version).toBe(1);
    expect(combined.dead_code?.schema_version).toBe(1);
    expect(combined.architecture?.schema_version).toBe(1);
    expect(combined.duplication?.schema_version).toBe(1);
    expect(combined.health?.schema_version).toBe(1);
    expect(deadCode.protocol_version).toBe(1);
    expect(deadCode.schema_version).toBe(1);
    expect(fallowCombinedOutputSchema.safeParse(combined).success).toBe(true);
    expect(fallowDeadCodeOutputSchema.safeParse(deadCode).success).toBe(true);
  });

  const rollup = buildRollup({
    fallowVersion: '4.1.0',
    gitSha: 'b'.repeat(40),
    changedSince: null,
    projectsFilter: null,
    projects,
    rootPass: combined,
    projectPasses: new Map([['fixture-gen', deadCode]]),
  });

  it('surfaces duplication stats from v4 duplication.stats', () => {
    // The fixture project plants two ~44-line identical functions.
    expect(rollup.monorepo.dupes['clone-groups']).toBe(1);
    expect(rollup.monorepo.dupes['duplication-percentage']).toBeGreaterThan(50);
    expect(rollup.monorepo.dupes['duplicated-lines']).toBeGreaterThan(40);
  });

  it('surfaces only numeric health metrics, dropping config thresholds, by_rule, and strings', () => {
    // real health.summary carries coverage_model: "static_estimated" (a string),
    // by_rule: {} (an object), and max_*_threshold config echoes — none is a numeric metric.
    expect(Object.keys(rollup.monorepo.health).some((k) => k.includes('threshold'))).toBe(false);
    expect(Object.keys(rollup.monorepo.health)).not.toContain('coverage-model');
    expect(Object.keys(rollup.monorepo.health)).not.toContain('by-rule');
    expect(rollup.monorepo.health['files-analyzed']).toBeGreaterThan(0);
    for (const value of Object.values(rollup.monorepo.health)) {
      expect(typeof value).toBe('number');
    }
  });

  it('ingests real v4 findings[] (unused file + unused exports from the root pass)', () => {
    const all = rollup.projects.flatMap((p) => p.findings);
    expect(all.some((f) => f.type === 'unused-file' && f.path.includes('orphan'))).toBe(true);
    expect(all.some((f) => f.type === 'unused-export')).toBe(true);
  });

  it('ingests the standalone dead-code pass (top-level total_findings + findings[], no dead_code key)', () => {
    expect((deadCode as { dead_code?: unknown }).dead_code).toBeUndefined();
    const deps = rollup.projects
      .flatMap((p) => p.findings)
      .filter((f) => f.type === 'unused-dependency');
    expect(deps.some((f) => f.detail.includes('`ms`'))).toBe(true);
  });

  it('accounts for every finding in both recorded passes', () => {
    const { rootPass, projectPasses } = rollup.monorepo.accounting;
    const expectedRootTotal =
      (combined.dead_code?.total_findings ?? 0) + (combined.architecture?.total_findings ?? 0);
    expect(rootPass.total).toBe(expectedRootTotal);
    expect(rootPass.mapped + rootPass.unsupported + rootPass.excluded + rootPass.inherited).toBe(
      rootPass.total,
    );
    expect(rootPass.excluded).toBe(0);
    // The recording is an unfiltered dead-code run: its one dependency
    // finding (ms) is mapped; its file and export findings belong to the
    // root pass and are excluded, with a count.
    expect(projectPasses).toEqual({
      total: deadCode.total_findings,
      mapped: 1,
      unsupported: 0,
      excluded: deadCode.total_findings - 1,
      inherited: 0,
    });
  });

  it('maps and filters only rules the pinned rule-registry.json knows', () => {
    const universe = new Set(checkCategories());
    expect([...MAPPED_CHECK_CATEGORIES].filter((category) => !universe.has(category))).toEqual([]);
    expect([...PROJECT_PASS_CATEGORIES].filter((category) => !universe.has(category))).toEqual([]);
    expect(universe).toContain('unused-dev-dependency');
    expect(universe).toContain('unused-optional-dependency');
    expect(universe).toContain('unconsumed-workspace-export');
    expect(universe).toContain('missing-package-target');
  });

  // Failure class: a rule fallow added after this plugin was written
  // must surface as unsupported, never vanish. Put one entry in every
  // registry rule the plugin does not map and require each to come back.
  it('reports every unmapped registry rule as unsupported', () => {
    const unmapped = checkCategories().filter((category) => !MAPPED_CHECK_CATEGORIES.has(category));
    expect(unmapped).toEqual(
      expect.arrayContaining(['unlisted-binary', 'package-cycle', 'unconsumed-workspace-export']),
    );
    const baseDeadCode = combined.dead_code!;
    const injected = unmapped.map((rule) => ({ rule, details: {} }));
    const tripped = {
      ...baseDeadCode,
      findings: [...baseDeadCode.findings, ...injected],
      total_findings: baseDeadCode.total_findings + injected.length,
      summary: {
        ...baseDeadCode.summary,
        total_findings: baseDeadCode.total_findings + injected.length,
      },
    };
    const tripRollup = buildRollup({
      fallowVersion: '4.1.0',
      gitSha: 'b'.repeat(40),
      changedSince: null,
      projectsFilter: null,
      projects,
      rootPass: { ...combined, dead_code: tripped },
      projectPasses: new Map(),
    });
    const reported = tripRollup.monorepo.unsupported.map((entry) => entry.category);
    expect(reported.toSorted()).toEqual(unmapped.toSorted());
    expect(tripRollup.monorepo.accounting.rootPass.unsupported).toBe(unmapped.length);
  });
});
