// A client's get and explain resolve one project each, so a pass over every project used to read
// every package.json once per project. The client now keeps one workspace read for them while
// rush.json, the registry and the asked project's package.json keep their status.
import { afterEach, expect, test, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '../dist/index.js';
import { countFs, doc, registry, saveRegistry, scratch, workspace } from './support.mjs';

const resolved = { channel: 'base', addons: ['local'] };
const query = (i) => ({ project: `@example/p${i}`, domain: 'tool0' });
const get = (f, i, client = f.client) => client.get(query(i));
const failure = (code) => ({ diagnostics: [expect.objectContaining({ code })] });
const readsPerManifest = (counts) => [...new Set(counts.manifestReads.values())];
const old = 1_000_000_000;

/**
 * A file that changed within two seconds of a read is never trusted to be unchanged after it,
 * and the files a test writes are milliseconds old. Moving the clock a minute on makes them old
 * enough for the client to keep its read. File times still come from the file system.
 */
function settle() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 60_000);
}
afterEach(() => {
  vi.useRealTimers();
});
/** Long enough for any file system's clock to stamp a later change differently. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 50));

test('a get for every project reads each package.json once', async () => {
  const f = workspace(8, 1);
  settle();
  const counts = await countFs(f.root, async () => {
    for (let i = 0; i < 8; i++) expect((await get(f, i)).values).toEqual(resolved);
  });
  expect(counts.manifestReads.size).toBe(8);
  expect(readsPerManifest(counts)).toEqual([1]);
});

test('an explain for every project reads each package.json once', async () => {
  const f = workspace(8, 1);
  settle();
  const counts = await countFs(f.root, async () => {
    for (let i = 0; i < 8; i++) expect((await f.client.explain(query(i))).valid).toBe(true);
  });
  expect(readsPerManifest(counts)).toEqual([1]);
});

test("a single-project get or explain reads only that project's package.json", async () => {
  const f = workspace(8, 1);
  settle();
  const getCounts = await countFs(f.root, async () => {
    expect((await get(f, 0)).values).toEqual(resolved);
  });
  expect([...getCounts.manifestReads.keys()]).toEqual([path.join(f.root, 'apps/p0/package.json')]);
  expect(readsPerManifest(getCounts)).toEqual([1]);

  const freshClient = createClient({ root: f.root });
  const explainCounts = await countFs(f.root, async () => {
    expect((await freshClient.explain(query(3))).valid).toBe(true);
  });
  expect([...explainCounts.manifestReads.keys()]).toEqual([
    path.join(f.root, 'apps/p3/package.json'),
  ]);
  expect(readsPerManifest(explainCounts)).toEqual([1]);
});

test("validate with a project filter reads only the selected project's package.json", async () => {
  const f = workspace(8, 1);
  const counts = await countFs(f.root, async () => {
    const result = await f.client.validate({ projects: ['@example/p2'] });
    expect(result.valid).toBe(true);
    expect(result.evaluated).toEqual([{ project: '@example/p2', domain: 'tool0' }]);
  });
  expect([...counts.manifestReads.keys()]).toEqual([path.join(f.root, 'apps/p2/package.json')]);
  expect(readsPerManifest(counts)).toEqual([1]);
});

test('absent optional reads do not eagerly load Ajv or authoring modules', () => {
  const f = workspace(4, 1);
  const reg = registry(f);
  reg.domains.push({ ...reg.domains[0], name: 'absent', projectFile: 'config/absent.json' });
  saveRegistry(f, reg);
  const entry = pathToFileURL(path.resolve(import.meta.dirname, '../dist/index.js')).href;
  const probe = `
    import { moduleLoadList } from 'node:process';
    const { createClient } = await import(${JSON.stringify(entry)});
    const client = createClient({ root: process.argv[1] });
    const res = await client.get({ project: '@example/p0', domain: 'absent', optional: true });
    if (!res.absent) throw new Error('expected absent');
    process.stdout.write(JSON.stringify(moduleLoadList));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe, f.root], {
    encoding: 'utf8',
  });
  expect(child.status, child.stderr).toBe(0);
  const loaded = JSON.parse(child.stdout).join('\n');
  expect(loaded).not.toContain('/ajv/');
  expect(loaded).not.toContain('authoring.js');
  expect(loaded).not.toContain('edits.js');
  expect(loaded).not.toContain('candidates.js');
  expect(loaded).not.toContain('semantic.js');
  expect(loaded).not.toContain('rush-pack.js');
});

test('a read within two seconds of a change is not kept, even when every mtime is old', async () => {
  const f = workspace(4, 1);
  const files = [
    'rush.json',
    'common/config/rush-plugins/rush-config-plugin.json',
    ...[0, 1, 2, 3].map((i) => `apps/p${i}/package.json`),
  ];
  // The clock is real here, so only the change times are recent.
  for (const file of files) fs.utimesSync(path.join(f.root, file), old, old);
  const counts = await countFs(f.root, async () => {
    for (let i = 0; i < 4; i++) expect((await get(f, 0)).values).toEqual(resolved);
  });
  expect([...counts.manifestReads.keys()]).toEqual([path.join(f.root, 'apps/p0/package.json')]);
  expect(readsPerManifest(counts)).toEqual([4]);
});

test('a project added to rush.json between gets is found', async () => {
  const f = workspace(2, 1);
  settle();
  expect((await get(f, 0)).values).toEqual(resolved);
  await expect(get(f, 2)).rejects.toMatchObject(failure('UNKNOWN_PROJECT'));
  f.put('apps/p2/package.json', { name: '@example/p2', version: '1.0.0' });
  f.put('apps/p2/config/tool0.json', { ...doc({ channel: 'new' }), domain: 'tool0' });
  f.put('rush.json', {
    projects: [0, 1, 2].map((i) => ({
      packageName: `@example/p${i}`,
      projectFolder: `apps/p${i}`,
    })),
  });
  expect((await get(f, 2)).values).toEqual({ channel: 'new' });
  expect((await f.client.explain(query(2))).valid).toBe(true);
});

test('a registry change between gets is seen', async () => {
  const f = workspace(1, 1);
  settle();
  expect((await get(f, 0)).values).toEqual(resolved);
  const reg = registry(f);
  reg.domains[0].projectFile = 'config/base0.json';
  saveRegistry(f, reg);
  expect((await get(f, 0)).values).toEqual({ channel: 'base' });
});

test("the asked project's package.json is checked on every get, even with its size and mtime unchanged", async () => {
  const f = workspace(1, 1);
  const manifest = path.join(f.root, 'apps/p0/package.json');
  fs.utimesSync(manifest, old, old);
  settle();
  expect((await get(f, 0)).values).toEqual(resolved);
  const before = fs.statSync(manifest);
  await tick();
  // Same length, same inode, and the modification time put back: only the change time moves.
  const renamed = fs.readFileSync(manifest, 'utf8').split('@example/p0').join('@example/q0');
  fs.writeFileSync(manifest, renamed);
  fs.utimesSync(manifest, old, old);
  const after = fs.statSync(manifest);
  expect([after.size, after.ino, after.mtimeMs]).toEqual([before.size, before.ino, before.mtimeMs]);
  expect(after.ctimeMs).not.toBe(before.ctimeMs);
  await expect(get(f, 0)).rejects.toMatchObject(failure('PROJECT_NAME_MISMATCH'));
});

test('a client reached through a link reads the repository the link names now', async () => {
  const a = workspace(1, 1);
  const b = workspace(1, 1);
  b.put('apps/p0/config/tool0.json', { ...doc({ channel: 'b' }), domain: 'tool0' });
  const link = path.join(fs.realpathSync(scratch()), 'repository');
  fs.symlinkSync(a.root, link);
  const client = createClient({ root: link });
  settle();
  expect((await get(a, 0, client)).values).toEqual(resolved);
  fs.unlinkSync(link);
  fs.symlinkSync(b.root, link);
  expect((await get(a, 0, client)).values).toEqual({ channel: 'b' });
});

test("another project's package.json is checked by validate on every call, not by a kept get", async () => {
  const f = workspace(2, 1);
  settle();
  expect((await get(f, 0)).values).toEqual(resolved);
  f.put('apps/p1/package.json', { name: '@example/renamed', version: '1.0.0' });
  // The answer for p0 does not depend on p1's package.json, so the kept read still gives it.
  expect((await get(f, 0)).values).toEqual(resolved);
  await expect(get(f, 1)).rejects.toMatchObject(failure('PROJECT_NAME_MISMATCH'));
  await expect(f.client.validate()).rejects.toMatchObject(failure('PROJECT_NAME_MISMATCH'));
});
