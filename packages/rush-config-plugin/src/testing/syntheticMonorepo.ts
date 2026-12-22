/**
 * Deterministic large-monorepo topology generator for benchmarks and scale tests:
 * 400 projects, 2,200 directed workspace dependency edges, and an exact 16-hop (17-node)
 * critical-path spine with high-fan-out foundation and rig packages.
 *
 * Each package that needs this topology keeps its own byte-identical copy in `src/testing/`,
 * preserving the family's zero-workspace-imports contract (`docs/family-conventions.md`).
 * `scripts/family-conventions.test.mjs` checks that every copy matches this file byte for byte.
 */

export const SYNTHETIC_PROJECT_COUNT = 400;
export const SYNTHETIC_EDGE_COUNT = 2_200;
export const SYNTHETIC_SPINE_HOPS = 16;

export interface SyntheticProjectDurations {
  readonly build: number;
  readonly test: number;
  readonly typecheck: number;
  readonly lint: number;
  readonly chromatic: number;
}

export interface SyntheticProject {
  readonly index: number;
  readonly packageName: string;
  readonly projectFolder: string;
  readonly category: string;
  readonly layer: number;
  /** Sorted project indices this project directly depends on (`dep.layer < this.layer`). */
  readonly dependencies: readonly number[];
  /** Sorted project indices that directly depend on this project (`consumer.layer > this.layer`). */
  readonly consumers: readonly number[];
  /** Longest directed hop count from a root package (`0`..`16`). */
  readonly depth: number;
  /** Deterministic expected phase durations in whole seconds (`0` when the phase is absent). */
  readonly durations: SyntheticProjectDurations;
}

export interface SyntheticMonorepo {
  readonly projects: readonly SyntheticProject[];
  readonly edgeCount: number;
  readonly maxDepth: number;
  /** The 17 project indices (`layer 0`..`16`) forming the guaranteed 16-hop critical spine. */
  readonly spineIndices: readonly number[];
}

const SPINE_SPECS: ReadonlyArray<readonly [string, string, string]> = [
  ['@acme/eslint-config', 'tools/eslint-config', 'tools'],
  ['@acme/eslint-config-flat', 'tools/eslint-config-flat', 'tools'],
  ['@acme/test-json-reporter', 'tools/test-json-reporter', 'tools'],
  ['@acme/tool-rig', 'rigs/tool-rig', 'rigs'],
  ['@acme/bundler-svgr-plugin', 'heft-plugins/bundler-svgr-plugin', 'heft-plugins'],
  ['@acme/storybook-preset-rig', 'rigs/storybook-preset-rig', 'rigs'],
  ['@acme/storybook-addon-theme', 'storybook/storybook-addon-theme', 'storybook'],
  ['@acme/storybook-preset', 'storybook/storybook-preset', 'storybook'],
  ['@acme/ui-stack-rig', 'rigs/ui-stack-rig', 'rigs'],
  ['@acme/design-icons', 'design-system/design-icons', 'design-system'],
  ['@acme/design-tokens', 'design-system/design-tokens', 'design-system'],
  ['@acme/design-system', 'design-system/design-system', 'design-system'],
  ['@acme/ui-primitives', 'react-components/ui-primitives', 'react-components'],
  ['@acme/ui-forms', 'react-components/ui-forms', 'react-components'],
  ['@acme/ui-search-box', 'react-components/ui-search-box', 'react-components'],
  ['@acme/checkout-flow', 'react-components/checkout-flow', 'react-components'],
  ['web-storefront', 'react-apps/web-storefront', 'react-apps'],
];

const LAYER_CATEGORIES: ReadonlyArray<readonly [string, string]> = [
  ['react-components', 'ui-comp'],
  ['node-components', 'svc-lib'],
  ['tools', 'tool-lib'],
  ['design-system', 'ds-pkg'],
];

/** Deterministic 32-bit PRNG (Mulberry32). */
export function createPrng(seed = 0x5255_5348): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

