import fs from 'node:fs';
import path from 'node:path';
import { bench, describe } from 'vitest';
import { parseJsonDocument } from './jsonAst.js';
import { runManifestFormat, runManifestLint } from './run.js';
import { realTmpDir } from './testing/realTmpDir.js';
import {
  ExitCode,
  type PluginOptions,
  type ProcessResult,
  type ProcessRunner,
  type RushConfigurationLike,
} from './types.js';

// Speed of the plugin's in-process execution, sized like a large production Rush monorepo:
// 400 workspace projects connected by ~2,200 internal workspace dependencies.
// Child git invocations are answered from memory so CodSpeed simulation mode measures purely
// deterministic in-process instructions. Every benchmark workload is asserted once at collection
// time so a broken no-op can never masquerade as a speedup.

const PROJECT_COUNT = 400;
const OID_OLD = 'a'.repeat(40);
const OID_NEW = 'b'.repeat(40);

const CATEGORIES = [
  'react-components',
  'node-components',
  'tools',
  'react-apps',
  'node-apps',
  'design-system',
] as const;

interface SyntheticProject {
  packageName: string;
  projectFolder: string;
  shouldPublish: boolean;
  reviewCategory: string;
  rawManifest: string;
}

function buildMonorepoFixture(): {
  root: string;
  projects: SyntheticProject[];
  rushConfig: RushConfigurationLike;
  options: PluginOptions;
} {
  const root = realTmpDir('rush-manifest-lint-bench-');
  const projects: SyntheticProject[] = [];

  for (let i = 0; i < PROJECT_COUNT; i++) {
    const category = CATEGORIES[i % CATEGORIES.length]!;
    const isApp = category === 'react-apps' || category === 'node-apps';
    const baseName = `pkg-${String(i).padStart(3, '0')}`;
    const packageName = isApp ? baseName : `@acme/${baseName}`;
    const projectFolder = `${category}/${baseName}`;

    // ~5.5 internal workspace edges per package -> ~2,200 workspace edges across 400 packages!
    const internalDeps: Array<[string, string]> = [];
    for (let step = 1; step <= 6; step++) {
      const depIdx = i - step * 7;
      if (depIdx >= 0) {
        const depCat = CATEGORIES[depIdx % CATEGORIES.length]!;
        const depIsApp = depCat === 'react-apps' || depCat === 'node-apps';
        if (!depIsApp) {
          internalDeps.push([
            `@acme/pkg-${String(depIdx).padStart(3, '0')}`,
            // Every 50th project has a non-workspace peer range to exercise violation reporting!
            i % 50 === 49 && step === 1 ? '^1.2.0' : 'workspace:*',
          ]);
        }
      }
    }
    internalDeps.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const depsObj = Object.fromEntries([...internalDeps, ['react', '^19.0.0'], ['zod', '^4.6.7']]);
    // Every 25th manifest has out-of-order keys so `--all` format check exercises detection too.
    const messyOrder = i % 25 === 24;
    const manifestObj = messyOrder
      ? {
          version: '1.2.0',
          name: packageName,
          private: isApp,
          scripts: {
            '_phase:build': 'tsdown',
            '_phase:lint': 'oxlint .',
            '_phase:test': 'vitest run',
          },
          dependencies: {
            zod: '^4.6.7',
            react: '^19.0.0',
            ...Object.fromEntries(internalDeps),
          },
          devDependencies: {
            oxlint: '1.74.0',
            typescript: '7.0.2',
            vitest: '4.1.12',
          },
        }
      : {
          name: packageName,
          version: '1.2.0',
          private: isApp,
          scripts: {
            '_phase:build': 'tsdown',
            '_phase:lint': 'oxlint .',
            '_phase:test': 'vitest run',
          },
          dependencies: Object.fromEntries(
            Object.entries(depsObj).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          ),
          devDependencies: {
            oxlint: '1.74.0',
            typescript: '7.0.2',
            vitest: '4.1.12',
          },
        };

    const rawManifest = `${JSON.stringify(manifestObj, null, 2)}\n`;
    const absDir = path.join(root, projectFolder);
    fs.mkdirSync(absDir, { recursive: true });
    fs.writeFileSync(path.join(absDir, 'package.json'), rawManifest, 'utf8');

    projects.push({
      packageName,
      projectFolder,
      shouldPublish: !isApp,
      reviewCategory: isApp ? 'apps' : 'libraries',
      rawManifest,
    });
  }

  const rushConfig: RushConfigurationLike = {
    rushJsonFolder: root,
    rushConfigurationJson: {
      projects: projects.map((p) => ({
        packageName: p.packageName,
        projectFolder: p.projectFolder,
        shouldPublish: p.shouldPublish,
        reviewCategory: p.reviewCategory,
      })),
    },
  };

  const options: PluginOptions = {
    baseRef: 'origin/main',
    rules: {
      workspaceProtocol: {
        enabled: true,
        allowedForms: ['workspace:*', 'workspace:^', 'workspace:^version'],
      },
      noDuplicateKeys: true,
      forbiddenFields: {
        fields: [
          'packageManager',
          'workspaces',
          { field: 'config.sonarqube', reason: 'Use sonar.json' },
        ],
        scripts: ['prepare', 'postinstall'],
      },
      bannedDependencies: {
        packages: [
          { name: 'moment', reason: 'Use date-fns', replacement: 'date-fns' },
          { name: 'eslint-plugin-*', reason: 'Use oxlint' },
        ],
      },
      dependencyVersions: {
        constraints: [
          { dependency: 'typescript', sections: ['devDependencies'], minVersion: '5.8.0' },
          { dependency: 'vitest', sections: ['devDependencies'], minVersion: '4.0.0' },
        ],
      },
      packageNaming: {
        verifyRushJsonMatch: true,
        policies: [
          {
            projectFolders: ['react-apps/*', 'node-apps/*'],
            forbiddenScopes: ['@acme'],
            matchFolderBasename: true,
          },
          {
            projectFolders: [
              'react-components/*',
              'node-components/*',
              'tools/*',
              'design-system/*',
            ],
            requiredScope: '@acme',
          },
        ],
      },
      requiredScripts: {
        policies: [
          {
            scripts: ['_phase:build', '_phase:lint', '_phase:test'],
          },
        ],
      },
      sortOrder: true,
    },
  };

  return { root, projects, rushConfig, options };
}

