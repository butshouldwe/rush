import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./npm-new-package.sh', import.meta.url));
const first = 'rush-oxfmt-plugin';
const second = 'rush-sbom-plugin';
const name = `@butshouldwe/${first}`;
const registry = '--registry=https://registry.npmjs.org/';
const publisher = {
  type: 'github',
  id: 'fixture',
  file: 'publish.yml',
  repository: 'butshouldwe/rush',
  environment: 'npm-release',
  permissions: 'stage publish',
};

const fakeNpm = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
const [a, b, c, d] = argv;
const fixture = JSON.parse(process.env.FIXTURE);
const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
fs.appendFileSync(process.env.CALLS, JSON.stringify({ argv, tty }) + '\\n');
function standard(text) {
  // Like npm's proc-log standard output. A listener must not replace the terminal.
  process.emit('output', 'standard', text);
  console.log(text);
}
function fail(code) {
  console.error('npm error ' + code);
  process.exit(1);
}
if (a === '--version') console.log('12.0.2');
else if (a === 'config' && b === 'get' && c === 'userconfig') console.log(process.env.NPM_CONFIG_USERCONFIG);
else if (a === 'whoami') console.log('fixture-owner');
else if (['login', 'logout', 'trust', 'access'].includes(a)) {
  if (!tty) fail('EOTP');
  if (a === 'trust' && b === 'list') {
    if (fixture.checkError) {
      standard('No trust configurations found for package (' + c + ')');
      fail(fixture.checkError);
    }
    if (fixture.browserPrompt) {
      standard('Authenticate your account at:\\nhttps://example.invalid/');
      console.log('Press ENTER to open in the browser...');
      standard('Browser unavailable. Please open the URL manually:\\nhttps://example.invalid/');
    }
    const entries = fixture.publishers[c];
    if (typeof entries === 'string') {
      if (entries) standard(entries);
    } else if (!entries?.length) {
      standard('No trust configurations found for package (' + c + ')');
    } else {
      for (const entry of entries) {
        standard('');
        standard(Object.entries(entry).map(([key, value]) => key + ': ' + value).join('\\n'));
      }
      standard('');
    }
  } else if (a === 'trust' && b === 'github') {
    if (fixture.publishers[c]?.length) fail('E409');
  } else if (a === 'access' && b === 'set' && c === 'mfa=publish') {
    if (fixture.mfaError && d === process.env.FIRST) fail(fixture.mfaError);
  } else if (a !== 'login' && a !== 'logout') fail('unexpected arguments: ' + argv.join(' '));
} else fail('unexpected arguments: ' + argv.join(' '));
`;

function run(t, fixture, packages = [first]) {
  const dir = mkdtempSync(join(tmpdir(), 'npm-new-package-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = (file, text) => writeFileSync(join(dir, file), text, { mode: 0o755 });
  executable('npm', fakeNpm);
  executable('curl', `#!/usr/bin/env node
