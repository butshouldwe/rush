import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const manifest = JSON.parse(
  readFileSync(new URL('../packages/rush-config-plugin/package.json', import.meta.url), 'utf8'),
);
assert.equal(manifest.dependencies.effect, '4.0.6', 'rush-config-plugin must pin Effect exactly');
console.log('rush-config-plugin pins effect 4.0.6');
