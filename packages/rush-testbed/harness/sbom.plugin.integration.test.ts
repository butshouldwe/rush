import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  expectOk,
  fixturePatchApplies,
  fixtureRoot,
  gitStatusTestbed,
  normalizeBom,
  pluginTarball,
  readJson,
  repoRoot,
  run,
  rush,
  rushBin,
  rushUpdate,
  tmpDir,
  type RunResult,
} from './lib.js';

/**
 * `rush sbom` as a `globalPlugin` command: Rush loads the plugin's entry
 * point and runs the command in its own process. These tests drive the real
 * `rush` binary against the fixture and assert through the plugin's output.
 */

/** One value with a space, both quotes, `$`, `;`, a backtick and a trailing backslash. */
const AWKWARD = `a b'c"d$e;f\`g\\`;

const work = path.join(tmpDir, 'sbom-plugin');
const defaultOut = path.join(fixtureRoot, 'common', 'deploy-sbom');
const webApp = path.join(fixtureRoot, 'projects', 'web-app');
const installedPackage = path.join(
  fixtureRoot,
  'common',
  'autoinstallers',
  'rush-plugins',
  'node_modules',
  '@butshouldwe',
  'rush-sbom-plugin',
);

/** `dir` as a `--out` value: relative to the fixture root. */
function fromRoot(dir: string): string {
  return path.relative(fixtureRoot, dir);
}

function output(result: RunResult): string {
  return `${result.stdout}\n${result.stderr}`;
}

/** The exit code came from the plugin; Rush added no error of its own. */
function expectReportedOnce(result: RunResult, code: number): void {
  expect(result.status, output(result)).toBe(code);
  expect(output(result)).not.toMatch(/^ERROR:/m);
}

function bomAt(file: string): Record<string, unknown> {
  return normalizeBom(readJson(file));
}

beforeAll(() => {
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  expectOk(rush(['update-autoinstaller', '--name', 'rush-plugins']), 'rush update-autoinstaller');
  expectOk(rushUpdate(), 'rush update');
  for (const scenario of ['web', 'docs']) {
    expectOk(
      rush([
        'deploy',
        '--scenario',
        scenario,
        '--target-folder',
        `common/deploy-${scenario}`,
        '--overwrite',
      ]),
      `rush deploy ${scenario}`,
    );
  }
}, 600_000);

