// Plans and paths must not depend on how the repository was reached or on the process locale,
// and a plan that cannot apply must say why.
import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createClient } from '../dist/index.js';
import { cli, doc, fixture, scratch } from './support.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const setChannel = (value, project = '@example/app') => ({
  requestVersion: 1,
  edits: [{ project, domain: 'tool', operation: 'set', pointer: '/channel', value }],
});

/** A fixture whose only symbolic link is `link`, pointing at its physical root. */
function linkedFixture() {
  const physical = fs.realpathSync(scratch());
  const f = fixture({ root: physical });
  f.put('apps/app/config/base.json', doc({ channel: 'ops', addons: ['base'] }));
  f.put('apps/app/config/tool.json', doc({ addons: ['local'] }, { extends: './base.json' }));
  const link = path.join(fs.realpathSync(scratch()), 'repository');
  fs.symlinkSync(physical, link);
  return { ...f, physical, link };
}

test('a repository reached through a symbolic link resolves inheritance and reports physical paths', async () => {
  const f = linkedFixture();
  const result = await createClient({ root: f.link }).get({
    project: '@example/app',
    domain: 'tool',
  });
  expect(result.values).toEqual({ channel: 'ops', addons: ['local'] });
  expect(result.sources).toEqual([
    path.join(f.physical, 'apps/app/config/tool.json'),
    path.join(f.physical, 'apps/app/config/base.json'),
  ]);
  const viaCli = cli(f, [
    'explain',
    '--root',
    f.link,
    '--project',
    '@example/app',
    '--domain',
    'tool',
  ]);
  expect(viaCli.envelope.diagnostics).toEqual([]);
  expect(viaCli.status).toBe(0);
  expect(viaCli.envelope.data.sources[0]).toBe(path.join(f.physical, 'apps/app/config/tool.json'));
});

test('a plan previewed through a symbolic link applies through it and through the physical root', async () => {
  const f = linkedFixture();
  const linked = createClient({ root: f.link });
  const plan = await linked.previewEdits(setChannel('linked'));
  expect(plan.root).toBe(f.physical);
  expect(plan.targets[0].file).toBe(path.join(f.physical, 'apps/app/config/tool.json'));
  const applied = await linked.applyEdits(plan);
  expect(applied.status).toBe('success');
  expect((await linked.get({ project: '@example/app', domain: 'tool' })).values.channel).toBe(
    'linked',
  );
  // Both spellings of the root name one repository, so a plan made through either applies through the other.
  const second = await createClient({ root: f.physical }).previewEdits(setChannel('physical'));
  expect((await linked.applyEdits(second)).status).toBe('success');
  expect(applied.journal.startsWith(f.physical + path.sep)).toBe(true);
});

const env = (locale) => ({ env: { LC_ALL: locale, LANG: locale } });

/** Returns the sign of 'chat' compared with 'h' as the runtime collates it under `locale`. */
function collation(locale) {
  const child = spawnSync(
    process.execPath,
    ['-e', "process.stdout.write(String(Math.sign('chat'.localeCompare('h'))))"],
    { encoding: 'utf8', env: { ...process.env, LC_ALL: locale, LANG: locale } },
  );
  return child.stdout;
}

