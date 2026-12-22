// Tests for scripts/release-npm.mjs and the policy of .github/workflows/publish.yml.
// Run: node --test scripts/release-npm.test.mjs
//
// The publish tests put a stub `npm` first on PATH. The stub records every
// call and answers `view` from a state file, so no test reaches a registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const script = join(here, 'release-npm.mjs');
const workflowPath = join(root, '.github/workflows/publish.yml');
const REPO = 'butshouldwe/rush';
// Publish order matters: dependencies first, then the umbrella package.
const RELEASE_PACKAGES = [
  'packages/rush-config-plugin',
  'packages/rush-fallow-plugin',
  'packages/rush-sbom-plugin',
  'packages/rush-worktree-plugin',
  'packages/rush-oxfmt-plugin',
  'packages/rush-operation-priority-plugin',
  'packages/rush-cache-key-plugin',
  'packages/rush-manifest-lint-plugin',
  'packages/rush-impact-plugin',
  'packages/rush-hook-runner-plugin',
];
const fixtureHome = scratch();

function run(args, { env = {}, cwd = root } = {}) {
  // setup-node exports a placeholder token and npmrc. Only explicit fixtures
  // may supply credentials/configuration to the subprocess under test.
  const inheritedEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(NODE_AUTH_TOKEN|NPM_TOKEN|NPM_AUTH_TOKEN)$|authToken|^npm_config_/i.test(key),
    ),
  );
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [script, ...args],
      {
        cwd,
        env: {
          ...inheritedEnv,
          HOME: fixtureHome,
          NPM_CONFIG_USERCONFIG: join(fixtureHome, '.npmrc'),
          NPM_CONFIG_GLOBALCONFIG: join(fixtureHome, 'global.npmrc'),
          GITHUB_STEP_SUMMARY: '',
          GITHUB_ACTIONS: '',
          // Bound every post-publish wait; tests that need other timing set it.
          RELEASE_VERIFY_TIMEOUT_MS: '2000',
          RELEASE_VERIFY_INTERVAL_MS: '10',
          ...env,
        },
      },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
    );
  });
}

function scratch() {
  return mkdtempSync(join(tmpdir(), 'release-npm-'));
}

function makePackage(base, name, overrides = {}) {
  const dir = join(base, name.replace(/[@/]/g, '_'));
  mkdirSync(dir, { recursive: true });
  const manifest = {
    name,
    version: '1.2.3',
    license: 'MIT',
    repository: { type: 'git', url: `git+https://github.com/${REPO}.git` },
    publishConfig: { access: 'public' },
    ...overrides,
  };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(join(dir, 'index.js'), 'export default 1;\n');
  return dir;
}

async function packTwo() {
  const base = scratch();
  const a = makePackage(base, '@butshouldwe/alpha');
  const b = makePackage(base, '@butshouldwe/beta', {
    dependencies: { '@butshouldwe/alpha': '^1.2.3' },
  });
  const out = join(base, 'release');
  const r = await run(['pack', out, '--repository', REPO, a, b]);
  assert.equal(r.code, 0, r.stderr);
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  return { base, out, manifest };
}

// A stub npm. State maps "<name>@<version>" to a view answer:
// { present: {integrity, tarball, attestations} } | "E404" | "E404_EXIT0" | "EBROKEN".
// On publish it marks the spec present, using `onPublish` to decide what the
// registry then reports (honest bytes and provenance unless told otherwise).
// `onPublish[spec].lagReads: n` makes the next n views still answer
// `lagAs` (default "E404"), the way npm's metadata lags a fresh publish.
function stubNpm(base, { version = '11.6.0', state = {}, onPublish = {} } = {}) {
  const bin = join(base, 'bin');
  mkdirSync(bin, { recursive: true });
  const statePath = join(base, 'npm-state.json');
  const logPath = join(base, 'npm-calls.jsonl');
  writeFileSync(statePath, JSON.stringify({ state, onPublish }));
  writeFileSync(logPath, '');
  const stub = `#!${process.execPath}
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
// \`npm stage publish\` takes publish's arguments but leaves the version private.
const staging = args[0] === 'stage' && args[1] === 'publish';
if (staging) args.shift();
const db = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, 'utf8'));
if (args[0] === '--version') { console.log(${JSON.stringify(version)}); process.exit(0); }
if (args[0] === 'view') {
  let answer = db.state[args[1]];
  const lag = (db.lag || {})[args[1]];
  if (lag && lag.n > 0) {
    lag.n--;
    fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(db));
    answer = lag.as;
  }
  const hang = (db.hang || {})[args[1]];
  if (hang && hang.n > 0) {
    hang.n--;
    fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(db));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hang.ms);
  }
  if (answer === 'E404_EXIT0') {
    console.log(JSON.stringify({ error: { code: 'E404', summary: 'Not Found' } }));
    process.exit(0);
  }
  if (answer === undefined || answer === 'E404') {
    console.error('npm error code E404');
    console.log(JSON.stringify({ error: { code: 'E404', summary: 'Not Found' } }));
    process.exit(1);
  }
  if (answer === 'EBROKEN') { console.error('npm error code ECONNRESET'); process.exit(1); }
  console.log(JSON.stringify([answer.present]));
  process.exit(0);
}
if (args[0] === 'publish') {
  if (args.includes('--dry-run')) process.exit(0);
  const file = path.resolve(args[1]);
  const bytes = fs.readFileSync(file);
  const tgz = path.basename(file);
  const m = /^(.*)-(\\d+\\.\\d+\\.\\d+)\\.tgz$/.exec(tgz);
  const spec = Object.keys(db.state).find((k) => k.endsWith('@' + m[2]) && db.state[k] === 'E404' && k.replace(/[@/]/g, (c) => c === '@' ? '' : '-').startsWith(m[1]));
  const how = db.onPublish[spec] || {};
  if (how.fail) {
    console.error('npm error code E403');
    console.error('npm error 403 Forbidden - authorization: Bearer npm_canary_value');
    process.exit(1);
  }
  if (staging) {
    db.staged = db.staged || {};
    db.staged[spec] = true;
    fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(db));
    console.log('+ ' + spec + ' (staged with id stg-' + Object.keys(db.staged).length + ')');
    process.exit(0);
  }
  if (how.lagReads) {
    db.lag = db.lag || {};
    db.lag[spec] = { n: how.lagReads, as: how.lagAs || 'E404' };
  }
  if (how.hangReads) {
    db.hang = db.hang || {};
    db.hang[spec] = { n: how.hangReads, ms: how.hangMs };
  }
  db.state[spec] = { present: {
    integrity: how.integrity || 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64'),
    tarball: (how.tarballBase || db.onPublish.tarballBase) + tgz,
    attestations: how.noProvenance ? undefined : { url: 'x', provenance: { predicateType: 'https://slsa.dev/provenance/v1' } },
  } };
  fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(db));
  process.exit(0);
}
console.error('stub npm: unexpected call ' + args.join(' '));
process.exit(9);
`;
  const npm = join(bin, 'npm');
  writeFileSync(npm, stub);
  chmodSync(npm, 0o755);
  const calls = () =>
    readFileSync(logPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l).args);
  return { env: { PATH: `${bin}:${process.env.PATH}` }, calls };
}

