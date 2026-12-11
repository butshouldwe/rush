import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  expectOk,
  fixturePatchApplies,
  fixtureRoot,
  gitStatusTestbed,
  normalizeBom,
  normalizeManifest,
  readJson,
  rush,
  rushUpdate,
  testbedRoot,
} from './lib.js';

const sbomOut = path.join(fixtureRoot, 'common', 'deploy-sbom');
const goldenDir = path.join(testbedRoot, 'golden');

interface Component {
  hashes?: unknown;
  externalReferences?: unknown;
  pedigree?: {
    ancestors?: Array<{ hashes?: unknown; externalReferences?: unknown }>;
    patches?: unknown[];
  };
  properties?: Array<{ name: string }>;
}

/**
 * The goldens are the patched form: kleur carries a pedigree (its tarball is
 * the ancestor) and its pnpm patch hash. Where this Rush and pnpm drop the
 * patch (fixturePatchApplies), sbom reports kleur as the plain tarball: the
 * ancestor's hashes (and tarball URL, when the lockfile has one) on the
 * component, no pedigree, no patch-hash property. That is the inverse of how
 * sbom describes a patched package: the tarball's hashes and URL move to
 * pedigree.ancestors (rush-sbom-plugin src/lockfileBom.ts, the patch_hash
 * paragraph of the lockfile reader's doc comment).
 */
function withoutPatches(bom: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(bom) as { components?: Component[] };
  for (const component of copy.components ?? []) {
    if (component.pedigree?.patches === undefined) continue;
    const ancestor = component.pedigree.ancestors?.[0];
    component.hashes = ancestor?.hashes;
    if (ancestor?.externalReferences !== undefined) {
      component.externalReferences = ancestor.externalReferences;
    }
    delete component.pedigree;
    const properties = (component.properties ?? []).filter(
      (property) => property.name !== 'sbom-rush:pnpm-patch-hash',
    );
    if (properties.length > 0) component.properties = properties;
    else delete component.properties;
  }
  return copy;
}

/**
 * The acceptance flow from RUSH-PLUGINS-PRD §4: pack the plugin → wire the
 * autoinstaller → rush update → rush deploy per scenario → invoke the real
 * `rush sbom` custom command → assert on artifacts. The plugin is never
 * imported; it is invoked through Rush's own plugin machinery.
 */
beforeAll(() => {
  fs.rmSync(sbomOut, { recursive: true, force: true });

  expectOk(rush(['update-autoinstaller', '--name', 'rush-plugins']), 'rush update-autoinstaller');
  expectOk(rushUpdate(), 'rush update');
  expectOk(
    rush(['deploy', '--scenario', 'web', '--target-folder', 'common/deploy-web', '--overwrite']),
    'rush deploy web',
  );
  expectOk(
    rush(['deploy', '--scenario', 'docs', '--target-folder', 'common/deploy-docs', '--overwrite']),
    'rush deploy docs',
  );
}, 600_000);

