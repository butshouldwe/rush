import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

interface RegistryEntry {
  command?: unknown;
  result_key?: unknown;
  counts_in_total?: unknown;
}

let universe: readonly string[] | undefined;

/**
 * Every category fallow's dead-code section reports that counts toward its
 * `total_issues`, read from the pinned engine's own `issue-registry.json`
 * (the dead-code and architecture commands both report into that section).
 * The accounting invariant is checked against this list, so a category a
 * later fallow adds is counted as unsupported rather than lost.
 */
export function checkCategories(): readonly string[] {
  if (universe) return universe;
  const registry = require('fallow/issue-registry.json') as { issue_types?: unknown };
  if (!Array.isArray(registry.issue_types)) {
    throw new Error(
      'fallow/issue-registry.json has no issue_types array; cannot account for findings',
    );
  }
  const keys = new Set<string>();
  for (const entry of registry.issue_types as RegistryEntry[]) {
    if (
      (entry.command === 'dead-code' || entry.command === 'architecture') &&
      entry.counts_in_total === true &&
      typeof entry.result_key === 'string'
    ) {
      keys.add(entry.result_key);
    }
  }
  if (keys.size === 0) {
    throw new Error(
      'fallow/issue-registry.json lists no dead-code categories; cannot account for findings',
    );
  }
  universe = [...keys];
  return universe;
}

/**
 * Flags that restrict the per-project `fallow dead-code` pass to manifest
 * dependency hygiene, the only thing it is run for. A lone project cannot see
 * its consumers, so its reachability findings are false-positive-prone; the
 * root pass reports those for the whole monorepo.
 */
export const PROJECT_PASS_FILTER_ARGS: readonly string[] = [
  '--unused-deps',
  '--unlisted-deps',
  '--unlisted-binaries',
];

/** The categories {@link PROJECT_PASS_FILTER_ARGS} select (fallow 3.55.0
 * `dead-code --help`: `--unused-deps` covers unused, dev, optional,
 * type-only, test-only and dev-in-production dependencies). */
export const PROJECT_PASS_CATEGORIES: ReadonlySet<string> = new Set([
  'unused_dependencies',
  'unused_dev_dependencies',
  'unused_optional_dependencies',
  'type_only_dependencies',
  'test_only_dependencies',
  'dev_dependencies_in_production',
  'unlisted_dependencies',
  'unlisted_binaries',
]);
