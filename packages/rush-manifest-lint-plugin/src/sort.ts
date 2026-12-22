import {
  escapeJsonPointerToken,
  type JsonAstNode,
  type JsonObjectNode,
  type JsonProperty,
} from './jsonAst.js';
import { compareOrdinal } from './order.js';
import type { ManifestViolation, SortOrderRuleConfig } from './types.js';

/** Canonical `package.json` top-level key ordering. */
export const DEFAULT_TOP_LEVEL_ORDER: readonly string[] = [
  '$schema',
  'name',
  'version',
  'private',
  'description',
  'keywords',
  'homepage',
  'bugs',
  'license',
  'author',
  'contributors',
  'funding',
  'files',
  'type',
  'sideEffects',
  'exports',
  'imports',
  'main',
  'module',
  'browser',
  'unpkg',
  'jsdelivr',
  'types',
  'typings',
  'typesVersions',
  'bin',
  'man',
  'directories',
  'repository',
  'publishConfig',
  'scripts',
  'config',
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'optionalDependencies',
  'bundledDependencies',
  'bundleDependencies',
  'overrides',
  'resolutions',
  'pnpm',
  'engines',
  'os',
  'cpu',
  'devEngines',
  'packageManager',
  'workspaces',
];

/** Top-level object blocks whose direct keys are sorted alphabetically (`compareOrdinal`). */
export const DEFAULT_SORT_OBJECT_KEYS: readonly string[] = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'optionalDependencies',
  'overrides',
  'resolutions',
];

export interface CompiledSortConfig {
  readonly enabledInLint: boolean;
  readonly topLevelRank: ReadonlyMap<string, number>;
  readonly sortObjectKeys: ReadonlySet<string>;
}

export function compileSortConfig(
  raw: boolean | SortOrderRuleConfig | undefined,
): CompiledSortConfig {
  const enabledInLint =
    raw === true || (typeof raw === 'object' && raw !== null && raw.enabled !== false);
  const topOrder =
    typeof raw === 'object' && raw !== null && raw.topLevelOrder !== undefined
      ? raw.topLevelOrder
      : DEFAULT_TOP_LEVEL_ORDER;
  const objectKeys =
    typeof raw === 'object' && raw !== null && raw.sortObjectKeys !== undefined
      ? raw.sortObjectKeys
      : DEFAULT_SORT_OBJECT_KEYS;

  const topLevelRank = new Map<string, number>();
  topOrder.forEach((key, idx) => topLevelRank.set(key, idx));
  return {
    enabledInLint,
    topLevelRank,
    sortObjectKeys: new Set(objectKeys),
  };
}

export function compareTopLevelKeys(
  a: string,
  b: string,
  rank: ReadonlyMap<string, number>,
): number {
  const ra = rank.get(a);
  const rb = rank.get(b);
  if (ra !== undefined && rb !== undefined) return ra - rb;
  if (ra !== undefined) return -1;
  if (rb !== undefined) return 1;
  return compareOrdinal(a, b);
}

/**
 * Check `root` against `sortConfig` without mutating or serializing, reporting exact line/column
 * positions for the first out-of-order top-level key and any unsorted dependency block.
 */
export function checkManifestSortOrder(
  root: JsonObjectNode,
  packageName: string,
  manifestPath: string,
  sortConfig: CompiledSortConfig,
): ManifestViolation[] {
  const violations: ManifestViolation[] = [];
  const topProps = root.properties;

  for (let i = 1; i < topProps.length; i++) {
    const prev = topProps[i - 1]!;
    const curr = topProps[i]!;
    if (compareTopLevelKeys(prev.key, curr.key, sortConfig.topLevelRank) > 0) {
      violations.push({
        rule: 'sortOrder',
        packageName,
        manifestPath,
        pointer: `/${escapeJsonPointerToken(curr.key)}`,
        line: curr.keyLocation.line,
        column: curr.keyLocation.column,
        message: `Top-level key "${curr.key}" should appear before "${prev.key}" in canonical package.json order.`,
        fixable: true,
      });
      break;
    }
  }

  for (const prop of topProps) {
    if (!sortConfig.sortObjectKeys.has(prop.key) || prop.value.kind !== 'object') continue;
    const childProps = prop.value.properties;
    for (let i = 1; i < childProps.length; i++) {
      const prev = childProps[i - 1]!;
      const curr = childProps[i]!;
      if (compareOrdinal(prev.key, curr.key) > 0) {
        violations.push({
          rule: 'sortOrder',
          packageName,
          manifestPath,
          pointer: `/${escapeJsonPointerToken(prop.key)}/${escapeJsonPointerToken(curr.key)}`,
          line: curr.keyLocation.line,
          column: curr.keyLocation.column,
          message: `Keys in "${prop.key}" must be sorted alphabetically ("${curr.key}" appeared after "${prev.key}").`,
          fixable: true,
        });
        break;
      }
    }
  }

  return violations;
}

/**
 * Serialize a `JsonObjectNode` manifest in canonical order (`2`-space indent + trailing LF).
 * Preserves exact AST property order on all non-sorted nested objects (such as conditional
 * `exports` maps and `scripts`) so Node.js export resolution order and numeric keys never drift.
 */
export function formatManifestAst(root: JsonObjectNode, sortConfig: CompiledSortConfig): string {
  const sortedTop = root.properties.toSorted((a, b) =>
    compareTopLevelKeys(a.key, b.key, sortConfig.topLevelRank),
  );
  const lines: string[] = [];
  serializeObjectProperties(sortedTop, 0, true, sortConfig, lines);
  return `${lines.join('\n')}\n`;
}

function serializeNode(
  node: JsonAstNode,
  depth: number,
  sortChildren: boolean,
  sortConfig: CompiledSortConfig,
): string {
  if (node.kind === 'primitive') {
    return JSON.stringify(node.jsValue);
  }
  if (node.kind === 'array') {
    if (node.elements.length === 0) return '[]';
    const childIndent = '  '.repeat(depth + 1);
    const closeIndent = '  '.repeat(depth);
    const items = node.elements.map(
      (el) => `${childIndent}${serializeNode(el, depth + 1, false, sortConfig)}`,
    );
    return `[\n${items.join(',\n')}\n${closeIndent}]`;
  }
  if (node.properties.length === 0) return '{}';
  const props = sortChildren
    ? node.properties.toSorted((a, b) => compareOrdinal(a.key, b.key))
    : node.properties;
  const nestedLines: string[] = [];
  serializeObjectProperties(props, depth, false, sortConfig, nestedLines);
  return nestedLines.join('\n');
}

function serializeObjectProperties(
  props: readonly JsonProperty[],
  depth: number,
  isRoot: boolean,
  sortConfig: CompiledSortConfig,
  out: string[],
): void {
  if (props.length === 0) {
    out.push('{}');
    return;
  }
  const propIndent = '  '.repeat(depth + 1);
  const closeIndent = '  '.repeat(depth);
  out.push('{');
  for (let i = 0; i < props.length; i++) {
    const prop = props[i]!;
    const shouldSortChild = isRoot && sortConfig.sortObjectKeys.has(prop.key);
    const renderedValue = serializeNode(prop.value, depth + 1, shouldSortChild, sortConfig);
    const comma = i < props.length - 1 ? ',' : '';
    out.push(`${propIndent}${JSON.stringify(prop.key)}: ${renderedValue}${comma}`);
  }
  out.push(`${closeIndent}}`);
}
