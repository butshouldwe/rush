import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

interface RegistryRule {
  id?: unknown;
  command?: unknown;
}

let universe: readonly string[] | undefined;

/**
 * Every rule fallow's `dead-code` and `architecture` sections report in their
 * `findings[]` array (which counts toward `total_findings`), read from the
 * pinned engine's own `rule-registry.json`. The accounting invariant is
 * checked against this list, so a rule a later fallow adds is caught or
 * surfaced as unsupported rather than lost.
 */
export function checkCategories(): readonly string[] {
  if (universe) return universe;
  const registry = require('fallow/rule-registry.json') as { rules?: unknown };
  if (!Array.isArray(registry.rules)) {
    throw new Error('fallow/rule-registry.json has no rules array; cannot account for findings');
  }
  const keys = new Set<string>();
  for (const entry of registry.rules as RegistryRule[]) {
    if (
      (entry.command === 'dead-code' || entry.command === 'architecture') &&
      typeof entry.id === 'string'
    ) {
      keys.add(entry.id);
    }
  }
  if (keys.size === 0) {
    throw new Error(
      'fallow/rule-registry.json lists no dead-code or architecture rules; cannot account for findings',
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
  '--only-rules',
  'unused-deps,misplaced-deps,unlisted-dependency,unlisted-binary',
];

/** The rule IDs {@link PROJECT_PASS_FILTER_ARGS} select (fallow 4.1.0
 * `dead-code --help`: `unused-deps` covers unused, dev, and optional
 * dependencies; `misplaced-deps` covers type-only, test-only, and
 * dev-in-production dependencies). */
export const PROJECT_PASS_CATEGORIES: ReadonlySet<string> = new Set([
  'unused-dependency',
  'unused-dev-dependency',
  'unused-optional-dependency',
  'type-only-dependency',
  'test-only-dependency',
  'dev-dependency-in-production',
  'unlisted-dependency',
  'unlisted-binary',
]);
