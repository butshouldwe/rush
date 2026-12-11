import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  expectOk,
  fixtureRoot,
  fixtureRushVersion,
  gitStatusTestbed,
  readJson,
  run,
  rush,
  rushBin,
  rushUpdate,
  tmpDir,
  type RunResult,
} from './lib.js';

/** Structural slice of the config plugin's result envelope, declared here because the testbed
 * invokes the plugins and never imports them. */
interface ResultEnvelope {
  invocationId: string;
  operation: string;
  status: string;
  scope: { requested: { projects: string[]; domains: string[] } };
  data: unknown;
  diagnostics: Array<{ code: string }>;
}

/** Result files must be new, so each run starts from an empty folder. */
const workDir = path.join(tmpDir, 'config-plugin');
const file = (name: string): string => path.join(workDir, name);

/** Every character a shell would act on, ending in a backslash. */
const awkward = `a b ' " $HOME ; \`echo hi\` \\`;

const libA = path.join(fixtureRoot, 'projects', 'lib-a');
const libADocument = path.join(libA, 'config', 'tool.json');
const libBConfig = path.join(fixtureRoot, 'projects', 'lib-b', 'config');
const registryFile = path.join(
  fixtureRoot,
  'common',
  'config',
  'rush-plugins',
  'rush-config-plugin.json',
);
const writerLock = (): string =>
  path.join(fs.realpathSync(fixtureRoot), 'common', 'temp', 'config-rush-authoring', 'writer.lock');

/** Removes what the authoring tests create, whether or not an earlier run finished. */
function removeAuthoringLeftovers(): void {
  fs.rmSync(libBConfig, { recursive: true, force: true });
  fs.rmSync(writerLock(), { force: true });
}

function output(result: RunResult): string {
  return `exit ${result.status}\n--- stdout ---\n${result.stdout.slice(-3000)}\n--- stderr ---\n${result.stderr.slice(-3000)}`;
}

beforeAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  removeAuthoringLeftovers();
  expectOk(rush(['update-autoinstaller', '--name', 'rush-plugins']), 'rush update-autoinstaller');
  expectOk(rushUpdate(), 'rush update');
}, 600_000);

afterAll(() => {
  removeAuthoringLeftovers();
});