// Serves files from `dir` the way the registry serves tarballs.
async function tarballServer(dir, corruptFile, { missFirst = 0, delayMs = 0 } = {}) {
  const misses = {};
  const server = createServer(async (req, res) => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const name = basename(req.url);
    misses[name] = (misses[name] ?? 0) + 1;
    if (misses[name] <= missFirst) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const body = readFileSync(join(dir, basename(req.url)));
      res.writeHead(200);
      res.end(basename(req.url) === corruptFile ? Buffer.from('corrupt download') : body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, [127, 0, 0, 1].join('.'), r));
  const registry = `http://${[127, 0, 0, 1].join('.')}:${server.address().port}/`;
  return { registry, close: () => new Promise((r) => server.close(r)) };
}

const publishCalls = (calls) => calls().filter((a) => a[0] === 'publish');
const viewCalls = (calls, spec) => calls().filter((a) => a[0] === 'view' && a[1] === spec);

// ---------------------------------------------------------------- pack

test('pack writes tarballs, a manifest and SHA256SUMS in the given order', async () => {
  const { out, manifest } = await packTwo();
  assert.deepEqual(
    manifest.map((e) => e.name),
    ['@butshouldwe/alpha', '@butshouldwe/beta'],
  );
  for (const e of manifest) {
    const bytes = readFileSync(join(out, e.file));
    assert.equal(e.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(e.integrity, 'sha512-' + createHash('sha512').update(bytes).digest('base64'));
  }
  const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8');
  assert.match(sums, new RegExp(`^${manifest[0].sha256}  ${manifest[0].file}$`, 'm'));
});

for (const [label, overrides, reason] of [
  ['a private package', { private: true }, /private/],
  ['a workspace: dependency', { dependencies: { x: 'workspace:*' } }, /workspace:\*/],
  ['a file: peer dependency', { peerDependencies: { x: 'file:../x' } }, /file:/],
  [
    'a pinned publish registry',
    { publishConfig: { access: 'public', registry: 'https://example.test/' } },
    /registry/,
  ],
  ['restricted access', { publishConfig: { access: 'restricted' } }, /access/],
  [
    'a repository other than the one publishing',
    { repository: { type: 'git', url: 'git+https://github.com/someone/else.git' } },
    /repository/,
  ],
  ['a prerelease version', { version: '1.2.3-beta.1' }, /prerelease/],
]) {
  test(`pack refuses ${label}`, async () => {
    const base = scratch();
    const dir = makePackage(base, '@butshouldwe/alpha', overrides);
    const r = await run(['pack', join(base, 'release'), '--repository', REPO, dir]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, reason);
  });
}

test('pack refuses an output directory that already holds files', async () => {
  const base = scratch();
  const dir = makePackage(base, '@butshouldwe/alpha');
  const out = join(base, 'release');
  mkdirSync(out);
  writeFileSync(join(out, 'stale.tgz'), 'old');
  const r = await run(['pack', out, '--repository', REPO, dir]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /not empty/);
});

// ------------------------------------------------------------- publish

test('publish fixtures ignore ambient setup-node credentials but explicit tokens still fail', async () => {
  const { base, out, manifest } = await packTwo();
  const npm = stubNpm(base);
  const prior = process.env.NODE_AUTH_TOKEN;
  try {
    process.env.NODE_AUTH_TOKEN = 'XXXXX-setup-node-placeholder';
    const r = await run(['publish', out, '--dry-run'], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(publishCalls(npm.calls).length, 2);
    const denied = await run(['publish', out, '--dry-run'], {
      env: {
        ...npm.env,
        RELEASE_MANIFEST: JSON.stringify(manifest),
        NODE_AUTH_TOKEN: 'fixture-token',
      },
    });
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /stored npm token forbidden \(NODE_AUTH_TOKEN\)/);
    assert.equal(publishCalls(npm.calls).length, 2);
  } finally {
    if (prior === undefined) delete process.env.NODE_AUTH_TOKEN;
    else process.env.NODE_AUTH_TOKEN = prior;
  }
});

test('publish refuses malformed successful registry dist answers before publishing', async () => {
  const { base, out, manifest } = await packTwo();
  for (const present of [
    null,
    false,
    0,
    '',
    true,
    1,
    'unexpected',
    [],
    {},
    { integrity: 'wrong' },
  ]) {
    const npm = stubNpm(base, {
      state: { '@butshouldwe/alpha@1.2.3': { present }, '@butshouldwe/beta@1.2.3': 'E404' },
    });
    const r = await run(['publish', out], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.notEqual(r.code, 0, JSON.stringify(present));
    assert.match(r.stderr, /registry (state unknown|integrity mismatch)/, JSON.stringify(present));
    assert.equal(publishCalls(npm.calls).length, 0, JSON.stringify(present));
  }
});

test('publish stops before later packages when matching metadata downloads corrupt bytes', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out, manifest[0].file);
  try {
    const npm = stubNpm(base, {
      state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
      onPublish: { tarballBase: srv.registry },
    });
    const r = await run(['publish', out, '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /@butshouldwe\/alpha@1\.2\.3 downloadable tarball integrity mismatch/);
    assert.deepEqual(
      publishCalls(npm.calls).map((a) => basename(a[1])),
      [manifest[0].file],
    );
  } finally {
    await srv.close();
  }
});

test('publish sends each absent package with --provenance, in order, then verifies it', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out);
  try {
    const npm = stubNpm(base, {
      state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
      onPublish: { tarballBase: srv.registry },
    });
    const r = await run(['publish', out, '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    const pubs = publishCalls(npm.calls);
    assert.deepEqual(
      pubs.map((a) => basename(a[1])),
      manifest.map((e) => e.file),
    );
    for (const a of pubs) {
      assert.ok(a.includes('--provenance'), `missing --provenance: ${a.join(' ')}`);
      assert.ok(a.includes('--access') && a[a.indexOf('--access') + 1] === 'public');
      assert.ok(!a.includes('--dry-run'));
    }
    assert.match(r.stdout, /verified @butshouldwe\/beta@1\.2\.3/);
  } finally {
    await srv.close();
  }
});

test('publish refuses every package when one tarball does not match the build digest', async () => {
  const { base, out, manifest } = await packTwo();
  writeFileSync(join(out, manifest[1].file), 'tampered');
  const npm = stubNpm(base, {
    state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
  });
  const r = await run(['publish', out], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /sha256/);
  assert.equal(publishCalls(npm.calls).length, 0);
});

test('publish refuses a tarball whose package.json disagrees with the manifest', async () => {
  const { base, out, manifest } = await packTwo();
  const lying = manifest.map((e, i) => (i === 0 ? { ...e, name: '@butshouldwe/gamma' } : e));
  const npm = stubNpm(base);
  const r = await run(['publish', out], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(lying) },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /package\.json/);
  assert.equal(publishCalls(npm.calls).length, 0);
});

test('publish refuses a manifest file name that leaves the release directory', async () => {
  const { base, out, manifest } = await packTwo();
  copyFileSync(join(out, manifest[0].file), join(base, 'alpha.tgz'));
  const escaping = manifest.map((e, i) => (i === 0 ? { ...e, file: '../alpha.tgz' } : e));
  const npm = stubNpm(base);
  const r = await run(['publish', out], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(escaping) },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /file/);
  assert.equal(npm.calls().length, 0);
});