const { registryStatus = 200, registryExit = 0 } = JSON.parse(process.env.FIXTURE);
process.stdout.write(String(registryStatus));
process.exitCode = registryExit;
`);
  executable('sleep', '#!/bin/bash\nexit 0\n');
  symlinkSync(process.execPath, join(dir, 'node'));
  // Do not put real npm or curl anywhere on the child's PATH.
  for (const cmd of ['bash', 'cp', 'dirname', 'grep', 'head', 'mktemp', 'rm', 'sort']) {
    symlinkSync(execFileSync('which', [cmd], { encoding: 'utf8' }).trim(), join(dir, cmd));
  }
  const log = join(dir, 'calls');
  writeFileSync(log, '');
  const result = spawnSync(
    execFileSync('which', ['script'], { encoding: 'utf8' }).trim(),
    ['-qec', 'bash "$TEST_CLI" trust $TEST_PACKAGES', '/dev/null'],
    {
      cwd: dir,
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        CALLS: log,
        FIRST: name,
        FIXTURE: JSON.stringify({ publishers: {}, ...fixture }),
        HOME: dir,
        PATH: dir,
        SHELL: '/bin/bash',
        TERM: 'dumb',
        TEST_CLI: cli,
        TEST_PACKAGES: packages.join(' '),
        TMPDIR: dir,
      },
    },
  );
  assert.ifError(result.error);
  const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const output = result.stdout.replaceAll('\r', '');
  const changes = calls.map(({ argv }) => argv).filter(([a, b]) => a === 'access' || (a === 'trust' && b !== 'list'));
  return { status: result.status, output, calls, changes };
}

const ptyTest = (title, body) => test(title, { skip: process.platform !== 'linux' && 'requires util-linux script' }, body);
const mfa = (pkg) => ['access', 'set', 'mfa=publish', `@butshouldwe/${pkg}`, registry];

ptyTest('reruns trust with a matching publisher and continues to the next package', (t) => {
  const otherName = `@butshouldwe/${second}`;
  const { status, output, calls, changes } = run(t, { browserPrompt: true, publishers: { [name]: [publisher], [otherName]: [publisher] } }, [first, second]);
  assert.equal(status, 0, `${output}\n${JSON.stringify(calls)}`);
  assert.match(output, /Press ENTER to open in the browser/);
  assert.match(output, /trusted publisher already set[\s\S]*trusted publisher already set[\s\S]*Done\./);
  assert.deepEqual(changes, [mfa(first), mfa(second)]);
  assert.deepEqual(calls.filter(({ argv: [a, b] }) => a === 'trust' && b === 'list').map(({ argv, tty }) => [argv[2], tty]), [
    [name, true],
    [otherName, true],
  ]);
});

const create = ['trust', 'github', name, '--repo', 'butshouldwe/rush', '--file', 'publish.yml', '--env', 'npm-release', '--allow-stage-publish', '--yes', registry];

ptyTest('creates only a confirmed missing publisher with stage-only permission', (t) => {
  const { status, output, changes } = run(t, {});
  assert.equal(status, 0, output);
  assert.deepEqual(changes, [create, mfa(first)]);
  assert.match(output, /Done\./);
});

for (const [label, fixture] of [
  ['a failed check', { checkError: 'EOTP' }],
  ['an empty result', { publishers: { [name]: '' } }],
  ['an unrecognized result', { publishers: { [name]: 'publish.yml' } }],
  ['an empty result after a match', { publishers: { [`@butshouldwe/${second}`]: [publisher], [name]: '' } }],
]) {
  ptyTest(`stops on ${label} without changing that package`, (t) => {
    const afterMatch = label === 'an empty result after a match';
    const { status, output, changes } = run(t, fixture, afterMatch ? [second, first] : [first, second]);
    assert.equal(status, 1, output);
    if (fixture.checkError) assert.match(output, /npm error EOTP/);
    assert.match(output, /Cannot verify trusted publisher for @butshouldwe\/rush-oxfmt-plugin.*Check.*rerun trust/);
    assert.deepEqual(changes, afterMatch ? [mfa(second)] : []);
    assert.doesNotMatch(output, /Done\./);
  });
}

for (const [field, value] of Object.entries({ repository: 'example/rush', file: 'publishxyml', environment: 'npm-other', permissions: 'publish, stage publish', type: 'gitlab' })) {
  ptyTest(`stops without replacing a publisher with different ${field}`, (t) => {
    const { status, output, changes } = run(t, { publishers: { [name]: [{ ...publisher, [field]: value }] } });
    assert.equal(status, 1, output);
    assert.match(output, /Trusted publisher for @butshouldwe\/rush-oxfmt-plugin does not match.*Review/);
    assert.doesNotMatch(output, /trusted publisher already set|Done\./);
    assert.deepEqual(changes, []);
  });
}

ptyTest('stops when an extra publisher does not match', (t) => {
  const { status, output, changes } = run(t, { publishers: { [name]: [publisher, { ...publisher, id: 'extra', repository: 'example/rush' }] } });
  assert.equal(status, 1, output);
  assert.match(output, /does not match/);
  assert.deepEqual(changes, []);
});

ptyTest('tells the operator it is safe to rerun trust after 2FA setup fails', (t) => {
  const { status, output, changes } = run(t, { mfaError: 'E404' }, [first, second]);
  assert.equal(status, 1, output);
  assert.match(output, /npm error E404/);
  assert.match(output, /Could not set publishing 2FA for @butshouldwe\/rush-oxfmt-plugin.*Safe to rerun trust/);
  assert.doesNotMatch(output, /Done\./);
  assert.deepEqual(changes, [create, mfa(first)]);
});

ptyTest('stops when the registry read fails even if curl reports HTTP 200', (t) => {
  const { status, output, changes } = run(t, { registryExit: 56 });
  assert.deepEqual(changes, []);
  assert.equal(status, 1, output);
  assert.match(output, /Registry read for @butshouldwe\/rush-oxfmt-plugin failed.*rerun trust/);
});