test.each([
  ['cs_CZ.UTF-8', 'en_US.UTF-8'],
  ['en_US.UTF-8', 'cs_CZ.UTF-8'],
])('a plan previewed under %s applies under %s', (previewLocale, applyLocale) => {
  // Czech collates "ch" after "h". If the runtime ignores the locale, this test exercises
  // nothing, so it fails by name rather than passing vacuously.
  const order = { czech: collation('cs_CZ.UTF-8'), english: collation('en_US.UTF-8') };
  if (order.czech !== '1' || order.english !== '-1')
    throw new Error(
      `LOCALE_FIXTURE_INEFFECTIVE: expected cs_CZ to collate "chat" after "h" and en_US before it, got ${JSON.stringify(order)}; run on a Node build with full ICU`,
    );
  const f = fixture({ root: fs.realpathSync(scratch()) });
  const projects = [
    { packageName: '@example/app', projectFolder: 'apps/app' },
    { packageName: '@example/chat', projectFolder: 'apps/chat' },
    { packageName: '@example/h', projectFolder: 'apps/h' },
  ];
  f.put('rush.json', { projects });
  for (const { packageName, projectFolder } of projects.slice(1)) {
    f.put(`${projectFolder}/package.json`, { name: packageName });
    f.put(`${projectFolder}/config/tool.json`, doc({ channel: null }));
  }
  const planFile = path.join(scratch(), 'plan.json');
  const preview = cli(
    f,
    [
      'set',
      '--root',
      f.root,
      '--project',
      '@example/app',
      '--domain',
      'tool',
      '--pointer',
      '/channel',
      '--value',
      '"edited"',
      '--result-file',
      planFile,
    ],
    env(previewLocale),
  );
  expect(preview.status).toBe(0);
  const apply = cli(f, ['apply', '--root', f.root, '--plan-file', planFile], env(applyLocale));
  expect(apply.envelope.diagnostics).toEqual([]);
  expect(apply.status).toBe(0);
  expect(apply.envelope.data.status).toBe('success');
});

test('apply reports a configuration error introduced after preview by its own code, file and pointer', async () => {
  const f = fixture({ root: fs.realpathSync(scratch()) });
  const target = path.join(f.root, 'apps/app/config/tool.json');
  const plan = await f.client.previewEdits(setChannel('new'));
  f.put('apps/app/config/tool.json', doc({ channel: null, addons: [1] }));
  const broken = fs.readFileSync(target, 'utf8');
  const error = await f.client.applyEdits(plan).then(
    () => undefined,
    (failure) => failure,
  );
  expect(error?.diagnostics).toEqual([
    expect.objectContaining({ code: 'SCHEMA_INVALID', file: target, pointer: '/addons/0' }),
  ]);
  expect(fs.readFileSync(target, 'utf8')).toBe(broken);

  // Not retryable: the CLI exits 2 (configuration), not 3 (stale, retry the preview).
  const planFile = path.join(scratch(), 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const viaCli = cli(f, ['apply', '--root', f.root, '--plan-file', planFile]);
  expect(viaCli.envelope.diagnostics.map((item) => item.code)).toEqual(['SCHEMA_INVALID']);
  expect(viaCli.status).toBe(2);
});

test('a stale plan names the input that drifted and both of its hashes', async () => {
  const f = fixture({ root: fs.realpathSync(scratch()) });
  const manifest = path.join(f.root, 'apps/app/package.json');
  const before = fs.readFileSync(manifest, 'utf8');
  const plan = await f.client.previewEdits(setChannel('new'));
  f.put('apps/app/package.json', { name: '@example/app', version: '1.0.1' });
  const after = fs.readFileSync(manifest, 'utf8');
  const error = await f.client.applyEdits(plan).then(
    () => undefined,
    (failure) => failure,
  );
  expect(error?.diagnostics).toEqual([
    expect.objectContaining({
      code: 'STALE_PREVIEW',
      file: manifest,
      message: expect.stringContaining(
        `${sha256(before).slice(0, 12)} -> ${sha256(after).slice(0, 12)}`,
      ),
    }),
  ]);
  const planFile = path.join(scratch(), 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const viaCli = cli(f, ['apply', '--root', f.root, '--plan-file', planFile]);
  expect(viaCli.envelope.diagnostics).toEqual([
    expect.objectContaining({ code: 'STALE_PREVIEW', file: manifest }),
  ]);
  expect(viaCli.status).toBe(3);
});

test('a plan edited after preview is stale and names the target that no longer matches', async () => {
  const f = fixture({ root: fs.realpathSync(scratch()) });
  const plan = await f.client.previewEdits(setChannel('new'));
  const tampered = structuredClone(plan);
  tampered.targets[0].after = 'tampered';
  const error = await f.client.applyEdits(tampered).then(
    () => undefined,
    (failure) => failure,
  );
  expect(error?.diagnostics).toEqual([
    expect.objectContaining({
      code: 'STALE_PREVIEW',
      file: path.join(f.root, 'apps/app/config/tool.json'),
    }),
  ]);
});