test('publish refuses to run without the build manifest', async () => {
  const { base, out } = await packTwo();
  const npm = stubNpm(base);
  const r = await run(['publish', out], { env: { ...npm.env, RELEASE_MANIFEST: '' } });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /RELEASE_MANIFEST/);
  assert.equal(npm.calls().length, 0);
});

for (const name of [
  'NODE_AUTH_TOKEN',
  'NPM_TOKEN',
  'npm_config_//registry.npmjs.org/:_authToken',
]) {
  test(`publish refuses a long-lived token in ${name}`, async () => {
    const { base, out, manifest } = await packTwo();
    const npm = stubNpm(base, {
      state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
    });
    const r = await run(['publish', out], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest), [name]: 'npm_canary_value' },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /token/i);
    assert.doesNotMatch(r.stderr + r.stdout, /npm_canary_value/);
    assert.equal(publishCalls(npm.calls).length, 0);
  });
}

test('publish refuses an npm older than trusted publishing needs', async () => {
  const { base, out, manifest } = await packTwo();
  const npm = stubNpm(base, { version: '11.5.0', state: { '@butshouldwe/alpha@1.2.3': 'E404' } });
  const r = await run(['publish', out], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /11\.5\.1/);
  assert.equal(publishCalls(npm.calls).length, 0);
});

test('publish skips a version already on the registry and publishes the rest', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out);
  try {
    const npm = stubNpm(base, {
      state: {
        '@butshouldwe/alpha@1.2.3': {
          present: { integrity: manifest[0].integrity, tarball: srv.registry + manifest[0].file },
        },
        '@butshouldwe/beta@1.2.3': 'E404',
      },
      onPublish: { tarballBase: srv.registry },
    });
    const r = await run(['publish', out, '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(
      publishCalls(npm.calls).map((a) => basename(a[1])),
      [manifest[1].file],
    );
    assert.match(r.stdout, /@butshouldwe\/alpha@1\.2\.3 already published \(same bytes\)/);
  } finally {
    await srv.close();
  }
});

test('publish stops when the registry state is unknown, not absent', async () => {
  const { base, out, manifest } = await packTwo();
  const npm = stubNpm(base, { state: { '@butshouldwe/alpha@1.2.3': 'EBROKEN' } });
  const r = await run(['publish', out], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
  });
  assert.notEqual(r.code, 0);
  assert.equal(publishCalls(npm.calls).length, 0);
});

test('publish fails when the registry holds the version without provenance', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out);
  try {
    const npm = stubNpm(base, {
      state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
      onPublish: { tarballBase: srv.registry, '@butshouldwe/alpha@1.2.3': { noProvenance: true } },
    });
    const r = await run(['publish', out, '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /provenance/);
    // The first failure stops the run: the umbrella package is not published
    // on top of a dependency that failed verification.
    assert.equal(publishCalls(npm.calls).length, 1);
  } finally {
    await srv.close();
  }
});

test('publish fails when the registry serves bytes other than the built tarball', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out);
  try {
    const npm = stubNpm(base, {
      state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
      onPublish: {
        tarballBase: srv.registry,
        '@butshouldwe/alpha@1.2.3': { integrity: manifest[1].integrity },
      },
    });
    const r = await run(['publish', out, '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /integrity/);
  } finally {
    await srv.close();
  }
});

test('publish fails when the tarball URL is not on the publish registry', async () => {
  const { base, out, manifest } = await packTwo();
  const npm = stubNpm(base, {
    state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
    onPublish: { tarballBase: 'https://example.invalid/' },
  });
  const r = await run(['publish', out], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /tarball URL/);
});

// ------------------------------------------- post-publish propagation
//
// npm's metadata can lag a fresh publish. When it did, the immediate readback
// failed and every attempt published one package and stopped. These pin the
// bounded wait and what still fails at once. Two kinds of test: the wait
// tests and the timing checks pin the release contract; "fails at once" and
// "stops with a not-visible error" pin safety: a final bad answer must not be
// retried into a pass, and a wait that runs out must not exit 0.

const ALPHA = '@butshouldwe/alpha@1.2.3';

async function lagged(onPublishAlpha, { serverOpts, env = {} } = {}) {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out, undefined, serverOpts);
  if (typeof onPublishAlpha === 'function') onPublishAlpha = onPublishAlpha(manifest, srv.registry);
  try {
    const npm = stubNpm(base, {
      state: { [ALPHA]: 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
      onPublish: { tarballBase: srv.registry, [ALPHA]: onPublishAlpha },
    });
    const started = Date.now();
    const r = await run(['publish', out, '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest), ...env },
    });
    return { r, npm, manifest, ms: Date.now() - started };
  } finally {
    await srv.close();
  }
}

for (const lagAs of ['E404', 'E404_EXIT0', 'EBROKEN']) {
  test(`publish waits while a fresh version still reads ${lagAs}, then verifies and continues`, async () => {
    const { r, npm } = await lagged({ lagReads: 3, lagAs });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    // one pre-publish read, three lagged reads, one good read
    assert.equal(viewCalls(npm.calls, ALPHA).length, 5);
    assert.equal(publishCalls(npm.calls).length, 2);
    assert.match(r.stdout, /verified @butshouldwe\/alpha@1\.2\.3/);
    assert.match(r.stdout, /verified @butshouldwe\/beta@1\.2\.3/);
    assert.match(r.stdout, /published=2 skipped=0/);
  });
}

for (const [label, partial] of [
  ['no integrity', () => ({})],
  ['no tarball', (m) => ({ integrity: m[0].integrity })],
  ['an unparseable tarball', (m) => ({ integrity: m[0].integrity, tarball: 'not a url' })],
]) {
  // Contract: a half-written fresh answer is lag, not a mismatch.
  test(`publish waits while fresh metadata has ${label}, then verifies`, async () => {
    const { r, npm } = await lagged((m) => ({ lagReads: 2, lagAs: { present: partial(m) } }));
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(viewCalls(npm.calls, ALPHA).length, 4);
    assert.match(r.stdout, /published=2 skipped=0/);
  });
}