describe('rush config-* run in-process through the globalPlugin API', () => {
  it('passes a parameter value with shell metacharacters through unchanged', () => {
    const result = rush([
      'config-discover',
      '--result-file',
      file('discover.json'),
      '--invocation-id',
      awkward,
    ]);
    expectOk(result, 'rush config-discover');
    const envelope = readJson<ResultEnvelope>(file('discover.json'));
    expect(envelope.invocationId).toBe(awkward);
    expect(envelope).toMatchObject({ operation: 'discover', status: 'success' });
  });

  it('passes repeated list values in order, and exit 2 survives', () => {
    const result = rush([
      'config-validate',
      '--project',
      'lib-a',
      '--project',
      awkward,
      '--domain',
      'tool',
      '--result-file',
      file('validate.json'),
      '--invocation-id',
      'validate-unknown',
    ]);
    expect(result.status, output(result)).toBe(2);
    const envelope = readJson<ResultEnvelope>(file('validate.json'));
    expect(envelope.scope.requested.projects).toEqual(['lib-a', awkward]);
    expect(envelope.status).toBe('failure');
    expect(envelope.diagnostics.map((d) => d.code)).toContain('UNKNOWN_PROJECT');
    // Rush adds no message of its own to a command that reported its failure.
    expect(result.stderr).not.toContain('ERROR:');
  });

  it('runs from a project subfolder exactly as from the root, resolving paths where rush was typed', () => {
    const args = [
      'config-get',
      '--project',
      'lib-a',
      '--domain',
      'tool',
      '--invocation-id',
      'where',
    ];
    expectOk(rush([...args, '--result-file', file('get-root.json')]), 'rush config-get (root)');
    // Relative to the subfolder this names a file in workDir; relative to the repository
    // root it would name a folder that does not exist, and the command would fail.
    const relative = path.relative(libA, file('get-subfolder.json'));
    const result = run(rushBin, [...args, '--result-file', relative], libA);
    expectOk(result, 'rush config-get (subfolder)');
    const fromRoot = readJson<ResultEnvelope>(file('get-root.json'));
    expect(readJson<ResultEnvelope>(file('get-subfolder.json'))).toEqual(fromRoot);
    expect(fromRoot.status).toBe('success');
    expect((fromRoot.data as { values: unknown }).values).toEqual({ channel: 'stable' });
  });

  it('reads a request file of - from the stdin of rush', () => {
    const request = {
      requestVersion: 1,
      edits: [
        { project: 'lib-a', domain: 'tool', operation: 'set', pointer: '/channel', value: 'beta' },
      ],
    };
    const result = spawnSync(
      rushBin,
      ['config-preview', '--request-file', '-', '--result-file', file('stdin-preview.json')],
      { cwd: fixtureRoot, encoding: 'utf8', input: JSON.stringify(request), timeout: 240_000 },
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const envelope = readJson<ResultEnvelope>(file('stdin-preview.json'));
    expect(envelope).toMatchObject({ operation: 'preview', status: 'success' });
    expect((envelope.data as { request: unknown }).request).toEqual(request);
  });

  it('exit 1 survives: a request file that cannot be read is an execution failure', () => {
    const request = file('unreadable-request.json');
    fs.writeFileSync(request, '{}');
    fs.chmodSync(request, 0);
    try {
      // A privileged process ignores mode 0; fail by name rather than pass vacuously.
      let denied = false;
      try {
        fs.readFileSync(request);
      } catch (error) {
        denied = ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');
      }
      if (!denied)
        throw new Error(
          'PERMISSION_FIXTURE_INEFFECTIVE: mode 0 does not deny reads; run unprivileged',
        );
      const result = rush(['config-preview', '--request-file', request]);
      expect(result.status, output(result)).toBe(1);
      expect(result.stderr).toContain('IO_FAILURE');
      expect(result.stderr).not.toContain('ERROR:');
    } finally {
      fs.chmodSync(request, 0o600);
    }
  });

  it('exit 3 survives: apply is refused before any write while another writer holds the lock', () => {
    const before = fs.readFileSync(libADocument);
    expectOk(
      rush([
        'config-set',
        '--project',
        'lib-a',
        '--domain',
        'tool',
        '--pointer',
        '/channel',
        '--value',
        '"beta"',
        '--result-file',
        file('set-plan.json'),
      ]),
      'rush config-set',
    );
    fs.mkdirSync(path.dirname(writerLock()), { recursive: true });
    fs.writeFileSync(writerLock(), 'held by the testbed\n');
    try {
      const result = rush(['config-apply', '--plan-file', file('set-plan.json')]);
      expect(result.status, output(result)).toBe(3);
      expect(result.stderr).toContain('WRITER_BUSY');
    } finally {
      fs.rmSync(writerLock(), { force: true });
    }
    expect(fs.readFileSync(libADocument)).toEqual(before);
  });

  it('exit 4 survives: the write lands but its result file cannot be published', () => {
    const document = file('lib-b-tool.json');
    fs.writeFileSync(
      document,
      JSON.stringify({
        formatVersion: 1,
        domain: 'tool',
        contractVersion: '1.0.0',
        values: { channel: 'new' },
      }),
    );
    try {
      expectOk(
        rush([
          'config-init',
          '--project',
          'lib-b',
          '--domain',
          'tool',
          '--document-file',
          document,
          '--result-file',
          file('init-plan.json'),
        ]),
        'rush config-init',
      );
      const result = rush([
        'config-apply',
        '--plan-file',
        file('init-plan.json'),
        '--result-file',
        file(path.join('no-such-folder', 'applied.json')),
      ]);
      expect(result.status, output(result)).toBe(4);
      expect(result.stderr).toContain('RESULT_PUBLICATION_FAILED');
      expect(readJson(path.join(libBConfig, 'tool.json'))).toMatchObject({
        values: { channel: 'new' },
      });
    } finally {
      removeAuthoringLeftovers();
    }
  });

  it("checks Rush's own configuration with the Rush running the command, and reports planted defects", () => {
    // Two defects Rush itself would let through: a deploy scenario that names a project rush.json
    // does not register, and operation settings under a name no phase has.
    const staleScenario = path.join(fixtureRoot, 'common', 'config', 'rush', 'deploy-stale.json');
    const rushProject = path.join(libA, 'config', 'rush-project.json');
    fs.writeFileSync(
      staleScenario,
      JSON.stringify({ deploymentProjectNames: ['web-app', 'no-such-project'] }),
    );
    fs.writeFileSync(
      rushProject,
      JSON.stringify({
        operationSettings: [{ operationName: '_phase:biuld', outputFolderNames: ['dist'] }],
      }),
    );
    try {
      // rush-sdk prints each place it searches for a Rush when this is set; under Rush it has no
      // need to search. (Rush refuses unknown RUSH_ variables, so the underscore form.)
      const debug = { _RUSH_SDK_DEBUG: '1' };
      expectOk(
        rush(['config-discover', '--result-file', file('discover-engine.json')], debug),
        'rush config-discover',
      );
      const { builtIn } = readJson<ResultEnvelope>(file('discover-engine.json')).data as {
        builtIn: Array<{ name: string; available: boolean; rushVersion?: string }>;
      };
      expect(builtIn.map((d) => [d.name, d.available, d.rushVersion])).toEqual([
        ['rush:rush-project', true, fixtureRushVersion()],
        ['rush:deploy', true, fixtureRushVersion()],
      ]);
      const result = rush(['config-validate', '--result-file', file('validate-rush.json')], debug);
      expect(result.status, output(result)).toBe(2);
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/Try(?:ing)? to load/);
      const { diagnostics } = readJson<ResultEnvelope>(file('validate-rush.json'));
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'DEPLOY_PROJECT_UNKNOWN',
          file: expect.stringMatching(/[\\/]deploy-stale\.json$/),
          pointer: '/deploymentProjectNames/1',
        }),
      );
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ code: 'RUSH_PROJECT_UNKNOWN_OPERATION', project: 'lib-a' }),
      );
    } finally {
      fs.rmSync(staleScenario, { force: true });
      fs.rmSync(rushProject, { force: true });
    }
    expect(gitStatusTestbed()).toEqual([]);
  });

  /** Runs config-validate against a temporarily replaced registry, then restores it. */
  function validateWithRegistry(text: string, resultFile: string): RunResult {
    const original = fs.readFileSync(registryFile);
    fs.writeFileSync(registryFile, text);
    try {
      return rush(['config-validate', '--result-file', resultFile]);
    } finally {
      fs.writeFileSync(registryFile, original);
    }
  }

  // Rush reads common/config/rush-plugins/<pluginName>.json as the plugin's options (JSON5)
  // before it loads the plugin, and this plugin's registry lives at that path.
  it('fails with the Rush error, exit 1, before the plugin runs when the registry does not parse', () => {
    const resultFile = file('validate-unparsable.json');
    const result = validateWithRegistry('{ "formatVersion": 1, "domains": [', resultFile);
    expect(result.status, output(result)).toBe(1);
    expect(result.stderr).toContain('Error reading');
    expect(result.stderr).toContain('rush-config-plugin.json');
    expect(fs.existsSync(resultFile)).toBe(false);
  });

  it('leaves a registry that JSON5 accepts to the diagnostics of the plugin', () => {
    const resultFile = file('validate-duplicate-key.json');
    const registry = readJson<{ domains: unknown }>(registryFile);
    const text = `// a comment\n{ "formatVersion": 1, "formatVersion": 1, "domains": ${JSON.stringify(registry.domains)}, }\n`;
    const result = validateWithRegistry(text, resultFile);
    expect(result.status, output(result)).toBe(2);
    expect(readJson<ResultEnvelope>(resultFile).diagnostics.map((d) => d.code)).toEqual([
      'DUPLICATE_KEY',
    ]);
  });

  it('writes --json-file while Rush prints its banner, and the file parses alone', () => {
    const jsonFile = file('discover-json-file.json');
    // No --quiet: stdout carries Rush's banner as well as the plugin's own lines.
    const result = rush([
      'config-discover',
      '--json-file',
      jsonFile,
      '--invocation-id',
      'json-file',
    ]);
    expectOk(result, 'rush config-discover --json-file');
    expect(result.stdout).toMatch(/Rush Multi-Project Build Tool/);
    expect(result.stdout).toContain(`Result: ${jsonFile}\n`);
    expect(readJson<ResultEnvelope & { exitCode: number }>(jsonFile)).toMatchObject({
      invocationId: 'json-file',
      operation: 'discover',
      status: 'success',
      exitCode: 0,
      data: expect.objectContaining({ projects: expect.any(Array) }),
    });
  });
});

