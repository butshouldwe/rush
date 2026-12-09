import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  inspectManifestLock,
  tryReclaimManifestLock,
  tryReleaseManifestLock,
  writeManifest,
} from './manifest.js';
import type { ScenarioResult } from './types.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbom-run-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  delete process.env.RUSH_INVOKED_FOLDER;
});

function result(scenario: string, overrides: Partial<ScenarioResult> = {}): ScenarioResult {
  return { scenario, mainProject: scenario, attempts: [], ...overrides };
}

describe('writeManifest ordering', () => {
  it('orders scenario keys by code unit, independent of the runtime locale', () => {
    // Multi-project scenario keys embed project names, which may contain "_", "." and "-".
    const keys = ['web--a_b', 'web--a.b', 'web--a-b'];
    writeManifest(
      tmp,
      'a'.repeat(40),
      keys.map((key) => result(key)),
      new Map(),
      { explicitOut: true },
    );
    const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'manifest.json'), 'utf8')) as {
      scenarios: Record<string, unknown>;
    };
    expect(Object.keys(manifest.scenarios)).toEqual(['web--a-b', 'web--a.b', 'web--a_b']);
  });
});

describe('writeManifest merge semantics (audit S1)', () => {
  it('a scoped run preserves other scenarios whose SBOMs still exist', () => {
    fs.writeFileSync(path.join(tmp, 'docs.cdx.json'), '{}');
    writeManifest(tmp, 'a'.repeat(40), [
      result('docs', {
        outFile: path.join(tmp, 'docs.cdx.json'),
        sha256: 'x',
        componentCount: 1,
        valid: true,
      }),
    ]);
    fs.writeFileSync(path.join(tmp, 'web.cdx.json'), '{}');
    writeManifest(tmp, 'a'.repeat(40), [
      result('web', {
        outFile: path.join(tmp, 'web.cdx.json'),
        sha256: 'y',
        componentCount: 5,
        valid: true,
      }),
    ]);
    const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'manifest.json'), 'utf8')) as {
      scenarios: Record<string, { sha256: string | null }>;
    };
    expect(Object.keys(manifest.scenarios).toSorted()).toEqual(['docs', 'web']);
    expect(manifest.scenarios.docs?.sha256).toBe('x');
  });

  it('prunes entries whose SBOM file has been deleted', () => {
    fs.writeFileSync(path.join(tmp, 'docs.cdx.json'), '{}');
    writeManifest(tmp, 'a'.repeat(40), [
      result('docs', { outFile: path.join(tmp, 'docs.cdx.json'), sha256: 'x' }),
    ]);
    fs.rmSync(path.join(tmp, 'docs.cdx.json'));
    fs.writeFileSync(path.join(tmp, 'web.cdx.json'), '{}');
    writeManifest(tmp, 'a'.repeat(40), [
      result('web', { outFile: path.join(tmp, 'web.cdx.json'), sha256: 'y' }),
    ]);
    const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'manifest.json'), 'utf8')) as {
      scenarios: Record<string, unknown>;
    };
    expect(Object.keys(manifest.scenarios)).toEqual(['web']);
  });

  it('tolerates a corrupt existing manifest', () => {
    fs.writeFileSync(path.join(tmp, 'manifest.json'), '{ not json');
    writeManifest(tmp, 'a'.repeat(40), [result('web')]);
    const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'manifest.json'), 'utf8')) as {
      scenarios: Record<string, unknown>;
    };
    expect(Object.keys(manifest.scenarios)).toEqual(['web']);
  });

  it('preserves a scenario entry another (concurrent) run wrote directly to disk (finding #17)', () => {
    // Simulate a concurrent `rush sbom` run: it writes its own scenario (B)
    // to manifest.json directly (not via this process's writeManifest),
    // representing another process's write landing on disk. Our run only
    // knows about scenario A; both must survive the merge.
    fs.writeFileSync(path.join(tmp, 'a.cdx.json'), '{}');
    writeManifest(tmp, 'a'.repeat(40), [
      result('a', { outFile: path.join(tmp, 'a.cdx.json'), sha256: 'a-sha' }),
    ]);

    fs.writeFileSync(path.join(tmp, 'b.cdx.json'), '{}');
    const raced = JSON.parse(fs.readFileSync(path.join(tmp, 'manifest.json'), 'utf8')) as {
      scenarios: Record<string, unknown>;
    };
    raced.scenarios.b = { mainProject: 'b', file: 'b.cdx.json', sha256: 'b-sha' };
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify(raced, null, 2));

    writeManifest(tmp, 'a'.repeat(40), [
      result('a', { outFile: path.join(tmp, 'a.cdx.json'), sha256: 'a-sha' }),
    ]);

    const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'manifest.json'), 'utf8')) as {
      scenarios: Record<string, { sha256: string | null }>;
    };
    expect(Object.keys(manifest.scenarios).toSorted()).toEqual(['a', 'b']);
    expect(manifest.scenarios.b?.sha256).toBe('b-sha');
  });

  it('releases the exclusive lock after writing (no lockfile left behind)', () => {
    fs.writeFileSync(path.join(tmp, 'a.cdx.json'), '{}');
    writeManifest(tmp, 'a'.repeat(40), [
      result('a', { outFile: path.join(tmp, 'a.cdx.json'), sha256: 'a-sha' }),
    ]);
    expect(fs.existsSync(path.join(tmp, 'manifest.json.lock'))).toBe(false);
  });

  it('releases the lock even when the write throws (no lockfile wedged on failure, verification F4)', () => {
    // Make manifest.json a directory so the atomic rename fails *inside* the
    // locked section (outDir exists → lock is acquired → writeFileAtomic's
    // rename onto a directory throws). The finally must still drop the lock.
    const manifestPath = path.join(tmp, 'manifest.json');
    fs.mkdirSync(manifestPath); // a directory where the file should be
    expect(() => writeManifest(tmp, 'a'.repeat(40), [result('web')])).toThrow();
    expect(fs.existsSync(`${manifestPath}.lock`)).toBe(false);
  });

  it('reclaims a malformed lock (a crashed writer cannot wedge the manifest forever)', () => {
    fs.writeFileSync(path.join(tmp, 'a.cdx.json'), '{}');
    const lockPath = path.join(tmp, 'manifest.json.lock');
    fs.writeFileSync(lockPath, '');

    writeManifest(tmp, 'a'.repeat(40), [
      result('a', { outFile: path.join(tmp, 'a.cdx.json'), sha256: 'a-sha' }),
    ]);

    const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'manifest.json'), 'utf8')) as {
      scenarios: Record<string, unknown>;
    };
    expect(Object.keys(manifest.scenarios)).toEqual(['a']);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('does not reclaim an old lock while its owner process is alive', () => {
    const lockPath = path.join(tmp, 'manifest.json.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'live-owner' }));
    const old = Date.now() / 1000 - 60;
    fs.utimesSync(lockPath, old, old);

    const observed = inspectManifestLock(lockPath);

    expect(tryReclaimManifestLock(lockPath, observed)).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it('does not remove a successor lock after observing an abandoned predecessor', () => {
    const lockPath = path.join(tmp, 'manifest.json.lock');
    fs.writeFileSync(lockPath, 'malformed predecessor');
    const predecessor = inspectManifestLock(lockPath);

    fs.rmSync(lockPath);
    const successor = JSON.stringify({ pid: process.pid, token: 'successor' });
    fs.writeFileSync(lockPath, successor);

    expect(tryReclaimManifestLock(lockPath, predecessor)).toBe(false);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(successor);
  });

  it('recovers a reclaim marker stranded by a dead claimant (no publication DoS)', () => {
    const lockPath = path.join(tmp, 'manifest.json.lock');
    fs.writeFileSync(lockPath, 'abandoned lock');
    const observed = inspectManifestLock(lockPath);
    // A reclaimer crashed after taking the marker: its token names a dead pid.
    fs.writeFileSync(`${lockPath}.reclaim`, `999999-${'f'.repeat(24)}`);

    expect(tryReclaimManifestLock(lockPath, observed)).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(`${lockPath}.reclaim`)).toBe(false);
  });

  it('does not clear a live claimant\u2019s reclaim marker', () => {
    const lockPath = path.join(tmp, 'manifest.json.lock');
    fs.writeFileSync(lockPath, 'abandoned lock');
    const observed = inspectManifestLock(lockPath);
    const marker = `${process.pid}-${'a'.repeat(24)}`;
    fs.writeFileSync(`${lockPath}.reclaim`, marker);

    expect(tryReclaimManifestLock(lockPath, observed)).toBe(false);
    expect(fs.readFileSync(`${lockPath}.reclaim`, 'utf8')).toBe(marker);
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it('does not release a successor lock with a predecessor owner token', () => {
    const lockPath = path.join(tmp, 'manifest.json.lock');
    const successor = JSON.stringify({ pid: process.pid, token: 'successor' });
    fs.writeFileSync(lockPath, successor);

    expect(tryReleaseManifestLock(lockPath, 'predecessor')).toBe(false);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(successor);
  });
});
