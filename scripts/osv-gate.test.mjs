import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { gate } from './osv-gate.mjs';

const NOW = Date.parse('2026-12-09T00:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 24 * 60 * 60 * 1000).toISOString();
const report = (...vulns) => ({
  results: [
    {
      source: { path: 'common/config/rush/pnpm-lock.yaml' },
      packages: [{ package: { name: 'pkg', version: '1.0.0' }, vulnerabilities: vulns }],
    },
  ],
});
const vuln = (id, severity, age) => ({
  id,
  published: age === undefined ? undefined : daysAgo(age),
  database_specific: severity ? { severity } : {},
});

test('osv-gate: an empty report passes', () => {
  assert.deepEqual(gate({ results: [] }, NOW).blocked, []);
  assert.deepEqual(gate({}, NOW).blocked, []);
});

test('osv-gate: high or critical older than 60 days blocks; 60 days or newer does not', () => {
  assert.equal(gate(report(vuln('GHSA-a', 'HIGH', 61)), NOW).blocked.length, 1);
  assert.equal(gate(report(vuln('GHSA-b', 'CRITICAL', 90)), NOW).blocked.length, 1);
  assert.equal(gate(report(vuln('GHSA-c', 'HIGH', 60)), NOW).blocked.length, 0);
  assert.equal(gate(report(vuln('GHSA-d', 'CRITICAL', 3)), NOW).blocked.length, 0);
});

test('osv-gate: moderate and low never block, however old', () => {
  assert.equal(gate(report(vuln('GHSA-e', 'MODERATE', 400), vuln('GHSA-f', 'LOW', 400)), NOW).blocked.length, 0);
});

test('osv-gate: unrated or undated high-risk entries fail closed; malicious packages block at once', () => {
  assert.equal(gate(report(vuln('GHSA-g', undefined, 61)), NOW).blocked.length, 1);
  assert.equal(gate(report(vuln('GHSA-h', 'HIGH')), NOW).blocked.length, 1);
  assert.equal(gate(report(vuln('MAL-2026-1', undefined, 0)), NOW).blocked[0].why, 'malicious package');
});

test('osv-gate: CLI exits 0 pass, 1 blocking, 2 malformed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'osv-gate-'));
  const cli = fileURLToPath(new URL('./osv-gate.mjs', import.meta.url));
  const run = (body) => {
    const file = join(dir, `r${Math.random()}.json`);
    writeFileSync(file, body);
    return spawnSync(process.execPath, [cli, file, '--now', '2026-12-09T00:00:00Z'], { encoding: 'utf8' }).status;
  };
  assert.equal(run(JSON.stringify(report(vuln('GHSA-c', 'HIGH', 10)))), 0);
  assert.equal(run(JSON.stringify(report(vuln('GHSA-a', 'HIGH', 61)))), 1);
  assert.equal(run('{not json'), 2);
  assert.equal(run(JSON.stringify({ results: 'nope' })), 2);
});

test('osv-gate: the CLI runs when its path has a space or goes through a symlink', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'osv-gate-path-'));
  const source = fileURLToPath(new URL('./osv-gate.mjs', import.meta.url));
  const spaced = join(dir, 'with space');
  mkdirSync(spaced);
  copyFileSync(source, join(spaced, 'osv-gate.mjs'));
  const accented = join(dir, 'caf\u00e9');
  mkdirSync(accented);
  copyFileSync(source, join(accented, 'osv-gate.mjs'));
  const linked = join(dir, 'linked');
  let canLink = true;
  try {
    symlinkSync(spaced, linked, 'dir');
  } catch {
    canLink = false;
  }
  const blocking = join(dir, 'blocking.json');
  writeFileSync(
    blocking,
    JSON.stringify({
      results: [
        {
          source: { path: 'pnpm-lock.yaml' },
          packages: [
            {
              package: { name: 'evil', version: '1.0.0' },
              vulnerabilities: [{ id: 'MAL-2026-0001' }],
            },
          ],
        },
      ],
    }),
  );
  const run = (script) =>
    spawnSync(process.execPath, [script, blocking, '--now', '2026-12-09T00:00:00Z'], {
      encoding: 'utf8',
    });
  for (const script of [join(spaced, 'osv-gate.mjs'), join(accented, 'osv-gate.mjs')]) {
    const result = run(script);
    assert.equal(result.status, 1, script);
    assert.match(result.stdout, /BLOCK MAL-2026-0001/);
  }
  if (!canLink) return t.skip('symlinks are not available');
  const result = run(join(linked, 'osv-gate.mjs'));
  assert.equal(result.status, 1);
  assert.match(result.stdout, /BLOCK MAL-2026-0001/);
});

test('osv workflow: every committed lockfile that an install reads is scanned', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const workflow = readFileSync(join(root, '.github/workflows/osv.yml'), 'utf8');
  const scanned = new Set([...workflow.matchAll(/^\s+-L (\S+)/gm)].map((m) => m[1]));
  const tracked = spawnSync('git', ['ls-files', '*pnpm-lock.yaml'], { cwd: root, encoding: 'utf8' });
  assert.equal(tracked.status, 0);
  const installed = tracked.stdout
    .split('\n')
    .filter((file) => file && !file.includes('__fixtures__'));
  assert.ok(installed.length >= 4);
  assert.deepEqual(installed.filter((file) => !scanned.has(file)), []);
});