function durationsFor(index: number, layer: number, isSpine: boolean): SyntheticProjectDurations {
  if (layer === 0 && index % 4 === 0) {
    return { build: 0, test: 0, typecheck: 0, lint: 6, chromatic: 0 };
  }
  if (layer === 11 && isSpine) {
    return { build: 75, test: 175, typecheck: 75, lint: 32, chromatic: 140 };
  }
  if (layer === 16) {
    const heavy = index % 5 === 0;
    return {
      build: heavy ? 65 + (index % 31) : 22 + (index % 25),
      test: heavy ? 90 + (index % 140) : 8 + (index % 30),
      typecheck: index % 2 === 0 ? 25 + (index % 50) : 0,
      lint: 18 + (index % 45),
      chromatic: index % 4 === 0 ? 60 + (index % 35) : 0,
    };
  }
  return {
    build: isSpine ? 14 + (layer % 12) : 4 + ((index * 7) % 24),
    test: index % 7 === 0 ? 25 + ((index * 13) % 95) : 2 + (index % 16),
    typecheck: index % 6 === 0 ? 12 + (index % 28) : 0,
    lint: index % 3 === 0 ? 0 : 5 + (index % 22),
    chromatic: layer >= 9 && index % 14 === 0 ? 55 + (index % 40) : 0,
  };
}