describe('plugin loading', () => {
  /** A preload that appends the file name of every module Node loads to TESTBED_LOAD_LOG. */
  const recorder = path.join(workDir, 'record-loads.cjs');
  const pluginFiles = /[\\/]node_modules[\\/]@butshouldwe[\\/]rush-config-plugin[\\/]/;

  function loadsDuring(args: string[], name: string): string[] {
    fs.writeFileSync(
      recorder,
      `const Module = require('node:module');
const fs = require('node:fs');
const load = Module._load;
Module._load = function (request, parent, isMain) {
  try {
    fs.appendFileSync(process.env.TESTBED_LOAD_LOG, Module._resolveFilename(request, parent, isMain) + '\\n');
  } catch {}
  return load.apply(this, arguments);
};
`,
    );
    const log = path.join(workDir, `${name}.loads.txt`);
    fs.rmSync(log, { force: true });
    expectOk(
      rush(args, { NODE_OPTIONS: `--require ${recorder}`, TESTBED_LOAD_LOG: log }),
      `rush ${args.join(' ')}`,
    );
    return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  }

  it('rush list loads no file from the installed plugin package', () => {
    const loads = loadsDuring(['list'], 'list');
    expect(loads.length).toBeGreaterThan(0);
    expect(loads.filter((loaded) => pluginFiles.test(loaded))).toEqual([]);
  });

  it('a config command loads the entry point (the recorder sees plugin files when they load)', () => {
    const loads = loadsDuring(
      ['config-discover', '--result-file', file('discover-loads.json')],
      'discover',
    );
    expect(loads.filter((loaded) => pluginFiles.test(loaded))).toContainEqual(
      expect.stringMatching(/[\\/]dist[\\/]plugin\.cjs$/),
    );
  });

  it('leaves the repo clean (no-mutation rule)', () => {
    expect(gitStatusTestbed()).toEqual([]);
  });
});
