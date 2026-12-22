import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildImpactGraph,
  computeImpact,
  discoverDeployScenarios,
  discoverRigEdges,
  ProjectPrefixMatcher,
  type FileSystemReader,
} from './graph.js';
import type { ProjectNodeInput, RushConfigurationInput } from './types.js';

function memoryReader(
  files: Readonly<Record<string, string>>,
  dirs: Readonly<Record<string, readonly string[]>> = {},
): FileSystemReader {
  return {
    readTextIfExists(filePath: string): string | undefined {
      return files[filePath.replaceAll('\\', '/')];
    },
    listDirIfExists(dirPath: string): readonly string[] {
      return dirs[dirPath.replaceAll('\\', '/')] ?? [];
    },
  };
}

describe('ProjectPrefixMatcher (longest-prefix nested Rush project attribution)', () => {
  it('attributes nested projects to the deepest matching folder regardless of registration order', () => {
    // Registered outer-before-inner AND inner-before-deeper to verify trie independence from array order.
    const matcher = new ProjectPrefixMatcher([
      'apps/portal',
      'apps/portal/packages/widget',
      'apps/portal/packages/widget/sub-plugin',
      'apps/portal-admin',
      'packages/core',
    ]);

    expect(matcher.match('apps/portal/src/index.tsx')).toBe(0);
    expect(matcher.match('apps/portal/package.json')).toBe(0);
    expect(matcher.match('apps/portal/packages/widget/src/Widget.tsx')).toBe(1);
    expect(matcher.match('apps/portal/packages/widget/sub-plugin/src/index.ts')).toBe(2);
    // Segment boundary: `apps/portal` must never match `apps/portal-admin` or `apps/portal-v2`.
    expect(matcher.match('apps/portal-admin/src/main.ts')).toBe(3);
    expect(matcher.match('apps/portal-v2/src/main.ts')).toBe(-1);
    expect(matcher.match('common/config/rush/pnpm-lock.yaml')).toBe(-1);
    expect(matcher.match('./packages\\core\\src\\util.ts')).toBe(4);
  });
});

