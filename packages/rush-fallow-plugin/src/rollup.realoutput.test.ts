import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkCategories, PROJECT_PASS_CATEGORIES } from './categories.js';
import { buildRollup, MAPPED_CHECK_CATEGORIES } from './rollup.js';
import type { FallowCombinedOutput, FallowDeadCodeOutput, RushProject } from './types.js';

/**
 * Recorded output of the real pinned fallow 3.55.0 binary (see
 * __fixtures__/README.md for regeneration). These tests pin the plugin to
 * fallow's *actual* JSON shapes — schema drift on a fallow upgrade must land
 * here first, not in production.
 */
const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__');

function load<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(fixturesDir, name), 'utf8')) as T;
}

const combined = load<FallowCombinedOutput>('fallow-3.55.0-combined.json');
const deadCode = load<FallowDeadCodeOutput>('fallow-3.55.0-dead-code.json');

// The recorded project is single-package; attribute everything to one project.
const projects: RushProject[] = [{ packageName: 'fixture-gen', projectFolder: 'src' }];

describe('against recorded fallow 3.55.0 output', () => {
  it('is combined schema_version 16, dead-code 12 (bump = re-verify every shape in types.ts)', () => {
    expect(combined.schema_version).toBe(16);
    expect(deadCode.schema_version).toBe(12);
  });

  const rollup = buildRollup({
    fallowVersion: '3.55.0',
    gitSha: 'b'.repeat(40),
    changedSince: null,
    projectsFilter: null,
    projects,
    rootPass: combined,
    projectPasses: new Map([['fixture-gen', deadCode]]),
  });

  it('surfaces duplication stats (dupes has no `summary` key in real output)', () => {
    // The fixture project plants two ~44-line identical functions.
    expect(rollup.monorepo.dupes['clone-groups']).toBe(1);
    expect(rollup.monorepo.dupes['duplication-percentage']).toBeGreaterThan(50);
    expect(rollup.monorepo.dupes['duplicated-lines']).toBeGreaterThan(40);
  });

  it('surfaces only numeric health metrics, dropping config thresholds and strings', () => {
    // real health.summary carries coverage_model: "static_estimated" (a string)
    // and max_*_threshold config echoes — neither is a finding metric.
    expect(Object.keys(rollup.monorepo.health).some((k) => k.includes('threshold'))).toBe(false);
    expect(Object.keys(rollup.monorepo.health)).not.toContain('coverage-model');
    expect(rollup.monorepo.health['files-analyzed']).toBeGreaterThan(0);
    for (const value of Object.values(rollup.monorepo.health)) {
      expect(typeof value).toBe('number');
    }
  });

  it('ingests real check findings (unused file + unused exports from the root pass)', () => {
    const all = rollup.projects.flatMap((p) => p.findings);
    expect(all.some((f) => f.type === 'unused-file' && f.path.includes('orphan'))).toBe(true);
    expect(all.some((f) => f.type === 'unused-export')).toBe(true);
  });

  it('ingests the dead-code pass (top-level check fields, no `check` key)', () => {
    expect(deadCode.check).toBeUndefined();
    const deps = rollup.projects
      .flatMap((p) => p.findings)
      .filter((f) => f.type === 'unused-dependency');
    expect(deps.some((f) => f.detail.includes('`ms`'))).toBe(true);
  });

  it('accounts for every finding in both recorded passes', () => {
    const { rootPass, projectPasses } = rollup.monorepo.accounting;
    expect(rootPass.total).toBe(combined.check?.total_issues);
    expect(rootPass.mapped + rootPass.unsupported + rootPass.excluded + rootPass.inherited).toBe(
      rootPass.total,
    );
    expect(rootPass.excluded).toBe(0);
    // The recording is an unfiltered dead-code run: its one dependency
    // finding (ms) is mapped; its file and export findings belong to the
    // root pass and are excluded, with a count.
    expect(projectPasses).toEqual({
      total: deadCode.total_issues,
      mapped: 1,
      unsupported: 0,
      excluded: deadCode.total_issues - 1,
      inherited: 0,
    });
  });

  it('maps and filters only categories the pinned registry knows', () => {
    const universe = new Set(checkCategories());
    expect([...MAPPED_CHECK_CATEGORIES].filter((category) => !universe.has(category))).toEqual([]);
    expect([...PROJECT_PASS_CATEGORIES].filter((category) => !universe.has(category))).toEqual([]);
    expect(universe).toContain('unused_dev_dependencies');
    expect(universe).toContain('unused_optional_dependencies');
  });

  // Failure class: a category fallow added after this plugin was written
  // must surface as unsupported, never vanish. Put one entry in every
  // registry category the plugin does not map and require each to come back.
  it('reports every unmapped registry category as unsupported', () => {
    const unmapped = checkCategories().filter((category) => !MAPPED_CHECK_CATEGORIES.has(category));
    expect(unmapped).toEqual(expect.arrayContaining(['unlisted_binaries', 'package_cycles']));
    const check = combined.check!;
    const tripped = {
      ...check,
      ...Object.fromEntries(unmapped.map((category) => [category, [{}]])),
      total_issues: check.total_issues + unmapped.length,
    };
    const tripRollup = buildRollup({
      fallowVersion: '3.55.0',
      gitSha: 'b'.repeat(40),
      changedSince: null,
      projectsFilter: null,
      projects,
      rootPass: { ...combined, check: tripped },
      projectPasses: new Map(),
    });
    const reported = tripRollup.monorepo.unsupported.map((entry) => entry.category);
    expect(reported.toSorted()).toEqual(unmapped.toSorted());
    expect(tripRollup.monorepo.accounting.rootPass.unsupported).toBe(unmapped.length);
  });
});
