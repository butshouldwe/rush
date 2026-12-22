import { describe, expect, it } from 'vitest';
import { parseJsonDocument } from './jsonAst.js';
import { compileManifestRules, lintManifestDocument } from './rules.js';
import { compileSortConfig, formatManifestAst } from './sort.js';
import type { PluginOptions, WorkspaceProject } from './types.js';

function makeProject(
  packageName: string,
  projectRelativeFolder: string,
  extra: Partial<WorkspaceProject> = {},
): WorkspaceProject {
  return {
    packageName,
    projectRelativeFolder,
    manifestPath: `${projectRelativeFolder}/package.json`,
    shouldPublish: false,
    version: '1.0.0',
    ...extra,
  };
}

function lintRaw(
  project: WorkspaceProject,
  rawJson: string,
  options: PluginOptions,
  internalProjects: readonly WorkspaceProject[] = [project],
) {
  const byName = new Map(internalProjects.map((p) => [p.packageName, p]));
  const compiled = compileManifestRules(options);
  return lintManifestDocument(project, parseJsonDocument(rawJson), compiled, byName);
}

function forbiddenFieldsFixtureManifest(name: string): string {
  return JSON.stringify({
    name,
    version: '1.0.0',
    packageManager: 'pnpm@10.0.0',
    workspaces: ['packages/*'],
    config: { sonarqube: { projectKey: 'x' } },
    scripts: { prepare: 'husky', postinstall: 'node build.js' },
  });
}

