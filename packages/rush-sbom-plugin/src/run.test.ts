import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CdxBom, ExtractorMetadata } from './types.js';
import { realTmpDir } from './testing/realTmpDir.js';

vi.mock('./generate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./generate.js')>();
  return { ...actual, generateSbom: vi.fn(actual.generateSbom) };
});
import { generateSbom } from './generate.js';
import { runSbom, scenarioFileBase, UsageError } from './run.js';

const { generateSbom: realGenerateSbom } =
  await vi.importActual<typeof import('./generate.js')>('./generate.js');

let tmp: string;
beforeEach(() => {
  tmp = realTmpDir('sbom-run-');
  vi.mocked(generateSbom).mockReset().mockImplementation(realGenerateSbom);
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  delete process.env.RUSH_INVOKED_FOLDER;
});

describe('scenarioFileBase (audit N1)', () => {
  it('flattens scoped names', () => {
    expect(scenarioFileBase('@scope/app')).toBe('@scope__app');
    expect(scenarioFileBase('web')).toBe('web');
  });
  it('rejects names that would escape the output directory', () => {
    expect(() => scenarioFileBase('../evil')).toThrow(/cannot be used/);
    expect(() => scenarioFileBase('..')).toThrow(/cannot be used/);
  });
  it('disambiguates flattened separators from literal double underscores', () => {
    expect(scenarioFileBase('@a/b__c')).not.toBe(scenarioFileBase('@a__b/c'));
  });
});

/** A Rush repo on npm, which sbom-rush refuses once it reaches generation:
 * the refusal proves runSbom found and read the deploy output first. */
function writeNpmRepo(): string {
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repoDir, 'common', 'config', 'rush'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'rush.json'),
    JSON.stringify({
      npmVersion: '10.0.0',
      projects: [
        { packageName: 'app-a', projectFolder: 'apps/app-a' },
        { packageName: 'app-b', projectFolder: 'apps/app-b' },
      ],
    }),
  );
  return repoDir;
}

/** A Rush repo on pnpm with a v9 workspace lockfile that has one importer per
 * project and no registry dependencies. */
function writePnpmRepo(projects: string[] = ['app-a']): string {
  const repoDir = path.join(tmp, 'repo-pnpm');
  fs.mkdirSync(path.join(repoDir, 'common', 'config', 'rush'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'common', 'temp'), { recursive: true });
  const folders = projects.map((name) => ({
    packageName: name,
    projectFolder: path.posix.join('apps', name.replace(/^@[^/]+\//, '')),
  }));
  fs.writeFileSync(
    path.join(repoDir, 'rush.json'),
    JSON.stringify({ pnpmVersion: '11.11.0', projects: folders }),
  );
  const importers = folders.map((p) => `  ../../${p.projectFolder}: {}\n`).join('');
  fs.writeFileSync(
    path.join(repoDir, 'common', 'temp', 'pnpm-lock.yaml'),
    `lockfileVersion: '9.0'\nimporters:\n${importers}`,
  );
  for (const p of folders) {
    fs.mkdirSync(path.join(repoDir, p.projectFolder), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, p.projectFolder, 'package.json'),
      JSON.stringify({ name: p.packageName, version: '1.0.0' }),
    );
  }
  return repoDir;
}

function writeDeployOutput(repoDir: string, folder: string, mainProject: string): string {
  const target = path.join(repoDir, 'common', folder);
  const projectPath = path.posix.join('apps', mainProject.replace(/^@[^/]+\//, ''));
  fs.mkdirSync(path.join(target, projectPath), { recursive: true });
  const meta: ExtractorMetadata = {
    mainProjectName: mainProject,
    projects: [{ projectName: mainProject, path: projectPath }],
    files: [`${projectPath}/package.json`],
  };
  fs.writeFileSync(path.join(target, 'extractor-metadata.json'), JSON.stringify(meta));
  fs.writeFileSync(
    path.join(target, projectPath, 'package.json'),
    JSON.stringify({ name: mainProject, version: '1.0.0' }),
  );
  return target;
}

/** A minimal CycloneDX 1.6 BOM rooted at `mainProject`; `valid: false` drops
 * the required `bomFormat` so the document fails schema validation. */
function bomFor(mainProject: string, { valid = true } = {}): CdxBom {
  const bom: Record<string, unknown> = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: {
      timestamp: '2026-07-18T00:00:00.000Z',
      component: {
        type: 'application',
        name: mainProject,
        version: '1.0.0',
        purl: `pkg:npm/${mainProject}@1.0.0`,
        'bom-ref': `pkg:npm/${mainProject}@1.0.0`,
      },
    },
    components: [],
    dependencies: [],
  };
  if (!valid) delete bom.bomFormat;
  return bom as CdxBom;
}

/** Stand in for generation with a fixed BOM for whichever project is deployed,
 * for tests about what runSbom does with a generated SBOM. */
function generateFixedBom(options: { valid?: boolean } = {}): void {
  vi.mocked(generateSbom).mockImplementation((_repo, _scenario, _target, meta) => ({
    bom: bomFor(meta.mainProjectName, options),
    generator: 'fixture',
    notes: [],
  }));
}

const readManifest = (repoDir: string) =>
  JSON.parse(
    fs.readFileSync(path.join(repoDir, 'common', 'deploy-sbom', 'manifest.json'), 'utf8'),
  ) as { scenarios: Record<string, { file: string; sha256: string; generator: string | null }> };

const writeSupplierSettings = (repoDir: string, settings: unknown): void => {
  const folder = path.join(repoDir, 'common', 'config', 'rush-plugins');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'rush-sbom-plugin.json'), JSON.stringify(settings));
};