// Safety: a tarball URL off the publish registry is final even
// when the same answer still lacks its integrity. It must fail on the first
// read after the publish, and beta must not be published.
for (const [label, url] of [
  ['a foreign tarball URL', () => 'https://example.invalid/alpha-1.2.3.tgz'],
  ['a credential tarball URL', (reg) => reg.replace('://', '://user:pass@') + 'alpha-1.2.3.tgz'],
]) {
  test(`publish fails at once on ${label} in a fresh answer without integrity`, async () => {
    const prov = { url: 'x', provenance: { predicateType: 'https://slsa.dev/provenance/v1' } };
    const { r, npm } = await lagged((m, reg) => ({
      lagReads: 1,
      lagAs: { present: { tarball: url(reg), attestations: prov } },
    }));
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /tarball URL is not on the publish registry/);
    assert.equal(viewCalls(npm.calls, ALPHA).length, 2);
    assert.equal(publishCalls(npm.calls).length, 1);
  });
}

// Contract: a hung read or a slow download cannot hold the job past
// the bound. Each read gets the time left, at least 1 s.
test('publish stops near the bound when a fresh npm view hangs', async () => {
  const { r, ms } = await lagged(
    { hangReads: 1, hangMs: 20000 },
    { env: { RELEASE_VERIFY_TIMEOUT_MS: '300', RELEASE_VERIFY_INTERVAL_MS: '10' } },
  );
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /published but not verified within 0\.3s/);
  assert.ok(ms < 10000, `took ${ms} ms`);
});

test('publish stops near the bound when a fresh tarball download stalls', async () => {
  const { r, ms } = await lagged(
    {},
    {
      serverOpts: { delayMs: 20000 },
      env: { RELEASE_VERIFY_TIMEOUT_MS: '300', RELEASE_VERIFY_INTERVAL_MS: '10' },
    },
  );
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /published but not verified within 0\.3s/);
  assert.ok(ms < 10000, `took ${ms} ms`);
});

test('publish waits while the fresh tarball is not downloadable yet', async () => {
  const { r } = await lagged({}, { serverOpts: { missFirst: 2 } });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /published=2 skipped=0/);
});

test('publish stops with a not-visible error, not a mismatch, when the wait runs out', async () => {
  const { r, npm } = await lagged(
    { lagReads: 100000 },
    { env: { RELEASE_VERIFY_TIMEOUT_MS: '300', RELEASE_VERIFY_INTERVAL_MS: '10' } },
  );
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /@butshouldwe\/alpha@1\.2\.3 published but not verified within 0\.3s/);
  assert.match(r.stderr, /rerun/);
  assert.doesNotMatch(r.stderr, /integrity mismatch/);
  assert.equal(publishCalls(npm.calls).length, 1);
});

for (const [label, how, reason] of [
  ['other bytes', 'integrity', /registry integrity mismatch/],
  ['no provenance', { noProvenance: true }, /provenance missing/],
  ['a foreign tarball URL', { tarballBase: 'https://example.invalid/' }, /tarball URL/],
]) {
  test(`publish fails at once, without waiting, when the fresh version has ${label}`, async () => {
    const { base, out, manifest } = await packTwo();
    const srv = await tarballServer(out);
    try {
      const alpha = how === 'integrity' ? { integrity: manifest[1].integrity } : how;
      const npm = stubNpm(base, {
        state: { [ALPHA]: 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
        onPublish: { tarballBase: srv.registry, [ALPHA]: alpha },
      });
      const r = await run(['publish', out, '--registry', srv.registry], {
        env: {
          ...npm.env,
          RELEASE_MANIFEST: JSON.stringify(manifest),
          // a retry would show as extra views well inside this window
          RELEASE_VERIFY_TIMEOUT_MS: '3000',
          RELEASE_VERIFY_INTERVAL_MS: '200',
        },
      });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, reason);
      assert.equal(viewCalls(npm.calls, ALPHA).length, 2);
      assert.equal(publishCalls(npm.calls).length, 1);
    } finally {
      await srv.close();
    }
  });
}

test('publish fails at once when a fresh tarball downloads with other bytes', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out, manifest[0].file);
  try {
    const npm = stubNpm(base, {
      state: { [ALPHA]: 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
      onPublish: { tarballBase: srv.registry },
    });
    const r = await run(['publish', out, '--registry', srv.registry], {
      env: {
        ...npm.env,
        RELEASE_MANIFEST: JSON.stringify(manifest),
        RELEASE_VERIFY_TIMEOUT_MS: '3000',
        RELEASE_VERIFY_INTERVAL_MS: '200',
      },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /downloadable tarball integrity mismatch/);
    assert.equal(viewCalls(npm.calls, ALPHA).length, 2);
  } finally {
    await srv.close();
  }
});

test('an exit-0 E404 payload before publishing means absent, so the package is published', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out);
  try {
    const npm = stubNpm(base, {
      state: { [ALPHA]: 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
      onPublish: { tarballBase: srv.registry },
    });
    // the first read of alpha answers with the payload and exit 0
    const st = JSON.parse(readFileSync(join(base, 'npm-state.json'), 'utf8'));
    st.lag = { [ALPHA]: { n: 1, as: 'E404_EXIT0' } };
    writeFileSync(join(base, 'npm-state.json'), JSON.stringify(st));
    const r = await run(['publish', out, '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /published=2 skipped=0/);
  } finally {
    await srv.close();
  }
});

for (const [value, label] of [
  ['abc', 'text'],
  ['-1', 'a negative'],
  ['600001', 'over ten minutes'],
  ['1.5', 'a fraction'],
]) {
  test(`publish refuses ${label} verify timeout before publishing`, async () => {
    const { base, out, manifest } = await packTwo();
    const npm = stubNpm(base, { state: { [ALPHA]: 'E404', '@butshouldwe/beta@1.2.3': 'E404' } });
    const r = await run(['publish', out], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest), RELEASE_VERIFY_TIMEOUT_MS: value },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /RELEASE_VERIFY_TIMEOUT_MS/);
    assert.equal(publishCalls(npm.calls).length, 0);
  });
}

test('dry run publishes nothing and asks for no provenance', async () => {
  const { base, out, manifest } = await packTwo();
  const npm = stubNpm(base, {
    state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
  });
  const r = await run(['publish', out, '--dry-run'], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
  });
  assert.equal(r.code, 0, r.stderr);
  const pubs = publishCalls(npm.calls);
  assert.equal(pubs.length, 2);
  for (const a of pubs) {
    assert.ok(a.includes('--dry-run'));
    assert.ok(!a.includes('--provenance'));
  }
});

