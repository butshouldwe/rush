// Native-format domains: a tool's own json or jsonc file, read as the tool reads it, with no
// envelope. The registry carries the contract; the file stays the tool's.
import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { cli, doc, fixture, registry, saveRegistry } from './support.mjs';

const lintSchema = {
  type: 'object',
  properties: {
    rules: { type: 'object', additionalProperties: { enum: ['off', 'warn', 'error'] } },
    ignore: { type: 'array', items: { type: 'string' } },
  },
  additionalProperties: false,
};

/** The one-project fixture plus a native `lint` domain beside its envelope `tool` domain. */
function nativeFixture(lint = {}) {
  const f = fixture();
  const write = (file, text) => {
    const target = path.join(f.root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  f.put('schemas/lint.json', lintSchema);
  const reg = registry(f);
  reg.domains.push({
    name: 'lint',
    projectFile: 'config/lint.json',
    format: 'jsonc',
    versions: { '1.0.0': { schema: 'schemas/lint.json' } },
    ...lint,
  });
  saveRegistry(f, reg);
  return { ...f, write };
}

const commented =
  '{\n  // read by the tool itself\n  "rules": { "no-console": "warn" },\n  "ignore": ["dist"],\n}\n';

test('a jsonc domain reads the whole file as its values, comments and all', async () => {
  const f = nativeFixture();
  f.write('apps/app/config/lint.json', commented);
  const file = path.join(f.root, 'apps/app/config/lint.json');
  const value = await f.client.get({ project: '@example/app', domain: 'lint' });
  expect(value).toMatchObject({
    contractVersion: '1.0.0',
    absent: false,
    sources: [file],
    values: { rules: { 'no-console': 'warn' }, ignore: ['dist'] },
    provenance: { '/rules/no-console': { source: file, authoredLocally: true } },
  });
  expect(await f.client.validate({ domains: ['lint'] })).toMatchObject({
    valid: true,
    diagnostics: [],
  });
});

test("a native file that breaks the registered schema is reported at the tool's own pointer", async () => {
  const f = nativeFixture();
  f.write('apps/app/config/lint.json', '{ "rules": { "no-console": "loud" } }');
  const result = await f.client.validate({ domains: ['lint'] });
  expect(result.valid).toBe(false);
  expect(result.diagnostics).toEqual([
    expect.objectContaining({
      code: 'SCHEMA_INVALID',
      project: '@example/app',
      domain: 'lint',
      file: path.join(f.root, 'apps/app/config/lint.json'),
      pointer: '/rules/no-console',
    }),
  ]);
});

test('a json domain reads strict JSON: a comment or trailing comma is what the tool would reject', async () => {
  const f = nativeFixture({ format: 'json' });
  f.write('apps/app/config/lint.json', commented);
  await expect(f.client.get({ project: '@example/app', domain: 'lint' })).rejects.toMatchObject({
    diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: 'INVALID_JSON', message: 'InvalidCommentToken' }),
    ]),
  });
  f.write('apps/app/config/lint.json', '{ "rules": { "no-console": "warn" } }');
  expect((await f.client.get({ project: '@example/app', domain: 'lint' })).values.rules).toEqual({
    'no-console': 'warn',
  });
});

test('a native file must hold an object', async () => {
  const f = nativeFixture();
  f.write('apps/app/config/lint.json', '["warn"]');
  await expect(f.client.get({ project: '@example/app', domain: 'lint' })).rejects.toMatchObject({
    diagnostics: [expect.objectContaining({ code: 'NATIVE_NOT_OBJECT' })],
  });
});

test("a native domain reads the rig profile's copy only when its resolution is rig", async () => {
  const f = nativeFixture();
  // A rig whose default profile carries a lint file; the project has none of its own. (Rig
  // package names must end in -rig: @rushstack/rig-package refuses others.)
  f.put('apps/app/config/rig.json', { rigPackageName: '@example/lint-rig' });
  f.put('apps/app/node_modules/@example/lint-rig/package.json', {
    name: '@example/lint-rig',
    version: '1.0.0',
  });
  const profileCopy = 'apps/app/node_modules/@example/lint-rig/profiles/default/config/lint.json';
  f.write(profileCopy, '{ "rules": { "no-console": "error" } }');
  // resolution "none" (the default): the tool reads only the project's file, so it is absent.
  expect(
    await f.client.get({ project: '@example/app', domain: 'lint', optional: true }),
  ).toMatchObject({ absent: true });
  const reg = registry(f);
  reg.domains[1].resolution = 'rig';
  saveRegistry(f, reg);
  const value = await f.client.get({ project: '@example/app', domain: 'lint' });
  expect(value.values).toEqual({ rules: { 'no-console': 'error' } });
  expect(value.sources).toEqual([fs.realpathSync(path.join(f.root, profileCopy))]);
  expect(value.provenance['/rules'].authoredLocally).toBe(false);
});

