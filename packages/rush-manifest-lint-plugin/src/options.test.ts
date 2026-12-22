import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { readOptions } from './options.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaJson = JSON.parse(
  fs.readFileSync(
    path.join(packageRoot, 'schemas', 'rush-manifest-lint-plugin.schema.json'),
    'utf8',
  ),
) as Record<string, unknown>;

const ajv = new Ajv2020({ allErrors: true, strict: true });
const validateSchema = ajv.compile(schemaJson);

describe('readOptions and JSON Schema parity', () => {
  const validConfigs: Array<[string, Record<string, unknown>]> = [
    ['empty object', {}],
    [
      'comprehensive production config',
      {
        $schema: './node_modules/@butshouldwe/rush-manifest-lint-plugin/schema.json',
        baseRef: 'origin/main',
        defaultScope: 'staged',
        partiallyStaged: 'index',
        exclude: ['common/archived-fixtures/**'],
        rules: {
          workspaceProtocol: {
            enabled: true,
            sections: ['dependencies', 'devDependencies', 'peerDependencies'],
            allowedForms: ['workspace:*', 'workspace:^', 'workspace:^version'],
            exemptions: [
              {
                package: '@scope/legacy-*',
                dependency: '@scope/published-only',
                section: 'peerDependencies',
                reason: 'Published standalone peer range',
              },
            ],
          },
          noDuplicateKeys: true,
          forbiddenFields: {
            fields: [
              'packageManager',
              'workspaces',
              {
                field: 'config.qualityReport',
                reason: 'Migrate to config/quality.json',
                allowPackages: ['@scope/legacy-quality'],
              },
            ],
            scripts: [
              'preinstall',
              {
                script: 'postinstall',
                reason: 'Lifecycle scripts break frozen installs',
                allowPackages: ['@scope/native-addon'],
              },
            ],
          },
          bannedDependencies: {
            packages: [
              {
                name: 'moment',
                reason: 'Legacy bundle weight',
                replacement: 'date-fns',
                sections: ['dependencies', 'peerDependencies'],
                allowPackages: ['legacy-app'],
              },
            ],
          },
          dependencyVersions: {
            constraints: [
              {
                dependency: 'typescript',
                sections: ['devDependencies'],
                minVersion: '5.8.0',
              },
              {
                dependency: '@rushstack/rush-sdk',
                exactVersion: '5.182.1',
                pinExact: true,
              },
              {
                dependency: 'react',
                sections: ['peerDependencies'],
                requireMatchingIn: {
                  section: 'devDependencies',
                  mode: 'compatible',
                },
              },
            ],
          },
          packageNaming: {
            verifyRushJsonMatch: true,
            policies: [
              {
                projectFolders: ['web-demos/*', 'worker-demos/*'],
                forbiddenScopes: ['@acme'],
                matchFolderBasename: true,
                reason: 'Deployed apps must be unscoped',
              },
              {
                projectFolders: ['packages/*'],
                requiredScope: '@butshouldwe',
                pattern: '^@butshouldwe/rush-[a-z0-9-]+-plugin$',
              },
              {
                projectFolders: ['apps/*'],
                requiredScope: null,
              },
            ],
          },
          requiredScripts: {
            policies: [
              {
                projectFolders: ['packages/*'],
                shouldPublish: true,
                scripts: ['_phase:build', '_phase:test', '_phase:lint'],
                allowEmpty: false,
              },
            ],
          },
          sortOrder: {
            enabled: true,
            topLevelOrder: ['name', 'version', 'scripts', 'dependencies', 'devDependencies'],
            sortObjectKeys: ['dependencies', 'devDependencies'],
          },
        },
      },
    ],
    [
      'boolean rule toggles',
      {
        rules: {
          workspaceProtocol: false,
          noDuplicateKeys: false,
          packageNaming: false,
          sortOrder: true,
        },
      },
    ],
  ];

  it.each(validConfigs)(
    'accepts valid config (%s) in both Ajv2020 and readOptions',
    (_name, cfg) => {
      expect(validateSchema(cfg), JSON.stringify(validateSchema.errors)).toBe(true);
      const parsed = readOptions(cfg);
      expect(parsed.ok, parsed.ok ? '' : parsed.problems.join('; ')).toBe(true);
    },
  );

  const invalidConfigs: Array<[string, unknown, string]> = [
    ['array root', [], 'JSON object'],
    ['unknown top-level key', { unknownKey: true }, 'unknown option "unknownKey"'],
    ['empty baseRef', { baseRef: '' }, '"baseRef" must be a non-empty string'],
    ['invalid defaultScope', { defaultScope: 'everything' }, '"defaultScope" must be one of'],
    ['invalid partiallyStaged', { partiallyStaged: 'clobber' }, '"partiallyStaged" must be one of'],
    ['duplicate exclude globs', { exclude: ['a/**', 'a/**'] }, 'duplicate entries'],
    ['unknown rule key', { rules: { noConsole: true } }, 'unknown property "noConsole"'],
    [
      'invalid workspaceProtocol form',
      { rules: { workspaceProtocol: { allowedForms: ['workspace:>=1.0.0'] } } },
      'allowedForms',
    ],
    [
      'bannedDependency missing reason',
      { rules: { bannedDependencies: { packages: [{ name: 'lodash' }] } } },
      'reason is required',
    ],
    [
      'invalid minVersion range instead of exact semver',
      {
        rules: {
          dependencyVersions: { constraints: [{ dependency: 'ts', minVersion: '^5.0.0' }] },
        },
      },
      'minVersion must be a valid exact SemVer',
    ],
    [
      'invalid scope syntax in packageNaming',
      { rules: { packageNaming: { policies: [{ requiredScope: 'acme' }] } } },
      'requiredScope must be a valid "@scope"',
    ],
    [
      'empty requiredScripts array',
      { rules: { requiredScripts: { policies: [{ scripts: [] }] } } },
      'at least 1 item',
    ],
  ];

  it.each(invalidConfigs)(
    'rejects invalid config (%s) in both Ajv2020 and readOptions',
    (_name, cfg, expectedProblem) => {
      expect(validateSchema(cfg)).toBe(false);
      const parsed = readOptions(cfg);
      expect(parsed.ok).toBe(false);
      if (parsed.ok) return;
      expect(parsed.problems.join('; ')).toContain(expectedProblem);
    },
  );

  it('additionally rejects invalid regular expressions in packageNaming.pattern', () => {
    const parsed = readOptions({
      rules: {
        packageNaming: {
          policies: [{ pattern: '[unclosed-group' }],
        },
      },
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.problems[0]).toContain('not a valid regular expression');
  });

  it('accepts undefined as empty defaults', () => {
    expect(readOptions(undefined)).toEqual({ ok: true, options: {} });
  });
});