test('dry run verifies an existing version, skips it, and packs the rest', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out);
  try {
    const npm = stubNpm(base, {
      state: {
        '@butshouldwe/alpha@1.2.3': {
          present: {
            integrity: manifest[0].integrity,
            tarball: srv.registry + manifest[0].file,
          },
        },
        '@butshouldwe/beta@1.2.3': 'E404',
      },
    });
    const r = await run(['publish', out, '--dry-run', '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(
      r.stdout,
      /@butshouldwe\/alpha@1\.2\.3 already published \(same bytes\); skipped/,
    );
    const pubs = publishCalls(npm.calls);
    assert.deepEqual(pubs.map((a) => basename(a[1])), [manifest[1].file]);
    assert.ok(pubs[0].includes('--dry-run'));
  } finally {
    await srv.close();
  }
});

// --------------------------------------------------------------- stage

const stageCalls = (calls) => calls().filter((a) => a[0] === 'stage' && a[1] === 'publish');

test('stage sends each absent package to npm stage publish with --provenance, in order', async () => {
  const { base, out, manifest } = await packTwo();
  const npm = stubNpm(base, {
    version: '11.21.3',
    state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
  });
  const r = await run(['publish', out, '--stage'], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
  });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const stages = stageCalls(npm.calls);
  assert.deepEqual(
    stages.map((a) => basename(a[2])),
    manifest.map((e) => e.file),
  );
  for (const a of stages) {
    assert.ok(a.includes('--provenance'), `missing --provenance: ${a.join(' ')}`);
    assert.ok(a.includes('--ignore-scripts'));
    assert.ok(a.includes('--access') && a[a.indexOf('--access') + 1] === 'public');
    assert.ok(!a.includes('--dry-run'));
  }
  assert.equal(publishCalls(npm.calls).length, 0, 'staging must never publish directly');
  assert.match(r.stdout, /staged @butshouldwe\/alpha@1\.2\.3 \(stage id stg-1\)/);
  assert.match(r.stdout, /npm stage approve stg-2/);
  assert.match(r.stdout, /published=0 skipped=0 staged=2/);
  // A staged version is private: no post-publish wait, one read per package.
  assert.equal(viewCalls(npm.calls, '@butshouldwe/alpha@1.2.3').length, 1);
});

test('stage skips a version already public with the same bytes and stages the rest', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out);
  try {
    const npm = stubNpm(base, {
      version: '11.21.3',
      state: {
        '@butshouldwe/alpha@1.2.3': {
          present: { integrity: manifest[0].integrity, tarball: srv.registry + manifest[0].file },
        },
        '@butshouldwe/beta@1.2.3': 'E404',
      },
    });
    const r = await run(['publish', out, '--stage', '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.deepEqual(stageCalls(npm.calls).map((a) => basename(a[2])), [manifest[1].file]);
    assert.match(r.stdout, /published=0 skipped=1 staged=1/);
  } finally {
    await srv.close();
  }
});

test('stage refuses an npm older than staged publishing needs', async () => {
  const { base, out, manifest } = await packTwo();
  const npm = stubNpm(base, {
    version: '11.14.9',
    state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
  });
  const r = await run(['publish', out, '--stage'], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /11\.15\.0/);
  assert.equal(stageCalls(npm.calls).length, 0);
});

test('--stage is refused outside publish mode', async () => {
  const { out, manifest } = await packTwo();
  const r = await run(['verify', out, '--stage'], {
    env: { RELEASE_MANIFEST: JSON.stringify(manifest) },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /--stage applies to publish only/);
});

test('a failed npm command reports its npm error code and nothing else from stderr', async () => {
  const { base, out, manifest } = await packTwo();
  const npm = stubNpm(base, {
    version: '11.21.3',
    state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
    onPublish: { '@butshouldwe/alpha@1.2.3': { fail: true } },
  });
  const r = await run(['publish', out, '--stage'], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /npm\/tar command failed \(npm error code E403\); release stopped/);
  assert.doesNotMatch(r.stderr + r.stdout, /npm_canary_value|Bearer/);
  assert.equal(stageCalls(npm.calls).length, 1, 'stops before later packages');
});

// -------------------------------------------------------------- verify

test('verify passes when every version is public with the inspected bytes and provenance', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out);
  const provenance = { url: 'x', provenance: { predicateType: 'https://slsa.dev/provenance/v1' } };
  try {
    const state = Object.fromEntries(
      manifest.map((e) => [
        `${e.name}@${e.version}`,
        { present: { integrity: e.integrity, tarball: srv.registry + e.file, attestations: provenance } },
      ]),
    );
    const npm = stubNpm(base, { state });
    const r = await run(['verify', out, '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /verified @butshouldwe\/beta@1\.2\.3/);
    assert.match(r.stdout, /verified=2/);
    assert.equal(publishCalls(npm.calls).length + stageCalls(npm.calls).length, 0);
  } finally {
    await srv.close();
  }
});

test('verify fails, naming approval, when a version is not public yet', async () => {
  const { base, out, manifest } = await packTwo();
  const npm = stubNpm(base, {
    state: { '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' },
  });
  const r = await run(['verify', out], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /alpha@1\.2\.3 is not public yet; approve its staged version first/);
  assert.equal(publishCalls(npm.calls).length + stageCalls(npm.calls).length, 0);
});

test('verify fails when an approved version has no provenance', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out);
  try {
    const state = Object.fromEntries(
      manifest.map((e) => [
        `${e.name}@${e.version}`,
        { present: { integrity: e.integrity, tarball: srv.registry + e.file } },
      ]),
    );
    const npm = stubNpm(base, { state });
    const r = await run(['verify', out, '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /alpha@1\.2\.3 provenance missing/);
  } finally {
    await srv.close();
  }
});

// ------------------------------------------------------ pending / staged-at

// A loopback registry that answers packuments the way registry.npmjs.org
// does: 200 with versions and dist-tags, 404 for an unknown name. `names`
// maps a package name to its versions, or to a bare status number.
async function packumentServer(names) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, accept: req.headers.accept, auth: req.headers.authorization });
    const name = decodeURIComponent(req.url.slice(1));
    const answer = names[name];
    if (answer === undefined) {
      res.writeHead(404);
      res.end('{"error":"Not found"}');
    } else if (typeof answer === 'number') {
      res.writeHead(answer);
      res.end('{}');
    } else if (answer === 'garbage') {
      res.writeHead(200);
      res.end('<html>');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          name,
          'dist-tags': { latest: answer.latest ?? answer.versions.at(-1) },
          versions: Object.fromEntries(answer.versions.map((v) => [v, { name, version: v }])),
        }),
      );
    }
  });
  await new Promise((r) => server.listen(0, [127, 0, 0, 1].join('.'), r));
  const registry = `http://${[127, 0, 0, 1].join('.')}:${server.address().port}/`;
  return { registry, seen, close: () => new Promise((r) => server.close(r)) };
}