export function buildSyntheticMonorepo(): SyntheticMonorepo {
  // 24 roots (layer 0) + 15 * 22 interior layers (1..15) + 46 leaf apps (layer 16) = 400 projects.
  const layerSizes = [24, ...Array.from({ length: 15 }, () => 22), 46];
  const layerStarts: number[] = [];
  let offset = 0;
  for (const size of layerSizes) {
    layerStarts.push(offset);
    offset += size;
  }

  const specs: Array<{
    packageName: string;
    projectFolder: string;
    category: string;
    layer: number;
    isSpine: boolean;
  }> = [];
  const spineIndices: number[] = [];

  for (let layer = 0; layer <= SYNTHETIC_SPINE_HOPS; layer++) {
    const size = layerSizes[layer] ?? 0;
    const spine = SPINE_SPECS[layer]!;
    spineIndices.push(specs.length);
    specs.push({
      packageName: spine[0],
      projectFolder: spine[1],
      category: spine[2],
      layer,
      isSpine: true,
    });

    for (let slot = 1; slot < size; slot++) {
      const idx = specs.length;
      if (layer === 0 && slot === 1) {
        specs.push({
          packageName: '@acme/cli-core',
          projectFolder: 'tools/cli-core',
          category: 'tools',
          layer,
          isSpine: false,
        });
      } else if (layer === 0 && slot === 2) {
        // Nested project inside tools/cli-core to exercise longest-prefix path attribution.
        specs.push({
          packageName: '@acme/cli-core-lint',
          projectFolder: 'tools/cli-core/plugins/lint',
          category: 'tools',
          layer,
          isSpine: false,
        });
      } else if (layer === SYNTHETIC_SPINE_HOPS) {
        const isWeb = slot <= 25;
        const name = isWeb
          ? `web-app-${String(slot).padStart(2, '0')}`
          : `svc-api-${String(slot - 25).padStart(2, '0')}`;
        const category = isWeb ? 'react-apps' : 'node-apps';
        specs.push({
          packageName: name,
          projectFolder: `${category}/${name}`,
          category,
          layer,
          isSpine: false,
        });
      } else {
        const group = LAYER_CATEGORIES[(idx + layer) % LAYER_CATEGORIES.length]!;
        const slug = `${group[1]}-${pad3(idx)}`;
        specs.push({
          packageName: `@acme/${slug}`,
          projectFolder: `${group[0]}/${slug}`,
          category: group[0],
          layer,
          isSpine: false,
        });
      }
    }
  }

  const dependencies = Array.from({ length: SYNTHETIC_PROJECT_COUNT }, () => [] as number[]);
  const consumers = Array.from({ length: SYNTHETIC_PROJECT_COUNT }, () => [] as number[]);
  const edgeKeys = new Set<number>();

  const addEdge = (dep: number, consumer: number): boolean => {
    const depSpec = specs[dep];
    const consumerSpec = specs[consumer];
    if (!depSpec || !consumerSpec || depSpec.layer >= consumerSpec.layer) return false;
    const key = dep * SYNTHETIC_PROJECT_COUNT + consumer;
    if (edgeKeys.has(key)) return false;
    edgeKeys.add(key);
    dependencies[consumer]!.push(dep);
    consumers[dep]!.push(consumer);
    return true;
  };

  // 1. Guaranteed 16-hop spine across all 17 layers.
  for (let hop = 1; hop <= SYNTHETIC_SPINE_HOPS; hop++) {
    addEdge(spineIndices[hop - 1]!, spineIndices[hop]!);
  }

  // 2. High-fan-out foundation blockers (shared lint config, rigs, storybook preset, design-system).
  const hubs: ReadonlyArray<readonly [number, number, number]> = [
    [spineIndices[1]!, 260, 1],
    [spineIndices[7]!, 110, 3],
    [spineIndices[11]!, 55, 2],
    [spineIndices[8]!, 45, 3],
    [spineIndices[3]!, 35, 5],
  ];
  for (const [hub, limit, stride] of hubs) {
    const hubLayer = specs[hub]!.layer;
    const firstCandidate = layerStarts[hubLayer + 1] ?? SYNTHETIC_PROJECT_COUNT;
    let added = 0;
    for (
      let candidate = firstCandidate;
      candidate < SYNTHETIC_PROJECT_COUNT && added < limit;
      candidate += stride
    ) {
      if (addEdge(hub, candidate)) added += 1;
    }
  }

  // 3. Deterministic DAG fill to reach exact SYNTHETIC_EDGE_COUNT (2,200 edges).
  const rand = createPrng(0x5255_5348);
  const firstNonRoot = layerStarts[1]!;
  while (edgeKeys.size < SYNTHETIC_EDGE_COUNT) {
    const consumer = firstNonRoot + Math.floor(rand() * (SYNTHETIC_PROJECT_COUNT - firstNonRoot));
    const consumerLayer = specs[consumer]!.layer;
    const maxDepExclusive = layerStarts[consumerLayer]!;
    const dep = Math.floor(rand() * maxDepExclusive);
    addEdge(dep, consumer);
  }

  const depths = Array.from({ length: SYNTHETIC_PROJECT_COUNT }, () => 0);
  let maxDepth = 0;
  const projects: SyntheticProject[] = specs.map((spec, index) => {
    const deps = dependencies[index]!.toSorted((a, b) => a - b);
    const cons = consumers[index]!.toSorted((a, b) => a - b);
    let depth = 0;
    for (const dep of deps) {
      const candidate = (depths[dep] ?? 0) + 1;
      if (candidate > depth) depth = candidate;
    }
    depths[index] = depth;
    if (depth > maxDepth) maxDepth = depth;
    return {
      index,
      packageName: spec.packageName,
      projectFolder: spec.projectFolder,
      category: spec.category,
      layer: spec.layer,
      dependencies: deps,
      consumers: cons,
      depth,
      durations: durationsFor(index, spec.layer, spec.isSpine),
    };
  });

  if (
    projects.length !== SYNTHETIC_PROJECT_COUNT ||
    edgeKeys.size !== SYNTHETIC_EDGE_COUNT ||
    maxDepth !== SYNTHETIC_SPINE_HOPS
  ) {
    throw new Error(
      `synthetic topology invariant failed: projects=${projects.length}, edges=${edgeKeys.size}, maxDepth=${maxDepth}`,
    );
  }

  return {
    projects,
    edgeCount: edgeKeys.size,
    maxDepth,
    spineIndices,
  };
}
