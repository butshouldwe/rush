// Filesystem-call budgets. Workspace metadata (rush.json, every package.json, the registry) is
// read once per invocation, so every operation's filesystem work grows linearly with the number
// of projects. These tests fail if any operation regresses to re-reading the workspace per
// project/domain pair (O(P²·D)).
import { expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as json from '../dist/json.js';
import { ReadContext } from '../dist/read-context.js';
import { countFs, registry, saveRegistry, workspace } from './support.mjs';

const edit = (value) => ({
  requestVersion: 1,
  edits: [
    { project: '@example/p0', domain: 'tool0', operation: 'set', pointer: '/channel', value },
  ],
});
const perManifest = (counts) => [...new Set(counts.manifestReads.values())];

async function countSchemaWork(root, operation) {
  const read = vi.spyOn(ReadContext.prototype, 'readText');
  const parse = vi.spyOn(json, 'parseJson');
  const files = (spy, index) =>
    spy.mock.calls
      .map((args) => args[index])
      .filter((file) => path.dirname(file) === path.join(root, 'schemas'))
      .map((file) => path.basename(file));
  try {
    await operation();
    return { reads: files(read, 0), parses: files(parse, 1) };
  } finally {
    read.mockRestore();
    parse.mockRestore();
  }
}

// Nearly every project lacks a given domain's document, so a pass of gets asks about a missing
// path once per project. With no candidate staged, nothing can stand there, so the path is not
// resolved: resolving it walked its ancestors twice per get.
test("a get of a project with no document does not resolve the document's missing path", async () => {
  const f = workspace(1, 1);
  const reg = registry(f);
  reg.domains.push({ ...reg.domains[0], name: 'absent', projectFile: 'config/absent.json' });
  saveRegistry(f, reg);
  const original = fs.realpathSync;
  const resolved = [];
  const wrapped = function (...args) {
    resolved.push(String(args[0]));
    return Reflect.apply(original, this, args);
  };
  wrapped.native = original.native;
  fs.realpathSync = wrapped;
  try {
    const result = await f.client.get({ project: '@example/p0', domain: 'absent', optional: true });
    expect(result.absent).toBe(true);
  } finally {
    fs.realpathSync = original;
  }
  expect(resolved).not.toContain(path.join(f.root, 'apps/p0/config/absent.json'));
  expect(resolved).not.toContain(path.join(f.root, 'apps/p0/config'));
});

test('validate reads shared schemas for every project but parses each only once', async () => {
  const f = workspace(2, 1);
  const work = await countSchemaWork(f.root, async () => {
    expect(await f.client.validate()).toMatchObject({ valid: true, counts: { passed: 2 } });
  });
  const schemas = ['effective.json', 'fragment.json'];
  expect(work.reads).toEqual([...schemas, ...schemas]);
  expect(work.parses).toEqual(schemas);
});

test('identical resources at distinct paths parse separately in each invocation', async () => {
  const f = workspace(2, 2);
  const reg = registry(f);
  for (const domain of reg.domains) {
    const file = `schemas/${domain.name}.json`;
    f.put(file, {});
    domain.versions['1.0.0'].resources = [file];
  }
  saveRegistry(f, reg);
  const work = await countSchemaWork(f.root, async () => {
    expect((await f.client.validate()).valid).toBe(true);
    expect((await f.client.validate()).valid).toBe(true);
  });
  const shared = ['effective.json', 'fragment.json'];
  const schemas = ['tool0.json', ...shared, 'tool1.json', ...shared];
  expect(work.reads).toEqual([...schemas, ...schemas, ...schemas, ...schemas]);
  expect(work.parses).toEqual([...schemas, ...schemas]);
});

test.each([1, 3])(
  'validate reads each package.json exactly once with %i domain(s)',
  async (domains) => {
    const f = workspace(8, domains);
    const counts = await countFs(f.root, async () => {
      const result = await f.client.validate();
      expect(result.valid).toBe(true);
      expect(result.evaluated).toHaveLength(8 * domains);
    });
    expect(counts.manifestReads.size).toBe(8);
    expect(perManifest(counts)).toEqual([1]);
  },
);

test('preview reads each package.json once per invocation', async () => {
  const f = workspace(8, 2);
  const counts = await countFs(f.root, () => f.client.previewEdits(edit('changed')));
  expect(counts.manifestReads.size).toBe(8);
  expect(perManifest(counts)).toEqual([1]);
});

test('apply reads each package.json once per revalidating preview', async () => {
  const f = workspace(8, 2);
  const plan = await f.client.previewEdits(edit('changed'));
  const counts = await countFs(f.root, async () => {
    expect((await f.client.applyEdits(plan)).status).toBe('success');
  });
  expect(counts.manifestReads.size).toBe(8);
  expect(perManifest(counts)).toEqual([2]);
});

// A recording preview observes every ancestor of every path it reads. Walking each chain once
// per preview costs about 60 lstat calls per project here; re-walking it on every read cost
// over 300.
test('preview walks each ancestor chain once per invocation', async () => {
  const f = workspace(32, 1);
  const counts = await countFs(f.root, () => f.client.previewEdits(edit('changed')));
  expect(counts.calls.lstatSync).toBeLessThan(100 * 32);
});

// Quadrupling the projects must at most quadruple the work; quadratic growth would multiply it
// by up to sixteen. The bound leaves room for measurement slack without admitting P².
test.each(['validate', 'preview', 'apply'])(
  '%s filesystem work grows linearly with projects',
  async (operation) => {
    const run = async (projects) => {
      const f = workspace(projects, 1);
      const plan = operation === 'apply' ? await f.client.previewEdits(edit('changed')) : undefined;
      const counts = await countFs(f.root, () =>
        operation === 'validate'
          ? f.client.validate()
          : operation === 'preview'
            ? f.client.previewEdits(edit('changed'))
            : f.client.applyEdits(plan),
      );
      return counts.total;
    };
    const small = await run(8);
    const large = await run(32);
    expect(large / small).toBeLessThan(4.5);
  },
);
