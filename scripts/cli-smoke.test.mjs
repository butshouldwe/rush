// Smoke test for the built packages: every published plugin's CLI starts and prints its help, and
// every Rush plugin entry point loads. It needs `rush build` first and fails, rather than skips,
// when a build output is missing. CI runs it on Windows, where the unit suites do not run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const published = fs
  .readdirSync(path.join(root, 'packages'))
  .map((name) => path.join(root, 'packages', name))
  .filter((dir) => fs.existsSync(path.join(dir, 'package.json')))
  .map((dir) => ({ dir, pkg: JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) }))
  .filter(({ pkg }) => pkg.private !== true);

test('there are published plugins to smoke-test', () => {
  assert.ok(published.length >= 4, `found ${published.map(({ pkg }) => pkg.name).join(', ')}`);
});

for (const { dir, pkg } of published) {
  test(`${pkg.name}: every bin prints its help and exits 0`, () => {
    for (const [name, bin] of Object.entries(pkg.bin ?? {})) {
      const file = path.join(dir, bin);
      assert.ok(fs.existsSync(file), `${name}: ${bin} is missing; run rush build first`);
      const run = spawnSync(process.execPath, [file, '--help'], {
        encoding: 'utf8',
        timeout: 60_000,
      });
      assert.equal(run.error, undefined, `${name}: ${run.error?.message}`);
      assert.equal(run.status, 0, `${name} --help exited ${run.status}\n${run.stderr}`);
      assert.match(run.stdout, /\S/, `${name} --help printed nothing`);
    }
  });

  test(`${pkg.name}: every Rush plugin entry point loads`, () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'rush-plugin-manifest.json'), 'utf8'),
    );
    for (const plugin of manifest.plugins) {
      if (!plugin.entryPoint) continue;
      const entry = path.join(dir, plugin.entryPoint);
      assert.ok(fs.existsSync(entry), `${plugin.pluginName}: ${plugin.entryPoint} is missing`);
      const loaded = require(entry);
      assert.equal(
        typeof (loaded.default ?? loaded),
        'function',
        `${plugin.pluginName} exports no plugin`,
      );
    }
  });
}