afterAll(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

describe('rush sbom through the globalPlugin API', () => {
  it('hands parameter values to the plugin unchanged', () => {
    const outDir = path.join(work, 'args', AWKWARD);
    const result = rush(['sbom', '--scenario', 'web', '--out', fromRoot(outDir)]);
    expectOk(result, 'rush sbom --out <awkward>');
    expect(fs.existsSync(path.join(outDir, 'web.cdx.json'))).toBe(true);
    expect(result.stdout).toContain(`manifest: ${path.join(outDir, 'manifest.json')}\n`);

    const unknown = rush(['sbom', '--scenario', AWKWARD]);
    expectReportedOnce(unknown, 2);
    expect(output(unknown)).toContain(`Deploy scenario "${AWKWARD}" not found`);
  });

  it('with --json, stdout holds the run result and nothing else', () => {
    const outDir = path.join(work, 'json');
    const result = rush(['sbom', '--scenario', 'docs', '--json', '--out', fromRoot(outDir)]);
    expectOk(result, 'rush sbom --json');
    const parsed = JSON.parse(result.stdout) as { outDir: string; exitCode: number };
    expect(parsed.outDir).toBe(outDir);
    expect(parsed.exitCode).toBe(0);
  });

  it("with --json-file and Rush's banner on stdout, the file holds the run result", () => {
    const outDir = path.join(work, 'json-file');
    const file = path.join(work, 'json-file-result.json');
    const args = ['sbom', '--scenario', 'docs', '--out', fromRoot(outDir), '--json-file', file];
    const result = rush(args);
    expectOk(result, 'rush sbom --json-file');
    expect(result.stdout).toContain('Rush Multi-Project Build Tool');
    expect(result.stdout).toContain(`Result: ${file}\n`);
    const envelope = readJson<{
      status: string;
      exitCode: number;
      data: { outDir: string; results: Array<{ scenario: string; valid: boolean }> };
    }>(file);
    expect(envelope).toMatchObject({ status: 'success', exitCode: 0 });
    expect(envelope.data.outDir).toBe(outDir);
    expect(envelope.data.results.map((r) => [r.scenario, r.valid])).toEqual([['docs', true]]);

    const before = fs.readFileSync(file, 'utf8');
    const again = rush(args);
    expectReportedOnce(again, 2);
    expect(output(again)).toContain(`--json-file ${file} already exists`);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('exit 0: a successful run', () => {
    const result = rush(['sbom', '--scenario', 'docs', '--out', fromRoot(path.join(work, 'ok'))]);
    expectReportedOnce(result, 0);
    expect(readJson(path.join(work, 'ok', 'docs.cdx.json')).bomFormat).toBe('CycloneDX');
  });

  it('exit 1: a generation failure', () => {
    const notDeployOutput = path.join(work, 'not-deploy-output');
    fs.mkdirSync(notDeployOutput, { recursive: true });
    const result = rush([
      'sbom',
      '--target-folder',
      notDeployOutput,
      '--out',
      fromRoot(path.join(work, 'failed')),
    ]);
    expectReportedOnce(result, 1);
    expect(result.stdout).toContain('missing extractor-metadata.json');
  });

  it('exit 2: a usage error', () => {
    const result = rush([
      'sbom',
      '--target-folder',
      'common/deploy-web',
      '--scenario',
      'a',
      '--scenario',
      'b',
    ]);
    expectReportedOnce(result, 2);
    expect(output(result)).toContain('pass at most one --scenario name');
  });

  it('from a project subfolder, --out and the default output resolve against the repo root', () => {
    const outDir = path.join(work, 'where');
    const outArg = fromRoot(outDir);
    expectOk(rush(['sbom', '--scenario', 'web', '--out', outArg]), 'rush sbom from the root');
    const atRoot = bomAt(path.join(outDir, 'web.cdx.json'));
    fs.rmSync(outDir, { recursive: true, force: true });

    expectOk(
      run(rushBin, ['sbom', '--scenario', 'web', '--out', outArg], webApp),
      'rush sbom from projects/web-app',
    );
    expect(bomAt(path.join(outDir, 'web.cdx.json'))).toEqual(atRoot);
    expect(fs.existsSync(path.resolve(webApp, outArg))).toBe(false);

    fs.rmSync(defaultOut, { recursive: true, force: true });
    expectOk(run(rushBin, ['sbom', '--scenario', 'web'], webApp), 'rush sbom, default output');
    expect(bomAt(path.join(defaultOut, 'web.cdx.json'))).toEqual(atRoot);
    expect(fs.existsSync(path.join(webApp, 'common'))).toBe(false);
  });

  it('from a project subfolder, a relative --target-folder resolves against that subfolder', () => {
    const fromRootDir = path.join(work, 'target-root');
    const fromSubDir = path.join(work, 'target-sub');
    expectOk(
      rush(['sbom', '--target-folder', 'common/deploy-web', '--out', fromRoot(fromRootDir)]),
      'rush sbom --target-folder from the root',
    );
    expectOk(
      run(
        rushBin,
        ['sbom', '--target-folder', '../../common/deploy-web', '--out', fromRoot(fromSubDir)],
        webApp,
      ),
      'rush sbom --target-folder from projects/web-app',
    );
    expect(bomAt(path.join(fromSubDir, 'web-app.cdx.json'))).toEqual(
      bomAt(path.join(fromRootDir, 'web-app.cdx.json')),
    );
  });

  it('rush list loads no file from the installed plugin package; rush sbom loads its entry point', () => {
    // Records the file behind every require() the Rush process makes.
    const recorder = path.join(work, 'load-recorder.cjs');
    fs.writeFileSync(
      recorder,
      [
        "const Module = require('node:module');",
        "const fs = require('node:fs');",
        'const log = process.env.SBOM_TESTBED_LOAD_LOG;',
        'const load = Module._load;',
        'Module._load = function (request, parent, isMain) {',
        '  try {',
        '    fs.appendFileSync(log, `${Module._resolveFilename(request, parent, isMain)}\\n`);',
        '  } catch {}',
        '  return load.apply(this, arguments);',
        '};',
        '',
      ].join('\n'),
    );
    const loads = (args: string[], name: string): string[] => {
      const log = path.join(work, `${name}.loads`);
      fs.rmSync(log, { force: true });
      expectOk(
        rush(args, {
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require "${recorder}"`.trim(),
          SBOM_TESTBED_LOAD_LOG: log,
        }),
        `rush ${args.join(' ')} (recorded)`,
      );
      return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    };
    const pluginDir = fs.realpathSync(installedPackage) + path.sep;

    const sbomLoads = loads(
      ['sbom', '--scenario', 'docs', '--out', fromRoot(path.join(work, 'rec'))],
      'sbom',
    );
    expect(sbomLoads).toContain(path.join(pluginDir, 'dist', 'plugin.cjs'));

    const listLoads = loads(['list'], 'list');
    expect(listLoads.length).toBeGreaterThan(0);
    expect(listLoads.filter((file) => file.startsWith(pluginDir))).toEqual([]);
  });
});

/**
 * A copy of the fixture whose only plugin lives in an autoinstaller named
 * `sbom-tools`, so nothing named `rush-plugins` exists anywhere in the repo.
 * It also hosts the exit-3 case, which needs an edited project manifest.
 */
describe('a repo whose autoinstaller has another name', () => {
  const variant = path.join(work, 'variant');
  const autoinstaller = path.join(variant, 'common', 'autoinstallers', 'sbom-tools');
  const inVariant = (args: string[]): RunResult => run(rushBin, args, variant);

  beforeAll(() => {
    fs.cpSync(fixtureRoot, variant, {
      recursive: true,
      filter: (source) => {
        const parts = path.relative(fixtureRoot, source).split(path.sep);
        if (parts.some((part) => ['node_modules', '.rush', '.fallow'].includes(part))) return false;
        return !(
          parts[0] === 'common' &&
          (parts[1] === 'temp' || parts[1] === 'autoinstallers' || parts[1]?.startsWith('deploy'))
        );
      },
    });
    const sbomPackage = readJson<{ name: string }>(
      path.join(repoRoot, 'packages', 'rush-sbom-plugin', 'package.json'),
    );
    const tarball = pluginTarball(sbomPackage.name);
    fs.mkdirSync(autoinstaller, { recursive: true });
    fs.writeFileSync(
      path.join(autoinstaller, 'package.json'),
      `${JSON.stringify(
        {
          name: 'sbom-tools',
          version: '0.0.0',
          private: true,
          dependencies: { [sbomPackage.name]: `file:${tarball}` },
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(path.join(autoinstaller, 'pnpm-workspace.yaml'), 'packages: []\n');
    fs.writeFileSync(
      path.join(variant, 'common', 'config', 'rush', 'rush-plugins.json'),
      `${JSON.stringify(
        {
          plugins: [
            {
              packageName: sbomPackage.name,
              pluginName: 'rush-sbom-plugin',
              autoinstallerName: 'sbom-tools',
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    expectOk(
      inVariant(['update-autoinstaller', '--name', 'sbom-tools']),
      'variant: update-autoinstaller',
    );
    expectOk(inVariant(['update']), 'variant: rush update');
    expectOk(
      inVariant([
        'deploy',
        '--scenario',
        'docs',
        '--target-folder',
        'common/deploy-docs',
        '--overwrite',
      ]),
      'variant: rush deploy docs',
    );
  }, 600_000);

  it('runs rush sbom from that autoinstaller', () => {
    expect(fs.readdirSync(path.join(variant, 'common', 'autoinstallers'))).toEqual(['sbom-tools']);
    const result = inVariant(['sbom', '--scenario', 'docs']);
    expectReportedOnce(result, 0);
    const manifest = readJson<{ scenarios: Record<string, { valid: boolean }> }>(
      path.join(variant, 'common', 'deploy-sbom', 'manifest.json'),
    );
    expect(manifest.scenarios.docs?.valid).toBe(true);
  });

  it('exit 3: --fail-on-invalid fails a schema-invalid SBOM; without it the run exits 0', () => {
    // CycloneDX 1.6 caps a component version at 1024 characters. The main
    // project's version is read from the deployed manifest and must equal the
    // workspace one, so both get the same over-long version.
    const version = `1.0.0-${'x'.repeat(1100)}`;
    for (const manifestPath of [
      path.join(variant, 'projects', 'docs-site', 'package.json'),
      path.join(variant, 'common', 'deploy-docs', 'projects', 'docs-site', 'package.json'),
    ]) {
      const manifest = readJson(manifestPath);
      fs.writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
    }
    const gated = inVariant([
      'sbom',
      '--scenario',
      'docs',
      '--fail-on-invalid',
      '--out',
      'invalid-gated',
    ]);
    expectReportedOnce(gated, 3);
    expect(gated.stdout).toContain('schema INVALID');

    const reported = inVariant(['sbom', '--scenario', 'docs', '--out', 'invalid-reported']);
    expectReportedOnce(reported, 0);
    const manifest = readJson<{ scenarios: Record<string, { valid: boolean }> }>(
      path.join(variant, 'invalid-reported', 'manifest.json'),
    );
    expect(manifest.scenarios.docs?.valid).toBe(false);
  });
});

/**
 * A small repo of its own where a default `rush deploy` differs from the
 * lockfile closure both ways. `app` reaches ms@2.1.2 through debug, and
 * `other` depends on ms@2.1.3 directly, so pnpm hoists ms@2.1.3 to
 * `common/temp/node_modules/.pnpm/node_modules` and rush deploy copies it
 * alongside the ms@2.1.2 app uses: a hoist replica. A `globalPackageExtensions`
 * entry gives ms a dependency on mri that ms's package.json does not declare,
 * so the lockfile closure has mri and the deploy does not: an extension edge.
 */
describe('a default deploy that differs from the lockfile closure', () => {
  const repo = path.join(work, 'attest');
  const inRepo = (args: string[]): RunResult => run(rushBin, args, repo);
  const write = (relative: string, value: unknown): void => {
    const file = path.join(repo, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };
  // Rush before 5.178.0 writes globalPackageExtensions only where pnpm 11 no
  // longer reads it (Rush CHANGELOG 5.178.0), the same rule as the patch.
  const extended = fixturePatchApplies();
  let result: RunResult;
  let bom: {
    components: Array<{
      purl: string;
      licenses?: unknown;
      properties?: Array<{ name: string; value: string }>;
    }>;
    dependencies: Array<{ ref: string; dependsOn?: string[] }>;
    metadata: { lifecycles?: unknown; properties: Array<{ name: string; value: string }> };
  };

  beforeAll(() => {
    const sbomPackage = readJson<{ name: string }>(
      path.join(repoRoot, 'packages', 'rush-sbom-plugin', 'package.json'),
    );
    const rushJson = readJson<Record<string, unknown>>(path.join(fixtureRoot, 'rush.json'));
    write('rush.json', {
      ...rushJson,
      projects: [
        { packageName: 'app', projectFolder: 'projects/app', shouldPublish: false },
        { packageName: 'other', projectFolder: 'projects/other', shouldPublish: false },
      ],
    });
    write('projects/app/package.json', {
      name: 'app',
      version: '1.0.0',
      license: 'MIT',
      dependencies: { debug: '4.3.4' },
    });
    write('projects/other/package.json', {
      name: 'other',
      version: '1.0.0',
      license: 'MIT',
      dependencies: { ms: '2.1.3' },
    });
    write('common/config/rush/pnpm-config.json', {
      useWorkspaces: true,
      globalPackageExtensions: { 'ms@2': { dependencies: { mri: '1.2.0' } } },
    });
    write('common/config/rush/deploy-app.json', { deploymentProjectNames: ['app'] });
    write('common/config/rush/rush-plugins.json', {
      plugins: [
        {
          packageName: sbomPackage.name,
          pluginName: 'rush-sbom-plugin',
          autoinstallerName: 'sbom-tools',
        },
      ],
    });
    write('common/autoinstallers/sbom-tools/package.json', {
      name: 'sbom-tools',
      version: '0.0.0',
      private: true,
      dependencies: { [sbomPackage.name]: `file:${pluginTarball(sbomPackage.name)}` },
    });
    fs.writeFileSync(
      path.join(repo, 'common', 'autoinstallers', 'sbom-tools', 'pnpm-workspace.yaml'),
      'packages: []\n',
    );
    expectOk(inRepo(['update-autoinstaller', '--name', 'sbom-tools']), 'attest: autoinstaller');
    expectOk(inRepo(['update']), 'attest: rush update');
    expectOk(
      inRepo(['deploy', '--scenario', 'app', '--target-folder', 'common/deploy-app']),
      'attest: rush deploy app',
    );
    result = inRepo(['sbom', '--scenario', 'app', '--fail-on-invalid']);
    bom = readJson(path.join(repo, 'common', 'deploy-sbom', 'app.cdx.json'));
  }, 600_000);

  const reachOf = (purl: string): string | undefined =>
    bom.components
      .find((component) => component.purl === purl)
      ?.properties?.find((property) => property.name === 'sbom-rush:deploy-reach')?.value;

  it('control: pnpm hoisted the ms that app does not use', () => {
    const hoisted = path.join(repo, 'common', 'temp', 'node_modules', '.pnpm', 'node_modules');
    expect(fs.realpathSync(path.join(hoisted, 'ms'))).toContain(`${path.sep}ms@2.1.3`);
    expect(fs.existsSync(path.join(repo, 'common', 'deploy-app', 'common', 'temp'))).toBe(true);
  });

  it('accepts the deploy and lists what it holds, marking the replica', () => {
    expectReportedOnce(result, 0);
    expect(result.stdout).toContain('hoist replica, 1 deployed outside the lockfile closure');
    const generator = bom.metadata.properties.find((p) => p.name === 'sbom-rush:generator');
    expect(generator?.value).toBe('deploy-lockfile-v9');
    expect(bom.metadata.lifecycles).toEqual([{ phase: 'post-build' }]);
    expect(reachOf('pkg:npm/ms@2.1.2')).toBeUndefined();
    expect(reachOf('pkg:npm/ms@2.1.3')).toBe('hoist-replica');
    expect(bom.components.find((c) => c.purl === 'pkg:npm/ms@2.1.3')?.licenses).toEqual([
      { license: { id: 'MIT', acknowledgement: 'declared' } },
    ]);
  });

  it('leaves out the extension edge the deploy lacks, and names it', () => {
    expect(bom.components.map((component) => component.purl)).not.toContain('pkg:npm/mri@1.2.0');
    if (extended) {
      expect(result.stdout).toContain('extension edge, 1 not deployed');
      expect(result.stdout).toContain('ms@2.1.2 -> "mri": mri@1.2.0');
    } else {
      expect(result.stdout).not.toContain('extension edge');
    }
  });

  it('takes edges from the links on disk: app to debug to ms@2.1.2, nothing to the replica', () => {
    const edges = new Map(bom.dependencies.map((d) => [d.ref, d.dependsOn ?? []]));
    expect(edges.get('pkg:npm/app@1.0.0')).toEqual(['pkg:npm/debug@4.3.4']);
    expect(edges.get('pkg:npm/debug@4.3.4')).toEqual(['pkg:npm/ms@2.1.2']);
    // The lockfile gives ms@2.1.2 an edge to mri; the deploy has no link for it.
    expect(edges.get('pkg:npm/ms@2.1.2')).toEqual([]);
    const reachesReplica = [...edges].filter(([, to]) => to.includes('pkg:npm/ms@2.1.3'));
    expect(reachesReplica).toEqual([]);
  });
});

describe('no mutation', () => {
  it('leaves the repo clean (§0 no-mutation rule)', () => {
    expect(gitStatusTestbed()).toEqual([]);
  });
});
