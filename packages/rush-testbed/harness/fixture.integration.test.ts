import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  expectOk,
  fixturePatchApplies,
  fixturePnpmVersion,
  fixtureRoot,
  gitStatusTestbed,
  readJson,
  rush,
  rushUpdate,
} from './lib.js';

/**
 * The fixture's realism plants (README, "The fixture"). A plant is worth
 * having only while the toolchain really installs it, so this suite fails
 * the moment one goes inert. It asserts on what Rush and pnpm produced, not
 * on a plugin, at whatever Rush and pnpm this run pins.
 */
const temp = path.join(fixtureRoot, 'common', 'temp');
const webApp = path.join(fixtureRoot, 'projects', 'web-app');
const libS = path.join(fixtureRoot, 'projects', 'shared', 'lib-s');
const plantLine = '// rush-testbed plant: a pnpm-patched dependency (common/pnpm-patches).';

function installedManifest(from: string, name: string): { name: string; version: string } {
  return readJson(path.join(from, 'node_modules', ...name.split('/'), 'package.json'));
}

beforeAll(() => {
  expectOk(rush(['update-autoinstaller', '--name', 'rush-plugins']), 'rush update-autoinstaller');
  expectOk(rushUpdate(), 'rush update');
}, 600_000);

describe('fixture plants (what Rush and pnpm installed)', () => {
  it('installs with the pnpm this run asked for', () => {
    // Rush links common/temp/pnpm-local to <Rush global folder>/pnpm-<version>.
    const target = fs.readlinkSync(path.join(temp, 'pnpm-local'));
    expect(path.basename(target)).toBe(`pnpm-${fixturePnpmVersion()}`);
  });

  it('links the scoped workspace project from its nested folder', () => {
    expect(fs.realpathSync(path.join(webApp, 'node_modules', '@fixture', 'lib-s'))).toBe(
      fs.realpathSync(libS),
    );
  });

  it('installs the npm: alias as the aliased package, beside the direct version', () => {
    expect(installedManifest(webApp, 'ms-legacy')).toMatchObject({ name: 'ms', version: '2.1.2' });
    expect(installedManifest(webApp, 'ms')).toMatchObject({ name: 'ms', version: '2.1.3' });
  });

  it('routes the scoped dependency through the scoped registry', () => {
    expect(fs.readFileSync(path.join(temp, '.npmrc'), 'utf8')).toContain(
      '@nodelib:registry=https://registry.yarnpkg.com/',
    );
    expect(installedManifest(libS, '@nodelib/fs.stat')).toMatchObject({ version: '2.0.5' });
  });

  it('never installs the nested test-data manifest', () => {
    const nested = path.join(webApp, 'test', 'fixtures', 'legacy-config');
    expect(fs.existsSync(path.join(nested, 'package.json'))).toBe(true);
    expect(fs.existsSync(path.join(nested, 'node_modules'))).toBe(false);
    expect(fs.readFileSync(path.join(temp, 'pnpm-lock.yaml'), 'utf8')).not.toContain('left-pad');
  });

  it('applies the kleur patch exactly when this Rush and pnpm support it', () => {
    const supported = fixturePatchApplies();
    const kleur = fs.realpathSync(path.join(webApp, 'node_modules', 'kleur'));
    expect(fs.readFileSync(path.join(kleur, 'index.mjs'), 'utf8').includes(plantLine)).toBe(
      supported,
    );
    expect(fs.readFileSync(path.join(temp, 'pnpm-lock.yaml'), 'utf8').includes('patch_hash=')).toBe(
      supported,
    );
  });

  it('leaves the repo clean (§0 no-mutation rule)', () => {
    expect(gitStatusTestbed()).toEqual([]);
  });
});