describe('rush sbom (the real custom command, via the autoinstaller)', () => {
  it('runs end-to-end and produces one SBOM per scenario plus a manifest', () => {
    const result = rush(['sbom']);
    expectOk(result, 'rush sbom');
    expect(fs.existsSync(path.join(sbomOut, 'web.cdx.json'))).toBe(true);
    expect(fs.existsSync(path.join(sbomOut, 'docs.cdx.json'))).toBe(true);
    expect(fs.existsSync(path.join(sbomOut, 'manifest.json'))).toBe(true);
  }, 240_000);

  it('web SBOM contains exactly the shipped closure and not the devDependency', () => {
    const bom = readJson(path.join(sbomOut, 'web.cdx.json'));
    const entries = bom.components as Array<{ group?: string; name: string; version: string }>;
    const components = entries
      .map((c) => `${c.group ? `${c.group}/` : ''}${c.name}@${c.version}`)
      .toSorted();
    expect(components).toEqual([
      // the scoped workspace project, and the scoped package it pulls from the scoped registry
      '@fixture/lib-s@1.0.0',
      '@nodelib/fs.stat@2.0.5',
      // patched in common/pnpm-patches
      'kleur@4.1.5',
      'lib-a@1.0.0',
      'lib-b@1.0.0',
      'mri@1.2.0',
      // `ms-legacy` is an npm: alias of ms@2.1.2, shipped beside ms@2.1.3
      'ms@2.1.2',
      'ms@2.1.3',
    ]);
    const names = entries.map((c) => c.name);
    // Plant #4: build-tool is a devDependency workspace project — pnpm's
    // filter traverses it, but it never shipped, so neither it nor its deps
    // may leak in (verified failure mode on microsoft/rush-example).
    expect(names).not.toContain('build-tool');
    expect(names).not.toContain('picocolors');
    // The nested test-data manifest under web-app/test/fixtures is not a project.
    expect(names).not.toContain('legacy-config-fixture');
    expect(names).not.toContain('left-pad');
  });

  it('web SBOM dependency graph has no dangling refs', () => {
    const bom = readJson(path.join(sbomOut, 'web.cdx.json'));
    const meta = bom.metadata as { component: { 'bom-ref'?: string } };
    const known = new Set([
      meta.component['bom-ref'],
      ...(bom.components as Array<{ 'bom-ref'?: string }>).map((c) => c['bom-ref']),
    ]);
    for (const dep of bom.dependencies as Array<{ ref: string; dependsOn?: string[] }>) {
      expect(known.has(dep.ref), `dangling ref ${dep.ref}`).toBe(true);
      for (const target of dep.dependsOn ?? []) {
        expect(known.has(target), `dangling edge ${dep.ref} -> ${target}`).toBe(true);
      }
    }
  });

  it('records the ladder rung and stamp in SBOM metadata', () => {
    const bom = readJson(path.join(sbomOut, 'web.cdx.json'));
    const metadata = bom.metadata as {
      properties: Array<{ name: string; value: string }>;
      component: { name: string };
    };
    const props = Object.fromEntries(metadata.properties.map((p) => [p.name, p.value]));
    expect(metadata.component.name).toBe('web-app');
    expect(props['sbom-rush:scenario']).toBe('web');
    expect(props['sbom-rush:generator']).toBe('deploy-lockfile-v9');
    expect(props).not.toHaveProperty('sbom-rush:ladder-rung');
    const tools = (bom.metadata as { tools: { components: Array<{ name: string }> } }).tools;
    expect(tools.components.map((tool) => tool.name)).toEqual(['@butshouldwe/rush-sbom-plugin']);
    // No pnpm process: a recording pnpm first on PATH is never invoked.
    const shimDir = path.join(testbedRoot, 'tmp', 'pnpm-shim');
    const calls = path.join(shimDir, 'calls.log');
    fs.rmSync(shimDir, { recursive: true, force: true });
    fs.mkdirSync(shimDir, { recursive: true });
    fs.writeFileSync(path.join(shimDir, 'pnpm'), `#!/bin/sh\necho "$@" >> "${calls}"\nexit 1\n`, {
      mode: 0o755,
    });
    const shimmed = { PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}` };
    expectOk(rush(['sbom', '--scenario', 'web'], shimmed), 'rush sbom, recording pnpm on PATH');
    expect(fs.existsSync(calls), 'pnpm was invoked').toBe(false);
    expect(props['sbom-rush:git-sha']).toMatch(/^[0-9a-f]{40}$/);
  });

  it('both scenarios validate against the CycloneDX 1.6 schema and differ as planted', () => {
    const manifest = readJson(path.join(sbomOut, 'manifest.json'));
    const scenarios = manifest.scenarios as Record<
      string,
      { valid: boolean; componentCount: number; rung: number; error: string | null }
    >;
    expect(scenarios.web?.valid).toBe(true);
    expect(scenarios.docs?.valid).toBe(true);
    expect(scenarios.web?.error).toBeNull();
    expect(scenarios.docs?.error).toBeNull();
    expect(scenarios.web?.componentCount).toBe(8);
    expect(scenarios.docs?.componentCount).toBe(1);
  });

  it('--scenario narrows and exit codes stay meaningful', () => {
    const result = rush(['sbom', '--scenario', 'web']);
    expectOk(result, 'rush sbom --scenario web');
    const bad = rush(['sbom', '--scenario', 'nope']);
    expect(bad.status).not.toBe(0);
  }, 240_000);

  it('matches the committed golden artifacts (volatile fields normalized)', () => {
    const patched = fixturePatchApplies();
    if (process.env.UPDATE_GOLDENS) {
      // The goldens are the patched form, so only a run that applies the patch writes them.
      expect(patched, 'UPDATE_GOLDENS on a Rush and pnpm that apply the kleur patch').toBe(true);
      fs.mkdirSync(goldenDir, { recursive: true });
      for (const file of ['web.cdx.json', 'docs.cdx.json']) {
        const normalized = normalizeBom(readJson(path.join(sbomOut, file)));
        fs.writeFileSync(path.join(goldenDir, file), `${JSON.stringify(normalized, null, 2)}\n`);
      }
      const normalizedManifest = normalizeManifest(readJson(path.join(sbomOut, 'manifest.json')));
      fs.writeFileSync(
        path.join(goldenDir, 'manifest.json'),
        `${JSON.stringify(normalizedManifest, null, 2)}\n`,
      );
    }
    for (const file of ['web.cdx.json', 'docs.cdx.json']) {
      const actual = normalizeBom(readJson(path.join(sbomOut, file)));
      const golden = readJson(path.join(goldenDir, file));
      expect(actual, file).toEqual(patched ? golden : withoutPatches(golden));
    }
    const actualManifest = normalizeManifest(readJson(path.join(sbomOut, 'manifest.json')));
    const goldenManifest = readJson(path.join(goldenDir, 'manifest.json'));
    expect(actualManifest).toEqual(goldenManifest);
  });

  it('leaves the repo clean (§0 no-mutation rule)', () => {
    expect(gitStatusTestbed()).toEqual([]);
  });
});