// A repo root with rush.json (comments and all) and one package.json each.
function pendingRoot(projects) {
  const base = scratch();
  const lines = projects.map(
    ({ name, version, shouldPublish }) =>
      `    // ${name} /* not a comment end */\n    { "packageName": "${name}", "projectFolder": "packages/${basename(name)}", "shouldPublish": ${shouldPublish} }`,
  );
  writeFileSync(
    join(base, 'rush.json'),
    `/* header */\n{\n  "projects": [\n${lines.join(',\n')}\n  ] // trailing\n}\n`,
  );
  for (const { name, version } of projects) {
    mkdirSync(join(base, 'packages', basename(name)), { recursive: true });
    writeFileSync(
      join(base, 'packages', basename(name), 'package.json'),
      JSON.stringify({ name, version }),
    );
  }
  return base;
}

test('pending lists a publishable version the registry lacks, by versions and not dist-tags', async () => {
  const root = pendingRoot([
    { name: '@butshouldwe/alpha', version: '0.1.0', shouldPublish: true },
    { name: '@butshouldwe/beta', version: '0.2.0', shouldPublish: true },
    { name: '@butshouldwe/gamma', version: '1.0.0', shouldPublish: true },
    { name: '@butshouldwe/testbed', version: '0.0.0', shouldPublish: false },
  ]);
  const srv = await packumentServer({
    // Only the reserved stub, tagged latest: 0.1.0 is not published.
    '@butshouldwe/alpha': { versions: ['0.0.0-reserved'], latest: '0.0.0-reserved' },
    // Already public, even though latest points elsewhere.
    '@butshouldwe/beta': { versions: ['0.0.0-reserved', '0.2.0'], latest: '0.0.0-reserved' },
    '@butshouldwe/gamma': { versions: ['0.0.0-reserved', '0.9.0'] },
  });
  try {
    const r = await run(['pending', '--root', root, '--registry', srv.registry]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      pending: [
        { dir: 'packages/alpha', name: '@butshouldwe/alpha', version: '0.1.0' },
        { dir: 'packages/gamma', name: '@butshouldwe/gamma', version: '1.0.0' },
      ],
      neverPublished: [],
    });
    // Private packages are never looked up. Reads are anonymous.
    assert.equal(srv.seen.length, 3);
    assert.ok(srv.seen.every((q) => q.auth === undefined));
    assert.ok(srv.seen.every((q) => /^\/@butshouldwe%2f[a-z]+$/.test(q.url)), srv.seen[0].url);
  } finally {
    await srv.close();
  }
});

test('pending reports a 404 name as never published, apart from pending', async () => {
  const root = pendingRoot([
    { name: '@butshouldwe/alpha', version: '0.1.0', shouldPublish: true },
    { name: '@butshouldwe/fresh', version: '0.0.1', shouldPublish: true },
  ]);
  const srv = await packumentServer({
    '@butshouldwe/alpha': { versions: ['0.0.0-reserved'] },
  });
  try {
    const r = await run(['pending', '--root', root, '--registry', srv.registry]);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(
      out.pending.map((e) => e.name),
      ['@butshouldwe/alpha'],
    );
    assert.deepEqual(out.neverPublished, [
      { dir: 'packages/fresh', name: '@butshouldwe/fresh', version: '0.0.1' },
    ]);
  } finally {
    await srv.close();
  }
});

test('pending prints empty lists when everything is public', async () => {
  const root = pendingRoot([{ name: '@butshouldwe/alpha', version: '0.1.0', shouldPublish: true }]);
  const srv = await packumentServer({ '@butshouldwe/alpha': { versions: ['0.1.0'] } });
  try {
    const r = await run(['pending', '--root', root, '--registry', srv.registry]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { pending: [], neverPublished: [] });
  } finally {
    await srv.close();
  }
});

for (const [label, answer] of [
  ['an HTTP 503', 503],
  ['an HTTP 403', 403],
  ['a body that is not JSON', 'garbage'],
]) {
  test(`pending fails closed on ${label}, never reading it as absent`, async () => {
    const root = pendingRoot([{ name: '@butshouldwe/alpha', version: '0.1.0', shouldPublish: true }]);
    const srv = await packumentServer({ '@butshouldwe/alpha': answer });
    try {
      const r = await run(['pending', '--root', root, '--registry', srv.registry]);
      assert.notEqual(r.code, 0);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /@butshouldwe\/alpha/);
    } finally {
      await srv.close();
    }
  });
}

test('pending fails closed when the registry is unreachable', async () => {
  const root = pendingRoot([{ name: '@butshouldwe/alpha', version: '0.1.0', shouldPublish: true }]);
  const srv = await packumentServer({});
  const registry = srv.registry;
  await srv.close();
  const r = await run(['pending', '--root', root, '--registry', registry]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /registry unreachable while reading @butshouldwe\/alpha/);
});

test('pending reads this repo: the six release packages, in release order', async () => {
  const srv = await packumentServer(
    Object.fromEntries(
      RELEASE_PACKAGES.map((dir) => [
        JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')).name,
        { versions: ['0.0.0-reserved'] },
      ]),
    ),
  );
  try {
    const r = await run(['pending', '--registry', srv.registry]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(
      new Set(JSON.parse(r.stdout).pending.map((e) => e.dir)),
      new Set(RELEASE_PACKAGES),
    );
  } finally {
    await srv.close();
  }
});

const HOUR = 3600000;
async function stagedVerify(stagedHoursAgo, state, extra = []) {
  const { base, out, manifest } = await packTwo();
  const npm = stubNpm(base, { state: state(manifest) });
  const at = new Date(Date.now() - stagedHoursAgo * HOUR).toISOString();
  const r = await run(['verify', out, '--staged-at', at, ...extra], {
    env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
  });
  return r;
}
const allAbsent = () => ({ '@butshouldwe/alpha@1.2.3': 'E404', '@butshouldwe/beta@1.2.3': 'E404' });

test('verify --staged-at stays green while a staged version awaits approval inside 48 hours', async () => {
  const r = await stagedVerify(47, allAbsent);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /alpha@1\.2\.3 awaiting approval, staged 47h ago/);
  assert.match(r.stdout, /verified=0 awaiting_approval=2/);
});

test('verify --staged-at goes red, naming the version, when still unapproved after 48 hours', async () => {
  const r = await stagedVerify(49, allAbsent);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /alpha@1\.2\.3 is still unapproved 49h after staging \(limit 48h\)/);
});

test('verify --staged-at honours --max-unapproved-hours', async () => {
  const r = await stagedVerify(5, allAbsent, ['--max-unapproved-hours', '4']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /still unapproved 5h after staging \(limit 4h\)/);
});

