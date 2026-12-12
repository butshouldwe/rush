import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSbom } from './run.js';
import type { CdxBom, ExtractorMetadata } from './types.js';
import { realTmpDir } from './testing/realTmpDir.js';

/**
 * `rush sbom` end to end on a repo with Rush subspaces, from files Rush and
 * pnpm wrote (`__fixtures__/README.md`, `subspace-workspace/`): two subspaces,
 * each its own pnpm workspace and lockfile, each pinning a different `ms`.
 * Reading the wrong lockfile cannot pass, because the SBOM must equal what the
 * deploy folder holds.
 */

const FIXTURE = new URL('./__fixtures__/subspace-workspace/', import.meta.url);
const fixturePath = (relative: string): string => new URL(relative, FIXTURE).pathname;

let repo: string;

/** Copy a fixture file or folder into the repo. */
function copy(relative: string): void {
  fs.cpSync(fixturePath(relative), path.join(repo, relative), { recursive: true });
}

/**
 * Lay down `common/deploy-<scenario>` as `rush deploy` left it: the recorded
 * extractor-metadata.json, the shipped projects' manifests, the manifest of
 * every installed package root it recorded, and the links it recorded.
 */
function deploy(scenario: string): ExtractorMetadata {
  const recorded = `deploy-${scenario}`;
  const target = path.join(repo, 'common', `deploy-${scenario}`);
  const meta = JSON.parse(
    fs.readFileSync(fixturePath(`${recorded}/extractor-metadata.json`), 'utf8'),
  ) as ExtractorMetadata;
  const packages = JSON.parse(
    fs.readFileSync(fixturePath(`${recorded}/deployed-packages.json`), 'utf8'),
  ) as Record<string, { name: string; version: string }>;
  const write = (relative: string, content: string): void => {
    const file = path.join(target, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('extractor-metadata.json', JSON.stringify(meta));
  for (const project of meta.projects) {
    write(
      `${project.path}/package.json`,
      fs.readFileSync(fixturePath(`${project.path}/package.json`), 'utf8'),
    );
  }
  for (const [relative, manifest] of Object.entries(packages)) {
    write(relative, JSON.stringify(manifest));
  }
  for (const { linkPath, targetPath } of meta.links ?? []) {
    const at = path.join(target, ...linkPath.split('/'));
    fs.mkdirSync(path.dirname(at), { recursive: true });
    const linked = path.relative(path.dirname(at), path.join(target, ...targetPath.split('/')));
    fs.symlinkSync(linked, at, process.platform === 'win32' ? 'junction' : 'dir');
  }
  return meta;
}

const readBom = (file: string): CdxBom => JSON.parse(fs.readFileSync(file, 'utf8')) as CdxBom;

const property = (bom: CdxBom, name: string): string | undefined =>
  bom.metadata?.properties?.find((p) => p.name === name)?.value;

/** The `integrity` a lockfile records for one package, decoded to hex. */
function lockfileHash(subspace: string, key: string): string {
  const text = fs.readFileSync(fixturePath(`common/temp/${subspace}/pnpm-lock.yaml`), 'utf8');
  const match = new RegExp(
    `\\n  ${key.replace('.', '\\.')}:\\n    resolution: \\{integrity: sha512-([^}]+)\\}`,
  ).exec(text);
  if (!match) throw new Error(`fixture: no integrity for ${key} in ${subspace}`);
  return Buffer.from(match[1]!, 'base64').toString('hex');
}

beforeEach(() => {
  repo = realTmpDir('sbom-subspaces-');
  for (const relative of ['rush.json', 'common', 'projects']) copy(relative);
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('Rush subspaces end to end', () => {
  it("describes each deployment from its own subspace's lockfile", () => {
    deploy('web');
    deploy('cli');
    const run = runSbom({ cwd: repo });
    expect(run.results.map((r) => [r.scenario, r.error ?? 'ok', r.valid])).toEqual([
      ['cli', 'ok', true],
      ['web', 'ok', true],
    ]);
    expect(run.exitCode).toBe(0);

    const web = readBom(path.join(run.outDir, 'web.cdx.json'));
    expect(web.metadata?.component?.purl).toBe('pkg:npm/%40example/web-app@1.0.0');
    expect(web.components?.map((c) => c['bom-ref'])).toEqual([
      'pkg:npm/lib-a@1.0.0',
      'pkg:npm/mri@1.2.0',
      'pkg:npm/ms@2.1.3',
    ]);
    expect(property(web, 'sbom-rush:subspace')).toBe('default');
    expect(web.components?.find((c) => c.name === 'ms')?.hashes).toEqual([
      { alg: 'SHA-512', content: lockfileHash('default', 'ms@2.1.3') },
    ]);

    const cli = readBom(path.join(run.outDir, 'cli.cdx.json'));
    expect(cli.metadata?.component?.purl).toBe('pkg:npm/%40example/cli@0.3.0');
    expect(cli.components?.map((c) => c['bom-ref'])).toEqual([
      'pkg:npm/lib-t@0.1.0',
      'pkg:npm/ms@2.1.2',
      'pkg:npm/picocolors@1.1.1',
    ]);
    expect(property(cli, 'sbom-rush:subspace')).toBe('tools');
    expect(cli.components?.find((c) => c.name === 'ms')?.hashes).toEqual([
      { alg: 'SHA-512', content: lockfileHash('tools', 'ms@2.1.2') },
    ]);
    expect(cli.dependencies).toEqual([
      {
        ref: 'pkg:npm/%40example/cli@0.3.0',
        dependsOn: ['pkg:npm/lib-t@0.1.0', 'pkg:npm/picocolors@1.1.1'],
      },
      { ref: 'pkg:npm/lib-t@0.1.0', dependsOn: ['pkg:npm/ms@2.1.2'] },
      { ref: 'pkg:npm/ms@2.1.2', dependsOn: [] },
      { ref: 'pkg:npm/picocolors@1.1.1', dependsOn: [] },
    ]);
  });

  it("fails when a deployment's subspace was not installed, and does not read another lockfile", () => {
    deploy('cli');
    fs.rmSync(path.join(repo, 'common', 'temp', 'tools'), { recursive: true });
    // A lockfile where a repo without subspaces keeps it must not be read instead.
    fs.copyFileSync(
      fixturePath('common/temp/default/pnpm-lock.yaml'),
      path.join(repo, 'common', 'temp', 'pnpm-lock.yaml'),
    );
    const [result] = runSbom({ cwd: repo, scenarios: ['cli'] }).results;
    expect(result?.error).toBe(
      `the subspace "tools" lockfile ${path.join(repo, 'common', 'temp', 'tools', 'pnpm-lock.yaml')} ` +
        'is missing - run `rush install` (or `rush update`) first',
    );
  });

  it('reads the single workspace lockfile once subspaces are turned off', () => {
    deploy('web');
    fs.writeFileSync(
      path.join(repo, 'common', 'config', 'rush', 'subspaces.json'),
      '{\n  // Rush writes comments here\n  "subspacesEnabled": false\n}\n',
    );
    const [result] = runSbom({ cwd: repo, scenarios: ['web'] }).results;
    expect(result?.error).toMatch(
      /^the workspace lockfile .*common\/temp\/pnpm-lock\.yaml is missing/,
    );

    // Rush ignores `subspaceName` without subspaces: one lockfile at common/temp.
    fs.copyFileSync(
      fixturePath('common/temp/default/pnpm-lock.yaml'),
      path.join(repo, 'common', 'temp', 'pnpm-lock.yaml'),
    );
    const lockfile = path.join(repo, 'common', 'temp', 'pnpm-lock.yaml');
    fs.writeFileSync(
      lockfile,
      fs.readFileSync(lockfile, 'utf8').replaceAll('../../../projects/', '../../projects/'),
    );
    const [again] = runSbom({ cwd: repo, scenarios: ['web'] }).results;
    expect(again?.error).toBeUndefined();
    expect(property(again!.bom!, 'sbom-rush:subspace')).toBeUndefined();
  });
});