describe('rig.json inheritance + graph closure + filters + deploy scenarios', () => {
  const root = '/repo';
  const projects: ProjectNodeInput[] = [
    {
      packageName: '@scope/base-rig',
      projectFolder: '/repo/rigs/base-rig',
      projectRelativeFolder: 'rigs/base-rig',
      tags: ['rig'],
      packageJson: { scripts: { '_phase:build': '' } },
    },
    {
      packageName: '@scope/react-rig',
      projectFolder: '/repo/rigs/react-rig',
      projectRelativeFolder: 'rigs/react-rig',
      tags: ['rig'],
      packageJson: { scripts: { '_phase:build': '' } },
    },
    {
      packageName: '@scope/core',
      projectFolder: '/repo/packages/core',
      projectRelativeFolder: 'packages/core',
      tags: ['tier-1'],
      packageJson: {
        scripts: { '_phase:build': 'tsdown', '_phase:test': 'vitest run' },
      },
    },
    {
      packageName: '@scope/ui',
      projectFolder: '/repo/packages/ui',
      projectRelativeFolder: 'packages/ui',
      dependencyProjects: [{ packageName: '@scope/core' }],
      tags: ['design-system'],
      packageJson: {
        scripts: {
          '_phase:build': 'tsdown',
          '_phase:test': 'vitest run',
          'storybook:build': 'storybook build',
        },
      },
    },
    {
      packageName: 'web-checkout',
      projectFolder: '/repo/apps/web-checkout',
      projectRelativeFolder: 'apps/web-checkout',
      dependencyProjects: [{ packageName: '@scope/ui' }],
      tags: ['production', 'frontend'],
      packageJson: {
        scripts: {
          '_phase:build': 'next build',
          '_phase:test': 'vitest run',
          '_phase:typecheck': '', // empty placeholder script: must not match --filter-script!
        },
      },
    },
    {
      packageName: 'billing-worker',
      projectFolder: '/repo/apps/billing-worker',
      projectRelativeFolder: 'apps/billing-worker',
      dependencyProjects: [{ packageName: '@scope/core' }],
      tags: ['production', 'backend'],
      packageJson: {
        scripts: {
          '_phase:build': 'tsc',
          '_phase:typecheck': 'tsc --noEmit',
        },
      },
    },
  ];

  const reader = memoryReader(
    {
      // Chain: packages/ui -> @scope/react-rig -> @scope/base-rig (via rig.json, even without package.json devDep!)
      '/repo/rigs/react-rig/config/rig.json': `{
        // Inherits base rig
        "rigPackageName": "@scope/base-rig",
      }`,
      '/repo/packages/ui/config/rig.json': `{
        "rigPackageName": "@scope/react-rig",
        "rigProfile": "react",
      }`,
      '/repo/common/config/rush/deploy.json': `{
        "deploymentProjectNames": ["billing-worker"],
      }`,
      '/repo/common/config/rush/deploy-checkout.json': `{
        // Checkout frontend deploy
        "deploymentProjectNames": ["web-checkout"],
      }`,
      '/repo/common/config/rush/deploy-default.json': `{
        "deploymentProjectNames": ["web-checkout"],
      }`,
    },
    {
      '/repo/common/config/rush': [
        'deploy-checkout.json',
        'deploy-default.json',
        'deploy.json',
        'pnpm-config.json',
      ],
    },
  );

  const rushConfig: RushConfigurationInput = {
    rushJsonFolder: root,
    commonRushConfigFolder: path.posix.join(root, 'common/config/rush'),
    projects,
  };

  it('discovers rig.json inheritance edges and propagates impact transitively across rigs and dependents', () => {
    const graph = buildImpactGraph(rushConfig, reader);
    expect(graph.rigEdges).toEqual([
      {
        consumerPackageName: '@scope/react-rig',
        rigPackageName: '@scope/base-rig',
        rigProfile: 'default',
      },
      {
        consumerPackageName: '@scope/ui',
        rigPackageName: '@scope/react-rig',
        rigProfile: 'react',
      },
    ]);

    const report = computeImpact(graph, {
      scope: { kind: 'staged' },
      changedFiles: ['rigs/base-rig/profiles/default/tsconfig.json'],
      closure: 'dependents',
      includeDeployScenarios: true,
      reader,
    });

    expect(report.directProjects).toEqual(['@scope/base-rig']);
    expect(report.packageNames).toEqual([
      '@scope/base-rig',
      '@scope/react-rig',
      '@scope/ui',
      'web-checkout',
    ]);
    expect(report.deployScenarios?.map((s) => s.name)).toEqual(['checkout', 'default--explicit']);
  });

  it('supports direct, dependencies, and both closures without leaking into sibling cousins', () => {
    const graph = buildImpactGraph(rushConfig, reader);

    const direct = computeImpact(graph, {
      scope: { kind: 'staged' },
      changedFiles: ['packages/ui/src/Button.tsx'],
      closure: 'direct',
    });
    expect(direct.packageNames).toEqual(['@scope/ui']);

    const deps = computeImpact(graph, {
      scope: { kind: 'staged' },
      changedFiles: ['packages/ui/src/Button.tsx'],
      closure: 'dependencies',
    });
    expect(deps.packageNames).toEqual([
      '@scope/base-rig',
      '@scope/core',
      '@scope/react-rig',
      '@scope/ui',
    ]);

    // `both` from `@scope/ui` reaches upstream (`core`, rigs) and downstream (`web-checkout`),
    // and must NOT bounce from `core` back down to unrelated cousin `billing-worker`.
    const both = computeImpact(graph, {
      scope: { kind: 'staged' },
      changedFiles: ['packages/ui/src/Button.tsx'],
      closure: 'both',
    });
    expect(both.packageNames).toEqual([
      '@scope/base-rig',
      '@scope/core',
      '@scope/react-rig',
      '@scope/ui',
      'web-checkout',
    ]);
    expect(both.packageNames).not.toContain('billing-worker');
  });

  it('treats deploy-*.json edits as scoped deploy-scenario changes while root triggers select all projects', () => {
    const graph = buildImpactGraph(rushConfig, reader);

    // Editing deploy-checkout.json alone does NOT fire repo-wide rootTriggers.
    const deployEdit = computeImpact(graph, {
      scope: { kind: 'staged' },
      changedFiles: ['common/config/rush/deploy-checkout.json'],
      closure: 'dependents',
      includeDeployScenarios: true,
      reader,
    });
    expect(deployEdit.rootTriggered).toBe(false);
    expect(deployEdit.packageNames).toEqual([]);
    expect(deployEdit.deployScenarios).toEqual([
      {
        name: 'checkout',
        configRelativePath: 'common/config/rush/deploy-checkout.json',
        deploymentProjectNames: ['web-checkout'],
        matchedProjectNames: ['web-checkout'],
        configChanged: true,
      },
    ]);

    // Editing pnpm-config.json (or pnpm-lock.yaml) DOES trigger repo-wide impact.
    const lockEdit = computeImpact(graph, {
      scope: { kind: 'staged' },
      changedFiles: ['common/config/rush/pnpm-config.json'],
      closure: 'direct',
      includeDeployScenarios: true,
      reader,
    });
    expect(lockEdit.rootTriggered).toBe(true);
    expect(lockEdit.rootTriggerFiles).toEqual(['common/config/rush/pnpm-config.json']);
    expect(lockEdit.packageNames).toHaveLength(projects.length);
    expect(lockEdit.deployScenarios?.map((s) => s.name)).toEqual([
      'checkout',
      'default',
      'default--explicit',
    ]);
  });

  it('applies --filter-script (ignoring empty "" scripts), --filter-tag, --filter-category, and ignoreGlobs', () => {
    const graph = buildImpactGraph(rushConfig, reader);

    const filtered = computeImpact(graph, {
      scope: { kind: 'staged' },
      changedFiles: [
        'packages/core/src/index.ts',
        'common/changes/@scope/core/fix.json',
        'docs/notes.md',
      ],
      closure: 'dependents',
      ignoreGlobs: ['common/changes/**'],
      filterScripts: ['_phase:typecheck'],
      filterTags: ['production'],
      filterCategories: ['apps'],
    });

    expect(filtered.ignoredFileCount).toBe(1);
    expect(filtered.unattributedFiles).toEqual(['docs/notes.md']);
    // web-checkout has `"_phase:typecheck": ""` (empty no-op), so only billing-worker matches!
    expect(filtered.packageNames).toEqual(['billing-worker']);
  });

  it('rejects malformed rig.json and deploy-*.json files with Usage exit code 2', () => {
    const badRig = memoryReader({ '/repo/packages/ui/config/rig.json': '{ bad' });
    expect(() => discoverRigEdges(projects, new Map([['@scope/react-rig', 1]]), badRig)).toThrow(
      /Invalid JSONC/,
    );

    const badDeploy = memoryReader(
      { '/repo/common/config/rush/deploy-x.json': '{"deploymentProjectNames": []}' },
      { '/repo/common/config/rush': ['deploy-x.json'] },
    );
    expect(() => discoverDeployScenarios('/repo', '/repo/common/config/rush', badDeploy)).toThrow(
      /deploymentProjectNames/,
    );
  });
});