test('verify --staged-at still verifies approved versions, even long after staging', async () => {
  const { base, out, manifest } = await packTwo();
  const srv = await tarballServer(out);
  const provenance = { url: 'x', provenance: { predicateType: 'https://slsa.dev/provenance/v1' } };
  try {
    const state = Object.fromEntries(
      manifest.map((e) => [
        `${e.name}@${e.version}`,
        { present: { integrity: e.integrity, tarball: srv.registry + e.file, attestations: provenance } },
      ]),
    );
    const npm = stubNpm(base, { state });
    const at = new Date(Date.now() - 200 * HOUR).toISOString();
    const r = await run(['verify', out, '--staged-at', at, '--registry', srv.registry], {
      env: { ...npm.env, RELEASE_MANIFEST: JSON.stringify(manifest) },
    });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /verified=2 awaiting_approval=0/);
  } finally {
    await srv.close();
  }
});

test('verify --staged-at fails on a public version with other bytes, whatever its age', async () => {
  const r = await stagedVerify(1, (manifest) =>
    Object.fromEntries(
      manifest.map((e) => [
        `${e.name}@${e.version}`,
        { present: { integrity: 'sha512-other', tarball: 'https://registry.npmjs.org/x.tgz' } },
      ]),
    ),
  );
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /registry integrity mismatch/);
});

test('--staged-at is refused outside verify and without a time', async () => {
  const { out } = await packTwo();
  const a = await run(['publish', out, '--staged-at', new Date().toISOString()]);
  assert.notEqual(a.code, 0);
  assert.match(a.stderr, /--staged-at applies to verify only/);
  const b = await run(['verify', out, '--staged-at', 'yesterday-ish']);
  assert.notEqual(b.code, 0);
  assert.match(b.stderr, /--staged-at needs an ISO time/);
});

// ------------------------------------------------------ workflow policy
//
// The workflow is plain YAML that this repo owns. These checks read it as
// text, split by job, so a reformat that hides a rule fails here first.