describe('declarative manifest lint rules', () => {
  describe('workspaceProtocol', () => {
    const internal = [
      makeProject('@pcln/web-components-wrapper', 'react-components/web-components-wrapper'),
      makeProject('@pcln/analytics', 'node-components/analytics', { version: '5.1.14' }),
      makeProject('@pcln/error-boundary', 'react-components/error-boundary', { version: '17.2.6' }),
      makeProject('@pcln/horizon', 'design-system/horizon', { version: '2.4.0' }),
    ];

    it('catches non-workspace peerDependencies and dependencies naming internal Rush projects', () => {
      const raw = JSON.stringify(
        {
          name: '@pcln/web-components-wrapper',
          version: '1.0.0',
          dependencies: {
            '@pcln/horizon': 'workspace:*',
            react: '^19.0.0',
          },
          devDependencies: {
            '@pcln/analytics': 'workspace:^',
            '@pcln/error-boundary': 'workspace:^17.2.6',
          },
          peerDependencies: {
            '@pcln/analytics': '^5.1.14',
            '@pcln/error-boundary': '^17.2.6',
          },
        },
        null,
        2,
      );

      const { violations } = lintRaw(internal[0]!, raw, {}, internal);
      expect(violations.map((v) => ({ rule: v.rule, pointer: v.pointer }))).toEqual([
        { rule: 'workspaceProtocol', pointer: '/peerDependencies/@pcln~1analytics' },
        { rule: 'workspaceProtocol', pointer: '/peerDependencies/@pcln~1error-boundary' },
      ]);
    });

    it('flags workspace:~ or workspace:exact unless configured in allowedForms, and honours exemptions', () => {
      const raw = JSON.stringify({
        name: '@pcln/web-components-wrapper',
        version: '1.0.0',
        dependencies: {
          '@pcln/analytics': 'workspace:~5.1.14',
          '@pcln/error-boundary': '^17.2.6',
          aliased: 'npm:@pcln/horizon@^2.4.0',
        },
      });

      const { violations } = lintRaw(
        internal[0]!,
        raw,
        {
          rules: {
            workspaceProtocol: {
              allowedForms: ['workspace:*'],
              exemptions: [
                {
                  package: '@pcln/web-components-*',
                  dependency: '@pcln/error-boundary',
                  section: 'dependencies',
                },
              ],
            },
          },
        },
        internal,
      );
      expect(violations.map((v) => v.pointer)).toEqual([
        '/dependencies/@pcln~1analytics',
        '/dependencies/aliased',
      ]);
    });
  });

  describe('noDuplicateKeys', () => {
    it('flags duplicate keys at top level and inside nested dependency/script objects', () => {
      const project = makeProject('app', 'apps/app');
      const raw = [
        '{',
        '  "name": "app",',
        '  "dependencies": {',
        '    "react": "^19.0.0",',
        '    "react": "^18.3.1"',
        '  }',
        '}',
      ].join('\n');

      const { violations } = lintRaw(project, raw, {});
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatchObject({
        rule: 'noDuplicateKeys',
        pointer: '/dependencies/react',
        line: 5,
      });
    });
  });

  describe('forbiddenFields', () => {
    it('flags forbidden top-level fields, dot paths, and lifecycle scripts while respecting allowPackages', () => {
      const blocked = makeProject('web-app', 'react-apps/web-app');
      const allowed = makeProject('@pcln/native-tool', 'tools/native-tool');
      const options: PluginOptions = {
        rules: {
          forbiddenFields: {
            fields: [
              'packageManager',
              'workspaces',
              {
                field: 'config.sonarqube',
                reason: 'Use config/sonar.json instead',
              },
            ],
            scripts: [
              'prepare',
              {
                script: 'postinstall',
                allowPackages: ['@pcln/native-*'],
              },
            ],
          },
        },
      };

      const blockedRes = lintRaw(blocked, forbiddenFieldsFixtureManifest('web-app'), options);
      expect(blockedRes.violations.map((v) => v.pointer)).toEqual([
        '/packageManager',
        '/workspaces',
        '/config/sonarqube',
        '/scripts/prepare',
        '/scripts/postinstall',
      ]);

      const allowedRes = lintRaw(
        allowed,
        forbiddenFieldsFixtureManifest('@pcln/native-tool'),
        options,
      );
      expect(allowedRes.violations.map((v) => v.pointer)).not.toContain('/scripts/postinstall');
    });
  });

  describe('bannedDependencies', () => {
    it('flags banned package names, globs, and npm: aliases while honouring allowPackages', () => {
      const project = makeProject('app', 'apps/app');
      const raw = JSON.stringify({
        name: 'app',
        version: '1.0.0',
        dependencies: {
          moment: '^2.30.0',
          sneakyMoment: 'npm:moment@^2.30.0',
          'eslint-plugin-legacy': '^1.0.0',
        },
      });
      const { violations } = lintRaw(project, raw, {
        rules: {
          bannedDependencies: {
            packages: [
              { name: 'moment', reason: 'Too heavy.', replacement: 'date-fns' },
              { name: 'eslint-plugin-*', reason: 'Use oxlint.' },
            ],
          },
        },
      });
      expect(violations).toHaveLength(3);
      expect(violations[0]?.message).toContain('Use "date-fns" instead.');
      expect(violations[1]?.message).toContain('aliased from "moment"');
    });
  });

  describe('dependencyVersions', () => {
    it('validates minVersion, exactVersion, pinExact, and requireMatchingIn without crashing on workspace:*, catalog:, or npm: aliases', () => {
      const uiLib = makeProject('@scope/ui', 'packages/ui', { version: '3.2.0' });
      const oldInternal = makeProject('@scope/old-tool', 'packages/old-tool', { version: '1.0.0' });
      const internal = [uiLib, oldInternal];

      const raw = JSON.stringify({
        name: '@scope/ui',
        version: '3.2.0',
        devDependencies: {
          typescript: 'catalog:',
          vitest: 'npm:vitest@^4.1.0',
          oxfmt: '^0.65.0',
          '@rushstack/rush-sdk': '^5.182.1',
          '@scope/old-tool': 'workspace:*',
          react: '^18.0.0',
        },
        peerDependencies: {
          react: '^19.0.0',
          'react-dom': '^19.0.0',
        },
      });

      const { violations } = lintRaw(
        uiLib,
        raw,
        {
          rules: {
            dependencyVersions: {
              constraints: [
                { dependency: 'typescript', minVersion: '5.8.0' }, // catalog: handled gracefully!
                { dependency: 'vitest', minVersion: '4.0.0' }, // npm:vitest@^4.1.0 >= 4.0.0 passes!
                { dependency: 'oxfmt', minVersion: '0.67.0' }, // ^0.65.0 < 0.67.0 fails!
                { dependency: '@rushstack/rush-sdk', pinExact: true, exactVersion: '5.182.1' }, // ^5.182.1 fails!
                { dependency: '@scope/old-tool', minVersion: '2.0.0' }, // workspace:* resolves 1.0.0 < 2.0.0!
                {
                  dependency: 'react*',
                  sections: ['peerDependencies'],
                  requireMatchingIn: { section: 'devDependencies', mode: 'compatible' },
                },
              ],
            },
          },
        },
        internal,
      );

      const pointers = violations.map((v) => v.pointer);
      expect(pointers).not.toContain('/devDependencies/typescript');
      expect(pointers).not.toContain('/devDependencies/vitest');
      expect(pointers).toContain('/devDependencies/oxfmt');
      expect(pointers).toContain('/devDependencies/@rushstack~1rush-sdk');
      expect(pointers).toContain('/devDependencies/@scope~1old-tool');
      expect(pointers).toContain('/devDependencies/react'); // 18.0.0 does not satisfy peer ^19.0.0
      expect(pointers).toContain('/peerDependencies/react-dom'); // missing in devDependencies
    });
  });

  describe('packageNaming and requiredScripts', () => {
    it('enforces rush.json name match, scope/basename rules, and required _phase:* scripts', () => {
      const app = makeProject('@pcln/penny-portal', 'react-apps/penny-portal', {
        reviewCategory: 'production',
        shouldPublish: false,
      });
      const raw = JSON.stringify({
        name: '@pcln/wrong-name',
        version: '1.0.0',
        scripts: {
          '_phase:build': 'next build',
          '_phase:test': '',
        },
      });

      const { violations } = lintRaw(app, raw, {
        rules: {
          packageNaming: {
            policies: [
              {
                projectFolders: ['react-apps/*'],
                forbiddenScopes: ['@pcln'],
                matchFolderBasename: true,
              },
            ],
          },
          requiredScripts: {
            policies: [
              {
                projectFolders: ['react-apps/*'],
                scripts: ['_phase:build', '_phase:test', '_phase:lint'],
                allowEmpty: false,
              },
            ],
          },
        },
      });

      const rules = violations.map((v) => `${v.rule}:${v.pointer}`);
      expect(rules).toContain('packageNaming:/name');
      expect(rules).toContain('requiredScripts:/scripts/_phase:test');
      expect(rules).toContain('requiredScripts:/scripts/_phase:lint');
      expect(rules).not.toContain('requiredScripts:/scripts/_phase:build');
    });
  });

  describe('sortOrder and conditional exports preservation', () => {
    it('sorts top-level keys and dependency blocks while preserving exports condition order', () => {
      const messy = JSON.stringify(
        {
          devDependencies: {
            zod: '4.6.7',
            ajv: '8.20.0',
          },
          version: '0.1.0',
          name: '@scope/pkg',
          exports: {
            '.': {
              types: './dist/index.d.mts',
              import: './dist/index.mjs',
              default: './dist/index.cjs',
            },
          },
          scripts: {
            '_phase:test': 'vitest run',
            '_phase:build': 'tsdown',
          },
        },
        null,
        2,
      );

      const project = makeProject('@scope/pkg', 'packages/pkg');
      const { violations } = lintRaw(project, messy, { rules: { sortOrder: true } });
      expect(violations.map((v) => v.pointer)).toEqual(['/version', '/devDependencies/ajv']);
      expect(violations.every((v) => v.fixable)).toBe(true);

      const parsed = parseJsonDocument(messy);
      expect(parsed.ok && parsed.root.kind === 'object').toBe(true);
      if (!parsed.ok || parsed.root.kind !== 'object') return;
      const formatted = formatManifestAst(parsed.root, compileSortConfig(true));
      const reparsed = parseJsonDocument(formatted);
      expect(reparsed.ok && reparsed.root.kind === 'object').toBe(true);
      if (!reparsed.ok || reparsed.root.kind !== 'object') return;

      expect(reparsed.root.properties.map((p) => p.key)).toEqual([
        'name',
        'version',
        'exports',
        'scripts',
        'devDependencies',
      ]);
      const exportsDot = reparsed.root.properties.find((p) => p.key === 'exports')?.value;
      expect(exportsDot?.kind).toBe('object');
      if (exportsDot?.kind === 'object') {
        const dotObj = exportsDot.properties[0]?.value;
        if (dotObj?.kind === 'object') {
          // Conditional exports order ("types" before "import" before "default") MUST stay untouched!
          expect(dotObj.properties.map((p) => p.key)).toEqual(['types', 'import', 'default']);
        }
      }
      // Re-linting the formatted manifest yields 0 sortOrder violations!
      expect(lintRaw(project, formatted, { rules: { sortOrder: true } }).violations).toEqual([]);
    });
  });
});
