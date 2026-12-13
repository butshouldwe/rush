// Filesystem-call budgets. Workspace metadata (rush.json, every package.json, the registry) is
// read once per invocation, so every operation's filesystem work grows linearly with the number
// of projects. These tests fail if any operation regresses to re-reading the workspace per
// project/domain pair (O(P²·D)).
import { expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '../dist/index.js';
import * as json from '../dist/json.js';
import { ReadContext } from '../dist/read-context.js';
import { doc, fixture, saveRegistry, registry, scratch } from './support.mjs';

const counted = [
  'readFileSync',
  'openSync',
  'realpathSync',
  'lstatSync',
  'statSync',
  'readdirSync',
];

/**
 * Runs `operation` while counting synchronous fs calls: `total`, `calls` per function, and
 * `manifestReads`, which counts readFileSync per package.json.
 */
async function countFs(root, operation) {
  const originals = Object.fromEntries(counted.map((name) => [name, fs[name]]));
  const counts = { total: 0, calls: {}, manifestReads: new Map() };
  for (const name of counted) {
    const original = originals[name];
    counts.calls[name] = 0;
    const wrapped = function (...args) {
      counts.total++;
      counts.calls[name]++;
      const file = String(args[0]);
      if (name === 'readFileSync' && file.startsWith(root) && file.endsWith('/package.json'))
        counts.manifestReads.set(file, (counts.manifestReads.get(file) ?? 0) + 1);
      return Reflect.apply(original, this, args);
    };
    if (original.native) wrapped.native = original.native;
    fs[name] = wrapped;
  }
  try {
    await operation();
  } finally {
    for (const name of counted) fs[name] = originals[name];
  }
  return counts;
}

/** `projects` projects × `domains` domains, each document inheriting a project-local base. */
function workspace(projects, domains) {
  const f = fixture({ root: fs.realpathSync(scratch()) });
  const entries = Array.from({ length: projects }, (_, i) => ({
    packageName: `@example/p${i}`,
    projectFolder: `apps/p${i}`,
  }));
  f.put('rush.json', { projects: entries });
  const reg = registry(f);
  reg.domains = Array.from({ length: domains }, (_, d) => ({
    ...reg.domains[0],
    name: `tool${d}`,
    projectFile: `config/tool${d}.json`,
  }));
  saveRegistry(f, reg);
  for (const { packageName, projectFolder } of entries) {
    f.put(`${projectFolder}/package.json`, { name: packageName, version: '1.0.0' });
    for (let d = 0; d < domains; d++) {
      const domain = `tool${d}`;
      f.put(`${projectFolder}/config/base${d}.json`, { ...doc({ channel: 'base' }), domain });
      f.put(`${projectFolder}/config/tool${d}.json`, {
        ...doc({ addons: ['local'] }, { extends: `./base${d}.json` }),
        domain,
      });
    }
  }
  return { ...f, client: createClient({ root: f.root }) };
}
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