const workflow = readFileSync(workflowPath, 'utf8');
const code = workflow
  .split('\n')
  .map((l) => l.replace(/(^|\s)#.*$/, ''))
  .join('\n');

function jobBlock(name) {
  const lines = code.split('\n');
  const start = lines.findIndex((l) => l === `  ${name}:`);
  assert.notEqual(start, -1, `job ${name} not found`);
  let end = lines.findIndex((l, i) => i > start && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(l));
  if (end === -1) end = lines.length;
  return lines.slice(start, end).join('\n');
}

test('workflow: no stored npm credential of any kind', () => {
  assert.doesNotMatch(code, /secrets\./);
  assert.doesNotMatch(code, /NPM_TOKEN|NODE_AUTH_TOKEN|_authToken/);
  assert.doesNotMatch(
    code,
    /registry-url:/,
    'setup-node registry-url writes a token placeholder .npmrc',
  );
});

test('workflow: only the gated publish job can mint an OIDC token', () => {
  assert.match(code, /^permissions: \{\}$/m);
  assert.equal(code.match(/id-token:\s*write/g)?.length, 1);
  const publish = jobBlock('publish');
  assert.match(publish, /^ {4}environment: npm-release$/m);
  assert.match(publish, /^ {6}id-token: write$/m);
  assert.match(publish, /^ {4}needs: build$/m);
  assert.match(
    publish,
    /^ {4}if: \$\{\{ !inputs\.dry_run && inputs\.action != 'verify' && github\.ref == 'refs\/heads\/main' \}\}$/m,
  );
  assert.doesNotMatch(jobBlock('build'), /id-token|environment:/);
});

test('workflow: the token-holding job installs and builds nothing', () => {
  const publish = jobBlock('publish');
  assert.doesNotMatch(publish, /pnpm|npm (ci|install)|install-run-rush|action-setup/);
  assert.match(
    publish,
    /^ {12}stage\) node scripts\/release-npm\.mjs publish "\$RUNNER_TEMP\/release" --stage ;;$/m,
  );
  assert.match(
    publish,
    /^ {12}publish\) node scripts\/release-npm\.mjs publish "\$RUNNER_TEMP\/release" ;;$/m,
  );
  assert.match(publish, /RELEASE_MANIFEST: \$\{\{ needs\.build\.outputs\.manifest \}\}/);
  // The dispatch input reaches the shell through env, never interpolated.
  // A push has no inputs and always stages.
  assert.match(publish, /^ {10}RELEASE_ACTION: \$\{\{ inputs\.action \|\| 'stage' \}\}$/m);
  assert.doesNotMatch(code, /run:.*\$\{\{\s*inputs\./);
});

test('workflow: stages by default, and verify runs without OIDC', () => {
  assert.match(code, /^ {6}action:\n(?: {8}.*\n)*? {8}type: choice\n/m);
  assert.match(code, /^ {6}action:\n(?: {8}.*\n|(?: {10}.*\n))*? {8}default: stage\n/m);
  const build = jobBlock('build');
  assert.match(build, /if: \$\{\{ inputs\.action == 'verify' \}\}/);
  assert.match(build, /node scripts\/release-npm\.mjs verify "\$RUNNER_TEMP\/release"$/m);
  assert.doesNotMatch(build, /id-token|environment:/);
});

test('workflow: triggers are dispatch and a push to main that touches a changelog; dry run by default', () => {
  assert.match(
    code,
    /^on:\n {2}push:\n {4}branches: \[main\]\n {4}paths: \['\*\*\/CHANGELOG\.json'\]\n {2}workflow_dispatch:\n/m,
  );
  assert.doesNotMatch(code, /^\s+(pull_request|pull_request_target|release|schedule|workflow_run):/m);
  assert.match(code, /dry_run:\n(?: {8}.*\n)*? {8}default: true\n/);
});

test('workflow: a push takes its packages from `pending`, stages, and never dry-runs', () => {
  const plan = jobBlock('plan');
  assert.match(plan, /^ {4}permissions:\n {6}contents: read$/m);
  assert.doesNotMatch(plan, /id-token|environment:/);
  assert.match(plan, /node scripts\/release-npm\.mjs pending > /);
  assert.match(plan, /^ {10}INPUT_PACKAGES: \$\{\{ inputs\.packages \}\}$/m);
  // Nothing pending: build (and so publish) is skipped and the run is green.
  const build = jobBlock('build');
  assert.match(build, /^ {4}needs: plan$/m);
  assert.match(build, /^ {4}if: \$\{\{ needs\.plan\.outputs\.packages != '' \}\}$/m);
  assert.match(build, /^ {10}RELEASE_PACKAGES: \$\{\{ needs\.plan\.outputs\.packages \}\}$/m);
  // inputs.dry_run is empty on a push, so the publish job's condition holds.
  assert.match(jobBlock('publish'), /!inputs\.dry_run/);
  assert.doesNotMatch(code, /--dry-run.*github\.event_name|github\.event_name.*--dry-run/);
});

test('workflow: a never-published name is named after the others are staged, and fails the run', () => {
  const block = jobBlock('unpublished');
  assert.match(block, /^ {4}needs: \[plan, build, publish\]$/m);
  assert.match(block, /^ {4}if: \$\{\{ always\(\) && needs\.plan\.outputs\.unpublished != '' \}\}$/m);
  assert.match(block, /^ {4}permissions: \{\}$/m);
  assert.match(block, /scripts\/npm-new-package\.sh reserve \$UNPUBLISHED/);
  assert.match(block, /scripts\/npm-new-package\.sh trust \$UNPUBLISHED/);
  assert.doesNotMatch(block, /~\//);
  assert.match(block, /^ {10}exit 1$/m);
  assert.doesNotMatch(block, /id-token|environment:/);
});

test('workflow: no caches and every action pinned to a commit', () => {
  assert.doesNotMatch(code, /actions\/cache|^\s+cache:/m);
  const setups = code.match(/uses: actions\/setup-node@/g) ?? [];
  assert.equal((code.match(/package-manager-cache: false/g) ?? []).length, setups.length);
  const uses = [...code.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length > 0);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, `${u} is not pinned to a commit`);
  for (const m of code.matchAll(/uses: actions\/checkout@[0-9a-f]{40}\n((?: {8}.*\n)*)/g)) {
    assert.match(m[1], /persist-credentials: false/);
  }
});

test('workflow: packs the selected release packages, defaulting to order', () => {
  const m = /^ {6}packages:\n(?: {8}.*\n)*? {8}default: >-\n((?: {10}.*\n)+)/m.exec(
    code,
  );
  assert.ok(m, 'packages input not found');
  assert.deepEqual(m[1].trim().split(/\s+/), RELEASE_PACKAGES);
  const build = jobBlock('build');
  assert.match(build, /^ {10}RELEASE_PACKAGES: \$\{\{ needs\.plan\.outputs\.packages \}\}$/m);
  assert.match(build, /for p in \$RELEASE_PACKAGES/);
  assert.match(build, /invalid package path/);
  assert.match(
    build,
    /release-npm\.mjs pack "\$RUNNER_TEMP\/release" .* \\\n\s+\$RELEASE_PACKAGES\n/,
  );
  assert.doesNotMatch(code, /--registry/);
});

test('workflow: every release package passes its unit suite before anything is packed', () => {
  const build = jobBlock('build');
  const pack = build.indexOf('release-npm.mjs pack');
  assert.notEqual(pack, -1, 'pack step not found');
  const beforePack = build.slice(0, pack);
  const suites = /install-run-rush\.js test\n((?: {10}--only \S+\n)+)/.exec(beforePack);
  assert.ok(suites, 'no rush test step before the pack step');
  const tested = suites[1].trim().split(/\s+/).filter((word) => word !== '--only');
  for (const dir of RELEASE_PACKAGES) {
    const { name } = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
    // rush-config-plugin runs through test-unprivileged.sh, as in ci.yml.
    const unprivileged = beforePack.includes(`test-unprivileged.sh ${dir}\n`);
    assert.ok(tested.includes(name) || unprivileged, `${name} is packed untested`);
  }
  assert.match(beforePack, /node --test scripts\/family-conventions\.test\.mjs/);
});

test('workflow: the publish step leaves post-publish wait timing at its defaults', () => {
  assert.doesNotMatch(code, /RELEASE_VERIFY_(TIMEOUT|INTERVAL)_MS/);
});

// ------------------------------------------- version and verify workflows

function readWorkflow(file) {
  const text = readFileSync(join(root, '.github/workflows', file), 'utf8');
  const stripped = text
    .split('\n')
    .map((l) => l.replace(/(^|\s)#.*$/, ''))
    .join('\n');
  return { text, code: stripped };
}
const versionWorkflow = readWorkflow('version.yml');
const verifyWorkflow = readWorkflow('verify-release.yml');

for (const [name, { code: wf }] of [
  ['version.yml', versionWorkflow],
  ['verify-release.yml', verifyWorkflow],
  ['publish.yml', { code }],
]) {
  test(`${name}: top-level permissions are empty, every action is pinned, checkout keeps no credential`, () => {
    assert.match(wf, /^permissions: \{\}$/m);
    const uses = [...wf.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
    assert.ok(uses.length > 0);
    for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, `${u} is not pinned to a commit`);
    for (const m of wf.matchAll(/uses: actions\/checkout@[0-9a-f]{40}\n((?: {8}.*\n)*)/g)) {
      assert.match(m[1], /persist-credentials: false/);
    }
    assert.doesNotMatch(wf, /actions\/cache|^\s+cache:|pull_request_target/m);
  });
}

test('verify-release.yml: daily, read-only, no OIDC, no environment, no npm credential', () => {
  const wf = verifyWorkflow.code;
  assert.match(wf, /^on:\n {2}schedule:\n {4}- cron: '\d+ \d+ \* \* \*'\n {2}workflow_dispatch:\n/m);
  assert.match(wf, /^ {4}permissions:\n {6}actions: read\n {6}contents: read\n/m);
  assert.doesNotMatch(wf, /id-token|environment:|write|secrets\.|NPM_TOKEN|NODE_AUTH_TOKEN|registry-url:/);
  assert.match(wf, /release-npm\.mjs verify "\$RUNNER_TEMP\/release" --staged-at "\$STAGED_AT"/);
  assert.doesNotMatch(wf, /release-npm\.mjs (publish|pack)/);
  assert.doesNotMatch(wf, /run:.*\$\{\{/);
});

// ------------------------------------------------- version-pr-body.mjs

test('the version pull request body lists old -> new versions with their changelog lines', async () => {
  const { renderBody } = await import('./version-pr-body.mjs');
  assert.equal(renderBody([]), '');
  const body = renderBody([
    {
      name: '@butshouldwe/alpha',
      from: '0.1.0',
      to: '0.2.0',
      comments: {
        minor: [{ comment: 'Adds a flag.' }, { comment: 'Second\nline.' }],
        patch: [{ comment: 'Fixes a bug.' }, { comment: '' }],
      },
    },
    { name: '@butshouldwe/beta', from: '0.0.0', to: '0.1.0', comments: {} },
  ]);
  assert.match(body, /^## @butshouldwe\/alpha: 0\.1\.0 -> 0\.2\.0$/m);
  assert.match(body, /\*\*Minor changes\*\*\n\n- Adds a flag\.\n- Second\n {2}line\./);
  assert.match(body, /\*\*Patches\*\*\n\n- Fixes a bug\.\n/);
  assert.match(body, /^## @butshouldwe\/beta: 0\.0\.0 -> 0\.1\.0\n\n_No changelog lines\._$/m);
  assert.ok(body.indexOf('Minor changes') < body.indexOf('Patches'));
});