describe('runSbom end to end from the workspace lockfile', () => {
  it('stamps generator deploy-lockfile-v9 and records it in the manifest', () => {
    const repoDir = writePnpmRepo();
    const target = writeDeployOutput(repoDir, 'deploy-x', 'app-a');
    const run = runSbom({ cwd: repoDir, targetFolder: target });
    expect(run.results[0]?.error).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(run.results[0]?.generator).toBe('deploy-lockfile-v9');
    expect(run.results[0]?.valid).toBe(true);
    const props = Object.fromEntries(
      (run.results[0]?.bom?.metadata?.properties ?? []).map((p) => [p.name, p.value]),
    );
    expect(props['sbom-rush:generator']).toBe('deploy-lockfile-v9');
    expect(props).not.toHaveProperty('sbom-rush:ladder-rung');
    expect(readManifest(repoDir).scenarios['app-a']?.generator).toBe('deploy-lockfile-v9');
  });

  it("names suppliers from the repo's rush-sbom-plugin.json, and the root's as metadata.supplier", () => {
    const repoDir = writePnpmRepo();
    const target = writeDeployOutput(repoDir, 'deploy-x', 'app-a');
    const before = runSbom({ cwd: repoDir, targetFolder: target }).results[0];
    expect(before?.bom?.metadata?.supplier).toBeUndefined();
    expect(before?.ntia?.fields.find((f) => f.field === 'Supplier name')?.present).toBe(false);

    writeSupplierSettings(repoDir, { workspaceSupplier: 'Example Corp' });
    const after = runSbom({ cwd: repoDir, targetFolder: target }).results[0];
    expect(after?.valid).toBe(true);
    expect(after?.bom?.metadata?.supplier).toEqual({ name: 'Example Corp' });
    expect(after?.bom?.metadata?.component?.supplier).toEqual({ name: 'Example Corp' });
    expect(after?.ntia?.fields.find((f) => f.field === 'Supplier name')).toEqual({
      field: 'Supplier name',
      present: true,
      detail: '1/1 components name a supplier',
    });
  });

  it('refuses supplier settings it cannot read as a usage error, before generating', () => {
    const repoDir = writePnpmRepo();
    const target = writeDeployOutput(repoDir, 'deploy-x', 'app-a');
    writeSupplierSettings(repoDir, { suppliers: { '*': 'Example Corp' } });
    expect(() => runSbom({ cwd: repoDir, targetFolder: target })).toThrow(UsageError);
    expect(vi.mocked(generateSbom)).not.toHaveBeenCalled();
  });
});

