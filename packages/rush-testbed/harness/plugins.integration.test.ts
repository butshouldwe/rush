import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  expectOk,
  fixtureRoot,
  fixtureRushVersion,
  gitStatusTestbed,
  readJson,
  rush,
  rushUpdate,
  tmpDir,
} from './lib.js';

/** Structural slice of the config plugin's result envelope — declared
 * locally because the testbed invokes the plugins and never imports them
 * (PRD §0). */
interface ResultEnvelope {
  resultVersion: number;
  invocationId: string;
  operation: string;
  status: string;
  data: unknown;
  diagnostics: Array<{ code: string }>;
}

/** Result files must be new, so each run starts from an empty folder. */
const resultDir = path.join(tmpDir, 'config-results');

function resultFile(name: string): string {
  return path.join(resultDir, `${name}.json`);
}

/**
 * Smoke coverage for the two plugins the sbom and fallow suites do not
 * reach: each command goes through Rush's plugin machinery (rush-plugins.json
 * → autoinstaller → the plugin's command-line.json → its bin) and the
 * assertions pin today's exit codes and output.
 */
beforeAll(() => {
  fs.rmSync(resultDir, { recursive: true, force: true });
  fs.mkdirSync(resultDir, { recursive: true });
  expectOk(rush(['update-autoinstaller', '--name', 'rush-plugins']), 'rush update-autoinstaller');
  expectOk(rushUpdate(), 'rush update');
}, 600_000);

describe('the Rush under test', () => {
  it('is the version TESTBED_RUSH_VERSION selects, else the fixture pin', () => {
    const result = rush(['list']);
    expectOk(result, 'rush list');
    expect(result.stdout).toContain(`Rush Multi-Project Build Tool ${fixtureRushVersion()}`);
  });
});

describe('rush config-* (the real custom commands, via the autoinstaller)', () => {
  it('config-discover lists the rush.json projects and the registered domain', () => {
    const file = resultFile('discover');
    const result = rush([
      'config-discover',
      '--result-file',
      file,
      '--invocation-id',
      'testbed-discover',
    ]);
    expectOk(result, 'rush config-discover');
    const envelope = readJson<ResultEnvelope>(file);
    expect(envelope).toMatchObject({
      resultVersion: 1,
      invocationId: 'testbed-discover',
      operation: 'discover',
      status: 'success',
    });
    const data = envelope.data as {
      projects: Array<{ name: string }>;
      domains: Array<{ name: string; versions: string[] }>;
    };
    expect(data.projects.map((p) => p.name)).toEqual([
      '@fixture/lib-s',
      'build-tool',
      'docs-site',
      'lib-a',
      'lib-b',
      'lib-c',
      'lib-d',
      'web-app',
    ]);
    expect(data.domains).toEqual([expect.objectContaining({ name: 'tool', versions: ['1.0.0'] })]);
  });

  it('config-get reads the project document through the registry at its new path', () => {
    const file = resultFile('get');
    const result = rush([
      'config-get',
      '--project',
      'lib-a',
      '--domain',
      'tool',
      '--result-file',
      file,
      '--invocation-id',
      'testbed-get',
    ]);
    expectOk(result, 'rush config-get --project lib-a --domain tool');
    const envelope = readJson<ResultEnvelope>(file);
    expect(envelope).toMatchObject({
      invocationId: 'testbed-get',
      operation: 'get',
      status: 'success',
      diagnostics: [],
    });
    const data = envelope.data as {
      absent: boolean;
      contractVersion: string;
      values: unknown;
      sources: string[];
    };
    expect(data.absent).toBe(false);
    expect(data.contractVersion).toBe('1.0.0');
    expect(data.values).toEqual({ channel: 'stable' });
    expect(data.sources).toEqual([
      fs.realpathSync(path.join(fixtureRoot, 'projects', 'lib-a', 'config', 'tool.json')),
    ]);
  });

  it('config-get exits 2 for a project that rush.json does not list', () => {
    const file = resultFile('get-unknown');
    const result = rush([
      'config-get',
      '--project',
      'nope',
      '--domain',
      'tool',
      '--result-file',
      file,
      '--invocation-id',
      'testbed-get-unknown',
    ]);
    expect(result.status).toBe(2);
    const envelope = readJson<ResultEnvelope>(file);
    expect(envelope.status).toBe('failure');
    expect(envelope.diagnostics.map((d) => d.code)).toEqual(['UNKNOWN_PROJECT']);
  });
});

/**
 * The plugin refuses these parameter combinations before it touches git. Should
 * that check ever stop firing, `--from` still points at a folder that does
 * not exist, so the command fails before it can create or remove a worktree
 * of the repository around the fixture.
 */
const noSuchCheckout = path.join(path.parse(fixtureRoot).root, 'rush-testbed-no-such-checkout');

describe('rush worktree-* (the real custom commands, via the autoinstaller)', () => {
  it('worktree-create --help shows the command and its parameters', () => {
    const result = rush(['worktree-create', '--help']);
    expectOk(result, 'rush worktree-create --help');
    expect(result.stdout).toContain('worktree-create');
    for (const parameter of [
      '--branch',
      '--detach',
      '--name',
      '--base',
      '--start-point',
      '--offline',
      '--layout',
    ]) {
      expect(result.stdout, parameter).toContain(parameter);
    }
  });

  // --branch is optional to Rush, because --detach with --name replaces it, so the
  // plugin refuses a create or remove that names neither.
  it('worktree-create with neither --branch nor --detach is refused by the plugin (exit 2)', () => {
    const result = rush(['worktree-create', '--from', noSuchCheckout]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('a branch name is required (--branch <name>');
  });

  it('worktree-create passes its parameters to the plugin, which refuses --base with --start-point', () => {
    const result = rush([
      'worktree-create',
      '--branch',
      'testbed-never-created',
      '--from',
      noSuchCheckout,
      '--base',
      'HEAD',
      '--start-point',
      'HEAD',
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--base and --start-point are mutually exclusive');
  });

  it('worktree-remove with neither --branch nor --name is refused by the plugin (exit 2)', () => {
    const result = rush(['worktree-remove', '--from', noSuchCheckout]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('a branch name is required (--branch <name>');
  });

  it('worktree-remove passes its parameters to the plugin, which refuses --merged-into with --force', () => {
    const result = rush([
      'worktree-remove',
      '--branch',
      'testbed-never-created',
      '--from',
      noSuchCheckout,
      '--merged-into',
      'HEAD',
      '--force',
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--merged-into and --force are mutually exclusive');
  });

  it('leaves the repo clean (§0 no-mutation rule)', () => {
    expect(gitStatusTestbed()).toEqual([]);
  });
});
