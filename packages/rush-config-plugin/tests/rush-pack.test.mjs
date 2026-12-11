// The built-in rush: domains, run by a real Rush: the version this repository pins, which
// `node common/scripts/install-run-rush.js install` puts in common/temp/install-run. The tests
// pass it in, as Rush passes itself to the plugin; the client never loads one by itself.
import { beforeAll, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { parse } from 'jsonc-parser';
import { createClient } from '../dist/index.js';
import { cli, fixture, scratch } from './support.mjs';

const repository = path.resolve(import.meta.dirname, '../../..');
const rushVersion = parse(fs.readFileSync(path.join(repository, 'rush.json'), 'utf8')).rushVersion;
const installRun = path.join(
  repository,
  'common/temp/install-run',
  `@microsoft+rush@${rushVersion}`,
);
const rushLibFolder = path.join(installRun, 'node_modules/@microsoft/rush-lib');
let rushLib;

beforeAll(() => {
  if (!fs.existsSync(path.join(rushLibFolder, 'package.json')))
    throw new Error(
      `Rush ${rushVersion} is not installed in ${installRun}: run node common/scripts/install-run-rush.js install`,
    );
  rushLib = createRequire(import.meta.url)(rushLibFolder);
});

/** Runs the command line as `rush config-*` does: in one process, with the running Rush. */
function underRush(cwd, args) {
  const script = `
    import { createRequire } from 'node:module';
    import { run } from ${JSON.stringify(path.resolve(import.meta.dirname, '../dist/run.js'))};
    const rushLib = createRequire(import.meta.url)(${JSON.stringify(rushLibFolder)});
    process.exitCode = await run(${JSON.stringify(args)}, { invokedFolder: process.cwd(), rushLib });
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    encoding: 'utf8',
  });
}

const scripts = { '_phase:build': 'tsc', '_phase:test': 'vitest' };

/**
 * A Rush repository with no registry, three projects and one phased command, and a client given
 * the pinned Rush (`engine: false`: none). Every file is valid until a test plants a defect.
 */
function rushRepo(options = {}) {
  const root = scratch('config-rush-pack-');
  const put = (file, value) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(value));
  };
  put('rush.json', {
    rushVersion,
    pnpmVersion: '10.24.0',
    projects: [
      { packageName: '@example/app', projectFolder: 'apps/app' },
      { packageName: '@example/lib', projectFolder: 'libs/lib' },
      { packageName: '@example/tool', projectFolder: 'tools/tool' },
    ],
  });
  put('apps/app/package.json', { name: '@example/app', version: '1.0.0', scripts });
  put('libs/lib/package.json', { name: '@example/lib', version: '1.0.0', scripts });
  // Runs only _phase:build: its _phase:test is a no-op, which Rush does not check.
  put('tools/tool/package.json', {
    name: '@example/tool',
    version: '1.0.0',
    scripts: { '_phase:build': 'tsc' },
  });
  put('common/config/rush/command-line.json', {
    commands: [
      {
        commandKind: 'phased',
        name: 'verify',
        summary: 'Build and test',
        phases: ['_phase:build', '_phase:test'],
        enableParallelism: true,
      },
    ],
    phases: [
      { name: '_phase:build' },
      { name: '_phase:test', dependencies: { self: ['_phase:build'] } },
    ],
  });
  put('apps/app/config/rush-project.json', {
    operationSettings: [
      { operationName: '_phase:build', outputFolderNames: ['lib'] },
      { operationName: '_phase:test', outputFolderNames: ['coverage'] },
    ],
  });
  put('common/config/rush/deploy.json', {
    deploymentProjectNames: ['@example/app'],
    projectSettings: [
      { projectName: '@example/app', additionalProjectsToInclude: ['@example/lib'] },
    ],
  });
  return {
    root,
    put,
    client: createClient(options.engine === false ? { root } : { root, rushLib }),
  };
}

const codes = (result) => result.diagnostics.map((d) => d.code);

test('a repository with no registry validates its Rush configuration straight away', async () => {
  const r = rushRepo();
  const result = await r.client.validate();
  expect(result).toMatchObject({ valid: true, diagnostics: [] });
  expect(result.evaluated).toEqual([
    { project: '@example/app', domain: 'rush:rush-project' },
    { project: '@example/lib', domain: 'rush:rush-project' },
    { project: '@example/tool', domain: 'rush:rush-project' },
    { domain: 'rush:deploy', file: path.join(r.root, 'common/config/rush/deploy.json') },
  ]);
  // lib and tool have no rush-project.json: Rush treats it as optional, and nothing was checked.
  expect(result.counts).toEqual({ selected: 4, passed: 2, failed: 0, absent: 2 });
  expect(result.absent).toEqual([
    { project: '@example/lib', domain: 'rush:rush-project' },
    { project: '@example/tool', domain: 'rush:rush-project' },
  ]);
});

test('built-in targets that all lack a document check nothing, and requirePresent leaves them absent', async () => {
  const r = rushRepo();
  fs.rmSync(path.join(r.root, 'apps/app/config/rush-project.json'));
  fs.rmSync(path.join(r.root, 'common/config/rush/deploy.json'));
  const result = await r.client.validate();
  expect(result).toMatchObject({
    valid: false,
    counts: { selected: 3, passed: 0, failed: 0, absent: 3 },
  });
  expect(codes(result)).toEqual(['NOTHING_VALIDATED']);
  // requirePresent is for registered domains: asking every project for a rush-project.json
  // would be wrong advice, because Rush never requires one.
  const required = await r.client.validate({ requirePresent: true, allowEmpty: true });
  expect(required).toMatchObject({
    valid: true,
    counts: { selected: 3, passed: 0, failed: 0, absent: 3 },
  });
  expect(codes(required)).toEqual([]);
});

test('operation settings that no phase defines are reported; Rush ignores them silently', async () => {
  const r = rushRepo();
  r.put('apps/app/config/rush-project.json', {
    operationSettings: [
      { operationName: '_phase:build', outputFolderNames: ['lib'] },
      { operationName: '_phase:biuld', outputFolderNames: ['dist'] },
      // Sharded phases read `<phase>:shard`; that name is real.
      { operationName: '_phase:test:shard', outputFolderNames: ['coverage'] },
    ],
  });
  const result = await r.client.validate();
  expect(result.valid).toBe(false);
  expect(result.diagnostics).toEqual([
    expect.objectContaining({
      code: 'RUSH_PROJECT_UNKNOWN_OPERATION',
      project: '@example/app',
      domain: 'rush:rush-project',
      file: path.join(r.root, 'apps/app/config/rush-project.json'),
      message: expect.stringContaining('"_phase:biuld"'),
      nextAction: expect.stringContaining('_phase:build, _phase:test'),
    }),
  ]);
  // The defect fails app's target only: deploy.json still passes, and lib and tool stay absent.
  expect(result.counts).toEqual({ selected: 4, passed: 1, failed: 1, absent: 2 });
});

test('an unknown operation inherited from a rig is a warning: rigs serve other repositories too', async () => {
  const r = rushRepo();
  // An installed rig whose profile names a phase only the rig's other repositories define. (Not
  // `build`: this repository keeps Rush's default bulk build, whose synthetic phase is `build`.)
  r.put('libs/lib/config/rig.json', { rigPackageName: '@example/shared-rig' });
  r.put('libs/lib/node_modules/@example/shared-rig/package.json', {
    name: '@example/shared-rig',
    version: '1.0.0',
  });
  r.put('libs/lib/node_modules/@example/shared-rig/profiles/default/config/rush-project.json', {
    operationSettings: [
      { operationName: '_phase:lint', outputFolderNames: ['temp/lint'] },
      { operationName: '_phase:build', outputFolderNames: ['lib'] },
    ],
  });
  const result = await r.client.validate({ projects: ['@example/lib'] });
  expect(result.valid).toBe(true);
  expect(result.diagnostics).toEqual([
    expect.objectContaining({
      code: 'RUSH_PROJECT_UNKNOWN_OPERATION',
      severity: 'warning',
      project: '@example/lib',
      file: path.join(r.root, 'libs/lib/config/rig.json'),
      message: expect.stringMatching(/inherited from the rig.*"_phase:lint"/),
    }),
  ]);
});

test('overlapping outputs of phases one command runs fail as Rush would fail that command', async () => {
  const r = rushRepo();
  const overlap = {
    operationSettings: [
      { operationName: '_phase:build', outputFolderNames: ['lib'] },
      { operationName: '_phase:test', outputFolderNames: ['lib'] },
    ],
  };
  r.put('apps/app/config/rush-project.json', overlap);
  // The same file in a project whose _phase:test is a no-op: Rush checks only phases that run.
  r.put('tools/tool/config/rush-project.json', overlap);
  const result = await r.client.validate({ domains: ['rush:rush-project'] });
  expect(result.diagnostics).toEqual([
    expect.objectContaining({
      code: 'RUSH_PROJECT_PHASE_CONFLICT',
      project: '@example/app',
      message: expect.stringContaining('outputFolderNames'),
    }),
  ]);
});

test('a rush-project.json that Rush refuses reports Rush’s own schema error', async () => {
  const r = rushRepo();
  r.put('libs/lib/config/rush-project.json', {
    operationSettings: [{ operationName: '_phase:build', outputFolderNames: 'lib' }],
  });
  const result = await r.client.validate({ projects: ['@example/lib'] });
  expect(result.valid).toBe(false);
  expect(result.diagnostics).toEqual([
    expect.objectContaining({
      code: 'RUSH_PROJECT_INVALID',
      project: '@example/lib',
      message: expect.stringContaining('outputFolderNames'),
    }),
  ]);
  // A project filter leaves out the repository-scope domain.
  expect(result.evaluated).toEqual([{ project: '@example/lib', domain: 'rush:rush-project' }]);
});

test('a rig or extends package that is not installed is a check that cannot run, not a defect', async () => {
  const r = rushRepo();
  r.put('libs/lib/config/rig.json', { rigPackageName: '@example/missing-rig' });
  r.put('apps/app/config/rush-project.json', {
    extends: '@example/missing-rig/profiles/default/config/rush-project.json',
  });
  const result = await r.client.validate({ domains: ['rush:rush-project'] });
  expect(result.valid).toBe(false);
  expect(
    result.diagnostics.map(({ code, severity, project }) => [code, severity, project]),
  ).toEqual([
    ['RUSH_PROJECT_NOT_INSTALLED', 'skipped', '@example/app'],
    ['RUSH_PROJECT_NOT_INSTALLED', 'skipped', '@example/lib'],
  ]);
  expect(result.diagnostics[1].nextAction).toMatch(/^Run rush install/);
});

test('deploy scenarios: unknown projects anywhere in the scenario, and names --scenario cannot select', async () => {
  const r = rushRepo();
  r.put('common/config/rush/deploy.json', {
    deploymentProjectNames: ['@example/app', '@example/missing'],
    projectSettings: [
      { projectName: '@example/app', additionalProjectsToInclude: ['@example/gone'] },
    ],
  });
  r.put('common/config/rush/deploy-Bad_Name.json', { deploymentProjectNames: ['@example/app'] });
  const result = await r.client.validate({ domains: ['rush:deploy'] });
  expect(result.valid).toBe(false);
  expect(
    result.diagnostics.map(({ code, file, pointer }) => [code, path.basename(file), pointer]),
  ).toEqual([
    ['DEPLOY_SCENARIO_NAME', 'deploy-Bad_Name.json', undefined],
    ['DEPLOY_PROJECT_UNKNOWN', 'deploy.json', '/deploymentProjectNames/1'],
    ['DEPLOY_PROJECT_UNKNOWN', 'deploy.json', '/projectSettings/0/additionalProjectsToInclude/0'],
  ]);
});

test('a deploy scenario Rush refuses to load', async () => {
  const r = rushRepo();
  r.put('common/config/rush/deploy.json', { deploymentProjectNames: ['@example/app'], extra: 1 });
  const result = await r.client.validate({ domains: ['rush:deploy'] });
  expect(codes(result)).toEqual(['DEPLOY_SCENARIO_INVALID']);
});

test('registered domains and the built-in ones run in one validation', async () => {
  const f = fixture();
  fs.writeFileSync(
    path.join(f.root, 'rush.json'),
    JSON.stringify({
      rushVersion,
      pnpmVersion: '10.24.0',
      projects: [{ packageName: '@example/app', projectFolder: 'apps/app' }],
    }),
  );
  f.put('common/config/rush/command-line.json', {});
  f.put('apps/app/config/rush-project.json', {
    operationSettings: [{ operationName: 'nope', outputFolderNames: ['lib'] }],
  });
  const client = createClient({ root: f.root, rushLib });
  const result = await client.validate();
  expect(result.evaluated).toEqual([
    { project: '@example/app', domain: 'tool' },
    { project: '@example/app', domain: 'rush:rush-project' },
  ]);
  expect(codes(result)).toEqual(['RUSH_PROJECT_UNKNOWN_OPERATION']);
  // One outcome per target, whichever kind of domain it belongs to.
  expect(result.counts).toEqual({ selected: 2, passed: 1, failed: 1, absent: 0 });
  const discovered = await client.discover();
  expect(
    discovered.builtIn.map(({ name, available, rushVersion: version }) => [
      name,
      available,
      version,
    ]),
  ).toEqual([
    ['rush:rush-project', true, rushVersion],
    ['rush:deploy', true, rushVersion],
  ]);
});

test('without a Rush the built-in domains say to run through Rush', async () => {
  const r = rushRepo({ engine: false });
  await expect(r.client.validate()).rejects.toMatchObject({
    diagnostics: [
      expect.objectContaining({
        code: 'EMPTY_SELECTION',
        nextAction: expect.stringContaining('rush config-validate'),
      }),
    ],
  });
  await expect(r.client.validate({ domains: ['rush:deploy'] })).rejects.toMatchObject({
    diagnostics: [
      expect.objectContaining({
        code: 'RUSH_ENGINE_UNAVAILABLE',
        message: expect.stringContaining('No Rush is running this command'),
        nextAction: expect.stringContaining('rush config-validate'),
      }),
    ],
  });
  const discovered = await r.client.discover();
  expect(discovered.domains).toEqual([]);
  expect(discovered.builtIn[0]).toMatchObject({ name: 'rush:rush-project', available: false });
});

test('the binary never loads a Rush from the repository it reads', () => {
  const r = rushRepo({ engine: false });
  // A rush-lib in the repository's install-run folder that leaves a mark when it runs.
  const planted = path.join(
    r.root,
    'common/temp/install-run',
    `@microsoft+rush@${rushVersion}`,
    'node_modules/@microsoft/rush-lib',
  );
  const mark = path.join(r.root, 'ran');
  fs.mkdirSync(planted, { recursive: true });
  fs.writeFileSync(
    path.join(planted, 'package.json'),
    JSON.stringify({ name: '@microsoft/rush-lib', version: rushVersion, main: 'index.js' }),
  );
  fs.writeFileSync(
    path.join(planted, 'index.js'),
    `require('node:fs').writeFileSync(${JSON.stringify(mark)}, '');\nexports.Rush = { version: ${JSON.stringify(rushVersion)} };\n`,
  );
  // The positive control: loading it does leave the mark.
  createRequire(import.meta.url)(planted);
  expect(fs.existsSync(mark)).toBe(true);
  fs.rmSync(mark);
  expect(cli(r, ['discover', '--root', r.root]).envelope.data.builtIn[0].available).toBe(false);
  const { status, envelope } = cli(r, [
    'validate',
    '--domain',
    'rush:rush-project',
    '--root',
    r.root,
  ]);
  expect(status).toBe(2);
  expect(envelope.diagnostics.map((d) => d.code)).toEqual(['RUSH_ENGINE_UNAVAILABLE']);
  expect(fs.existsSync(mark)).toBe(false);
});

test('built-in domains have no resolved value: get and authoring say to validate them', async () => {
  const r = rushRepo();
  for (const call of [
    () => r.client.get({ project: '@example/app', domain: 'rush:rush-project' }),
    () =>
      r.client.previewEdits({
        requestVersion: 1,
        edits: [
          {
            project: '@example/app',
            domain: 'rush:rush-project',
            operation: 'unset',
            pointer: '/x',
          },
        ],
      }),
  ])
    // eslint-disable-next-line no-await-in-loop -- Two independent calls, asserted in order.
    await expect(call()).rejects.toMatchObject({
      diagnostics: [
        expect.objectContaining({
          code: 'BUILT_IN_DOMAIN',
          nextAction: 'Validate it with validate --domain rush:rush-project',
        }),
      ],
    });
});

test('a Rush without the loaders outside its public API fails closed, naming what is missing', async () => {
  // CommandLineConfiguration and DeployScenarioConfiguration are reached through _RushInternals
  // (@internal); RushProjectConfiguration is @alpha. RushConfiguration is @public.
  const r = rushRepo();
  const partial = { Rush: rushLib.Rush, RushConfiguration: rushLib.RushConfiguration };
  const result = await createClient({ root: r.root, rushLib: partial }).validate();
  expect(result.valid).toBe(false);
  expect(result.diagnostics).toEqual([
    expect.objectContaining({
      domain: 'rush:rush-project',
      code: 'RUSH_CHECK_UNAVAILABLE',
      severity: 'skipped',
      message: `The phase checks did not run: Rush ${rushVersion} does not expose CommandLineConfiguration`,
    }),
    expect.objectContaining({
      domain: 'rush:rush-project',
      code: 'RUSH_CHECK_UNAVAILABLE',
      severity: 'skipped',
      message: `No rush-project.json was checked: Rush ${rushVersion} does not expose RushProjectConfiguration.tryLoadForProjectAsync`,
    }),
    expect.objectContaining({
      domain: 'rush:deploy',
      file: path.join(r.root, 'common/config/rush/deploy.json'),
      code: 'RUSH_CHECK_UNAVAILABLE',
      severity: 'skipped',
      message: `Rush ${rushVersion} does not expose DeployScenarioConfiguration`,
    }),
  ]);
  // A user's file is never blamed for what the Rush running the check lacks.
  expect(codes(result)).not.toContain('RUSH_PROJECT_INVALID');
  // rush:rush-project reached no project, so it counts once as failed; deploy.json was reached
  // and its check was skipped. A run that fails never reads as 0 failed.
  expect(result.counts).toEqual({ selected: 2, passed: 0, failed: 2, absent: 0 });
  expect(result.evaluated).toEqual([
    { domain: 'rush:deploy', file: path.join(r.root, 'common/config/rush/deploy.json') },
  ]);
});

test('validation writes nothing: a repository Rush has never run in is not loaded', () => {
  const r = rushRepo();
  fs.rmSync(path.join(r.root, 'common/config'), { recursive: true });
  const result = underRush(r.root, ['validate', '--json']);
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout).diagnostics.map((d) => d.code)).toEqual([
    'RUSH_CHECK_UNAVAILABLE',
    'RUSH_CHECK_UNAVAILABLE',
  ]);
  // Rush's rush.json loader would have created it, and said so on stdout.
  expect(fs.existsSync(path.join(r.root, 'common/config/rush'))).toBe(false);
});

test('under Rush, from a project folder, --json stdout is only the envelope', () => {
  const r = rushRepo();
  r.put('apps/app/config/rush-project.json', {
    operationSettings: [{ operationName: 'nope', outputFolderNames: ['lib'] }],
  });
  const result = underRush(path.join(r.root, 'apps/app'), ['validate', '--json']);
  expect(result.status).toBe(2);
  const envelope = JSON.parse(result.stdout);
  expect(envelope.scope.repositoryWide).toBe(true);
  expect(envelope.diagnostics.map((d) => d.code)).toEqual(['RUSH_PROJECT_UNKNOWN_OPERATION']);
});