describe('runSbom orchestration', () => {
  it('resolves a relative --target-folder against the invoked folder, not the Rush root (audit S2)', () => {
    const repoDir = writeNpmRepo();
    writeDeployOutput(repoDir, 'deploy-x', 'app-a');
    const invoked = path.join(repoDir, 'apps', 'app-a');
    fs.mkdirSync(invoked, { recursive: true });
    const run = runSbom({ cwd: invoked, repoRoot: repoDir, targetFolder: '../../common/deploy-x' });
    // The deploy output was found and read (the npm refusal comes from
    // generation, after the metadata), proving resolution against the
    // invoked folder.
    expect(run.results[0]?.mainProject).toBe('app-a');
    expect(run.results[0]?.error).toMatch(/uses npm/);
    expect(run.outDir).toBe(path.join(repoDir, 'common', 'deploy-sbom'));
  });

  it('reads locations from its options only, never from RUSH_INVOKED_FOLDER', () => {
    const repoDir = writeNpmRepo();
    writeDeployOutput(repoDir, 'deploy-x', 'app-a');
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    vi.stubEnv('RUSH_INVOKED_FOLDER', elsewhere);
    try {
      const run = runSbom({ cwd: repoDir, targetFolder: 'common/deploy-x' });
      expect(run.results[0]?.mainProject).toBe('app-a');
      expect(run.outDir).toBe(path.join(repoDir, 'common', 'deploy-sbom'));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('finds the repository by walking up from cwd when repoRoot is absent', () => {
    const repoDir = writeNpmRepo();
    writeDeployOutput(repoDir, 'deploy-x', 'app-a');
    const invoked = path.join(repoDir, 'apps', 'app-a');
    fs.mkdirSync(invoked, { recursive: true });
    const run = runSbom({ cwd: invoked, targetFolder: '../../common/deploy-x', out: 'out' });
    expect(run.results[0]?.mainProject).toBe('app-a');
    expect(run.outDir).toBe(path.join(repoDir, 'out'));
  });

  it('routes --target-folder metadata failures through the scenario error path, exit 1 (audit N5)', () => {
    const repoDir = writeNpmRepo();
    const notDeploy = path.join(repoDir, 'empty');
    fs.mkdirSync(notDeploy);
    const run = runSbom({ cwd: repoDir, targetFolder: notDeploy });
    expect(run.exitCode).toBe(1);
    expect(run.results[0]?.error).toContain('extractor-metadata.json');
  });

  it('rejects multiple --scenario values with --target-folder as a UsageError (exit 2, plan 003)', () => {
    const repoDir = writeNpmRepo();
    expect(() => runSbom({ cwd: repoDir, targetFolder: 'x', scenarios: ['a', 'b'] })).toThrow(
      /at most one --scenario/,
    );
    try {
      runSbom({ cwd: repoDir, targetFolder: 'x', scenarios: ['a', 'b'] });
      expect.unreachable('runSbom should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(UsageError);
    }
  });

  it('expands a multi-name scenario into one job per deployment project (audit S3)', () => {
    const repoDir = writeNpmRepo();
    fs.writeFileSync(
      path.join(repoDir, 'common', 'config', 'rush', 'deploy-apps.json'),
      JSON.stringify({ deploymentProjectNames: ['app-a', 'app-b'] }),
    );
    // only app-b was deployed
    writeDeployOutput(repoDir, 'deploy-apps', 'app-b');
    const run = runSbom({ cwd: repoDir });
    const byKey = new Map(run.results.map((r) => [r.scenario, r]));
    expect([...byKey.keys()].toSorted()).toEqual(['apps--app-a', 'apps--app-b']);
    // app-a: not deployed → explicit, actionable error naming --project
    expect(byKey.get('apps--app-a')?.error).toMatch(/rush deploy --scenario apps --project app-a/);
    // app-b: found its deploy output and reached generation
    expect(byKey.get('apps--app-b')?.error).toMatch(/uses npm/);
  });

  it('marks only the deployments with no deploy output, and still fails the run', () => {
    const repoDir = writeNpmRepo();
    const config = path.join(repoDir, 'common', 'config', 'rush');
    fs.writeFileSync(
      path.join(config, 'deploy-a.json'),
      JSON.stringify({ deploymentProjectNames: ['app-a'] }),
    );
    fs.writeFileSync(
      path.join(config, 'deploy-b.json'),
      JSON.stringify({ deploymentProjectNames: ['app-b'] }),
    );
    fs.writeFileSync(
      path.join(config, 'deploy-stale.json'),
      JSON.stringify({ deploymentProjectNames: ['app-removed'] }),
    );
    writeDeployOutput(repoDir, 'deploy-a', 'app-a');
    const run = runSbom({ cwd: repoDir });
    expect(run.exitCode).toBe(1);
    expect(run.results.map((r) => [r.scenario, r.deployOutputMissing ?? false, r.error])).toEqual([
      // deployed, reached generation (npm is refused there)
      ['a', false, expect.stringMatching(/^This Rush repo uses npm/)],
      // not deployed in this checkout
      ['b', true, expect.stringMatching(/^No deploy output found for scenario "b"/)],
      // stale: names a project rush.json does not list
      [
        'stale',
        false,
        expect.stringMatching(
          /^Deploy scenario "stale" .* "app-removed", which rush.json does not list/,
        ),
      ],
    ]);
  });

  it('writes scoped-name SBOM keys with flattened filenames in target-folder mode (audit N1)', () => {
    const repoDir = writeNpmRepo();
    const target = writeDeployOutput(repoDir, 'deploy-scoped', '@scope/app');
    const run = runSbom({ cwd: repoDir, targetFolder: target });
    // generation refused → no SBOM written, but the scenario key must be
    // usable: no crash, and the manifest records the scoped key
    expect(Object.keys(readManifest(repoDir).scenarios)).toEqual(['@scope/app']);
    expect(run.results[0]?.error).toMatch(/uses npm/);
    expect(run.results[0]?.error).not.toContain('ENOENT');
  });

  it.skipIf(process.platform === 'win32')(
    'leaves a pre-planted old predictable temp symlink untouched and still writes the report',
    () => {
      const repoDir = writePnpmRepo();
      const target = writeDeployOutput(repoDir, 'deploy-x', 'app-a');
      const outDir = path.join(repoDir, 'common', 'deploy-sbom');
      const outFile = path.join(outDir, 'app-a.cdx.json');
      const external = path.join(tmp, 'external-target.txt');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(external, 'must remain untouched');
      fs.symlinkSync(external, `${outFile}.${process.pid}.tmp`, 'file');
      generateFixedBom();

      const run = runSbom({ cwd: repoDir, targetFolder: target });

      expect(run.exitCode).toBe(0);
      expect(fs.readFileSync(external, 'utf8')).toBe('must remain untouched');
      expect(fs.existsSync(outFile)).toBe(true);
      expect(fs.existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
    },
  );
});

describe('runSbom SBOM/manifest publication', () => {
  it('does not overwrite an existing artifact that the manifest does not own', () => {
    const repoDir = writePnpmRepo();
    const target = writeDeployOutput(repoDir, 'deploy-x', 'app-a');
    const outDir = path.join(repoDir, 'common', 'deploy-sbom');
    const occupied = path.join(outDir, 'app-a.cdx.json');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(occupied, 'pre-existing artifact');
    generateFixedBom();

    const run = runSbom({ cwd: repoDir, targetFolder: target });

    expect(run.exitCode).toBe(0);
    expect(fs.readFileSync(occupied, 'utf8')).toBe('pre-existing artifact');
    expect(readManifest(repoDir).scenarios['app-a']?.file).toMatch(
      /^app-a--[a-f0-9]{64}\.cdx\.json$/,
    );
  });

  it('keeps colliding flattened project names in distinct artifacts across runs', () => {
    const firstName = '@a/b__c';
    const secondName = '@a__b/c';
    const repoDir = writePnpmRepo();
    const firstTarget = writeDeployOutput(repoDir, 'deploy-first', firstName);
    const secondTarget = writeDeployOutput(repoDir, 'deploy-second', secondName);
    generateFixedBom();

    for (const target of [firstTarget, secondTarget]) {
      expect(runSbom({ cwd: repoDir, targetFolder: target }).exitCode).toBe(0);
    }

    const manifest = readManifest(repoDir);
    const first = manifest.scenarios[firstName]!;
    const second = manifest.scenarios[secondName]!;
    expect(first.file).not.toBe(second.file);
    for (const entry of [first, second]) {
      const hash = createHash('sha256')
        .update(fs.readFileSync(path.join(repoDir, 'common', 'deploy-sbom', entry.file)))
        .digest('hex');
      expect(entry.sha256).toBe(hash);
    }
  });

  it('records the hash of the exact bytes present after a competing replacement', () => {
    const repoDir = writePnpmRepo();
    const target = writeDeployOutput(repoDir, 'deploy-x', 'app-a');
    generateFixedBom();
    const renameSync = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      renameSync(from, to);
      if (String(to).endsWith('.cdx.json')) fs.appendFileSync(to, ' ');
    });

    try {
      expect(runSbom({ cwd: repoDir, targetFolder: target }).exitCode).toBe(0);
    } finally {
      renameSpy.mockRestore();
    }

    const outFile = path.join(repoDir, 'common', 'deploy-sbom', 'app-a.cdx.json');
    const actualHash = createHash('sha256').update(fs.readFileSync(outFile)).digest('hex');
    expect(readManifest(repoDir).scenarios['app-a']?.sha256).toBe(actualHash);
  });
});

describe('runSbom exit code 3 (audit N7 — --fail-on-invalid)', () => {
  it('exits 3 when a generated SBOM fails CycloneDX 1.6 validation and --fail-on-invalid is set', () => {
    const repoDir = writePnpmRepo();
    const target = writeDeployOutput(repoDir, 'deploy-x', 'app-a');
    generateFixedBom({ valid: false });
    const run = runSbom({ cwd: repoDir, targetFolder: target, failOnInvalid: true });
    expect(run.exitCode).toBe(3);
    expect(run.results[0]?.valid).toBe(false);
    expect(run.results[0]?.error).toBeUndefined(); // generation succeeded; only validation failed
  });

  it('records valid:false but exits 0 when --fail-on-invalid is unset (same invalid input)', () => {
    const repoDir = writePnpmRepo();
    const target = writeDeployOutput(repoDir, 'deploy-x', 'app-a');
    generateFixedBom({ valid: false });
    const run = runSbom({ cwd: repoDir, targetFolder: target });
    expect(run.exitCode).toBe(0);
    expect(run.results[0]?.valid).toBe(false);
  });
});

describe('runSbom top-level throw classification: UsageError (exit 2) vs plain Error (exit 1) — plan 003', () => {
  it('classifies "not a Rush repo" (findRushRepo failure) as a UsageError', () => {
    // tmp is a fresh realTmpDir() dir under os.tmpdir() with no rush.json in it
    // or any parent — findRushRepo's walk-up-to-root throw path.
    try {
      runSbom({ cwd: tmp });
      expect.unreachable('runSbom should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(UsageError);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('rush.json');
    }
  });

  it('classifies "no deploy scenarios found" as a UsageError', () => {
    // writeNpmRepo() creates common/config/rush/ but writes no deploy*.json
    // into it, so discoverScenarios finds zero scenarios.
    const repoDir = writeNpmRepo();
    try {
      runSbom({ cwd: repoDir });
      expect.unreachable('runSbom should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(UsageError);
      expect((err as Error).message).toContain('No deploy scenarios found');
    }
  });

  it('classifies an unknown --scenario name as a UsageError (exit 2, verification F2)', () => {
    // A real deploy-web.json exists, but the user asked for a scenario that
    // does not — a usage error (exit 2), not a runtime failure (exit 1).
    const repoDir = writeNpmRepo();
    fs.writeFileSync(
      path.join(repoDir, 'common', 'config', 'rush', 'deploy-web.json'),
      JSON.stringify({ deploymentProjectNames: ['app-a'] }),
    );
    try {
      runSbom({ cwd: repoDir, scenarios: ['nope'] });
      expect.unreachable('runSbom should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(UsageError);
      expect((err as Error).message).toContain('"nope" not found');
    }
  });

  it('leaves an unrelated top-level throw (malformed scenario config JSON) as a plain Error, not UsageError', () => {
    // A parse/config failure is NOT reclassified (only "unknown scenario
    // name" is — see the test above) — a malformed file must still map to
    // exit 1 (runtime), not exit 2, proving the split is a narrow allowlist
    // rather than "every throw from scenarios.ts defaults to usage".
    const repoDir = writeNpmRepo();
    fs.writeFileSync(
      path.join(repoDir, 'common', 'config', 'rush', 'deploy-bad.json'),
      '{ not valid json',
    );
    try {
      runSbom({ cwd: repoDir });
      expect.unreachable('runSbom should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(UsageError);
      expect((err as Error).message).toContain('deploy-bad.json');
    }
  });

  // Failure class: multi-scenario `rush sbom` re-reads, YAML-parses and Zod-validates the entire
  // workspace `pnpm-lock.yaml` once per scenario instead of reusing the parsed lockfile.
  it('reads and parses pnpm-lock.yaml once across multiple deploy scenarios (SB-1)', () => {
    const apps = ['app-a', 'app-b', 'app-c', 'app-d'];
    const repoDir = writePnpmRepo(apps);
    for (const app of apps) {
      fs.writeFileSync(
        path.join(repoDir, 'common', 'config', 'rush', `deploy-${app}.json`),
        JSON.stringify({
          deploymentProjectNames: [app],
          targetFolder: `common/deploy-${app}`,
        }),
      );
      writeDeployOutput(repoDir, `deploy-${app}`, app);
    }
    let lockfileReads = 0;
    const origReadFileSync = fs.readFileSync;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(function (
      file,
      ...rest
    ): ReturnType<typeof fs.readFileSync> {
      if (typeof file === 'string' && file.endsWith('pnpm-lock.yaml')) lockfileReads++;
      return Reflect.apply(origReadFileSync, fs, [file, ...rest]) as ReturnType<
        typeof fs.readFileSync
      >;
    });
    try {
      const run = runSbom({ cwd: repoDir, failOnInvalid: true });
      expect(run.exitCode).toBe(0);
      expect(run.results).toHaveLength(apps.length);
      expect(run.results.every((r) => r.valid === true)).toBe(true);
      expect(lockfileReads).toBe(1);
    } finally {
      readSpy.mockRestore();
    }
  });
});