const { root, projects, rushConfig, options } = buildMonorepoFixture();
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

function ok(stdout: Buffer | string = ''): ProcessResult {
  return { status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
}

const oneStagedDiff = Buffer.from(
  `:100644 100644 ${OID_OLD} ${OID_NEW} M\0${projects[0]!.projectFolder}/package.json\0`,
);
const nonManifestStagedDiff = Buffer.from(
  `:100644 100644 ${OID_OLD} ${OID_NEW} M\0${projects[0]!.projectFolder}/src/index.ts\0` +
    `:100644 100644 ${OID_OLD} ${OID_NEW} M\0${projects[1]!.projectFolder}/src/app.tsx\0`,
);

const fakeStagedOneManifest: ProcessRunner = (_bin, args) => {
  if (args.includes('--cached')) return ok(oneStagedDiff);
  if (args[0] === 'cat-file' && args[2] === OID_NEW) return ok(projects[0]!.rawManifest);
  throw new Error(`unexpected git call: ${args.join(' ')}`);
};

const fakeStagedZeroManifests: ProcessRunner = (_bin, args) => {
  if (args.includes('--cached')) return ok(nonManifestStagedDiff);
  throw new Error(`unexpected git call on zero-manifest fast path: ${args.join(' ')}`);
};

const quiet = { out: () => {}, err: () => {} };
const rawManifestTexts = projects.map((p) => p.rawManifest);

function expectEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

// Upfront invariant verification before benchmarking:
expectEqual(
  rawManifestTexts.every((raw) => parseJsonDocument(raw).ok),
  true,
  'all 400 synthetic manifests parse cleanly',
);
expectEqual(
  runManifestLint({
    rushConfiguration: rushConfig,
    scope: 'all',
    options,
    io: quiet,
  }),
  ExitCode.Violation,
  '400-project --all lint detects planted violations',
);
expectEqual(
  runManifestFormat({
    rushConfiguration: rushConfig,
    scope: 'all',
    check: true,
    options,
    io: quiet,
  }),
  ExitCode.Violation,
  '400-project --all format --check detects planted unsorted manifests',
);
expectEqual(
  runManifestLint({
    rushConfiguration: rushConfig,
    scope: 'staged',
    options,
    io: quiet,
    exec: fakeStagedOneManifest,
  }),
  ExitCode.Ok,
  '1-file --staged clean manifest passes',
);
expectEqual(
  runManifestLint({
    rushConfiguration: rushConfig,
    scope: 'staged',
    options,
    io: quiet,
    exec: fakeStagedZeroManifests,
  }),
  ExitCode.Ok,
  '0-manifest --staged fast-exit passes',
);

describe(`400-project monorepo (${PROJECT_COUNT} manifests)`, () => {
  bench('single-pass AST + duplicate-key parse across 400 manifests', () => {
    for (let i = 0; i < rawManifestTexts.length; i++) {
      parseJsonDocument(rawManifestTexts[i]!);
    }
  });

  bench('manifest-lint --all (all 8 rules + sortOrder)', () => {
    runManifestLint({
      rushConfiguration: rushConfig,
      scope: 'all',
      options,
      io: quiet,
    });
  });

  bench('manifest-format --all --check', () => {
    runManifestFormat({
      rushConfiguration: rushConfig,
      scope: 'all',
      check: true,
      options,
      io: quiet,
    });
  });
});

describe('pre-commit --staged fast paths', () => {
  bench('manifest-lint --staged (1 staged workspace package.json)', () => {
    runManifestLint({
      rushConfiguration: rushConfig,
      scope: 'staged',
      options,
      io: quiet,
      exec: fakeStagedOneManifest,
    });
  });

  bench('manifest-lint --staged (0 staged manifests fast-exit)', () => {
    runManifestLint({
      rushConfiguration: rushConfig,
      scope: 'staged',
      options,
      io: quiet,
      exec: fakeStagedZeroManifests,
    });
  });
});