test('the registry refuses a native domain with a choice of versions or inheritance fields', async () => {
  const cases = [
    [
      {
        versions: {
          '1.0.0': { schema: 'schemas/lint.json' },
          '2.0.0': { schema: 'schemas/lint.json' },
        },
      },
      'exactly one version',
    ],
    [
      {
        versions: { '1.0.0': { schema: 'schemas/lint.json', fragmentSchema: 'schemas/lint.json' } },
      },
      'fragmentSchema',
    ],
    [
      { versions: { '1.0.0': { schema: 'schemas/lint.json', projectOwned: ['/rules'] } } },
      'projectOwned',
    ],
    [{ format: 'envelope', resolution: 'rig' }, 'resolution applies only'],
  ];
  for (const [lint, message] of cases) {
    const f = nativeFixture(lint);
    // eslint-disable-next-line no-await-in-loop -- one fixture at a time keeps the cases readable.
    await expect(f.client.discover()).rejects.toMatchObject({
      diagnostics: [
        expect.objectContaining({
          code: 'NATIVE_DOMAIN_INVALID',
          message: expect.stringContaining(message),
        }),
      ],
    });
  }
});

test('authoring refuses a native domain, and a native domain does not block authoring of others', async () => {
  const f = nativeFixture();
  f.write('apps/app/config/lint.json', commented);
  await expect(
    f.client.previewEdits({
      requestVersion: 1,
      edits: [
        {
          project: '@example/app',
          domain: 'lint',
          operation: 'set',
          pointer: '/ignore',
          value: [],
        },
      ],
    }),
  ).rejects.toMatchObject({
    diagnostics: [
      expect.objectContaining({
        code: 'NATIVE_READ_ONLY',
        nextAction: expect.stringContaining('previewCandidates'),
      }),
    ],
  });
  // The envelope domain's preview still establishes every consumer's scope, the native one included.
  const plan = await f.client.previewEdits({
    requestVersion: 1,
    edits: [
      {
        project: '@example/app',
        domain: 'tool',
        operation: 'set',
        pointer: '/channel',
        value: 'beta',
      },
    ],
  });
  expect(plan.targets.map((t) => [t.domain, t.changed])).toEqual([['tool', true]]);
});

test('previewCandidates checks proposed native contents without writing them', async () => {
  const f = nativeFixture();
  const file = path.join(f.root, 'apps/app/config/lint.json');
  const preview = await f.client.previewCandidates({
    documents: [{ project: '@example/app', domain: 'lint', contents: commented }],
  });
  expect(preview.results[0].values).toEqual({ rules: { 'no-console': 'warn' }, ignore: ['dist'] });
  expect(fs.existsSync(file)).toBe(false);
  await expect(
    f.client.previewCandidates({
      documents: [
        { project: '@example/app', domain: 'lint', contents: '{ "rules": { "a": "loud" } }' },
      ],
    }),
  ).rejects.toMatchObject({
    diagnostics: [expect.objectContaining({ code: 'SCHEMA_INVALID', pointer: '/rules/a' })],
  });
});

test('discover reports each domain format, and the CLI validates a native domain end to end', () => {
  const f = nativeFixture();
  f.put('apps/app/config/tool.json', doc({ channel: null }));
  f.write('apps/app/config/lint.json', commented);
  const discovered = cli(f, ['discover']);
  expect(discovered.envelope.data.domains.map((d) => [d.name, d.format])).toEqual([
    ['lint', 'jsonc'],
    ['tool', 'envelope'],
  ]);
  const validated = cli(f, ['validate']);
  expect(validated.status).toBe(0);
  expect(validated.envelope.scope.evaluated).toEqual([
    { project: '@example/app', domain: 'lint' },
    { project: '@example/app', domain: 'tool' },
  ]);
});
