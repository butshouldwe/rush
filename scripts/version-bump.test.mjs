import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkBump,
  parseJsonc,
  pendingBumps,
  publishedProjects,
  pruneEmailPolicy,
  renderTable,
  unexpectedLeftovers,
} from './version-bump.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('parseJsonc removes comments but not comment-like text inside strings', () => {
  const parsed = parseJsonc(`{
    // line comment
    "url": "https://example.com/a", /* block */
    "glob": "packages/*/x", "esc": "a\\"//b"
  }`);
  assert.deepEqual(parsed, { url: 'https://example.com/a', glob: 'packages/*/x', esc: 'a"//b' });
});

test('publishedProjects reads the real rush.json and leaves out the private testbed', () => {
  const projects = publishedProjects(readFileSync(join(root, 'rush.json'), 'utf8'));
  assert.ok(projects.length >= 1);
  assert.ok(projects.every((p) => p.name.startsWith('@butshouldwe/rush-') && p.name.endsWith('-plugin')));
  assert.ok(!projects.some((p) => p.name === '@butshouldwe/rush-testbed'));
});

test('pendingBumps keeps the largest bump per package', () => {
  const bumps = pendingBumps([
    { changes: [{ packageName: 'a', type: 'patch' }] },
    { changes: [{ packageName: 'a', type: 'minor' }, { packageName: 'b', type: 'none' }] },
    { changes: [{ packageName: 'a', type: 'patch' }] },
  ]);
  assert.deepEqual([...bumps], [['a', 'minor'], ['b', 'none']]);
  assert.throws(() => pendingBumps([{ changes: [{ packageName: 'a', type: 'huge' }] }]), /unknown change type/);
});

test('checkBump returns the release rows for a correct bump', () => {
  const rows = checkBump(
    new Map([['a', '0.3.0'], ['b', '1.2.3'], ['c', '0.0.0']]),
    new Map([['a', '0.4.0'], ['b', '1.2.3'], ['c', '0.1.0']]),
    new Map([['a', 'minor'], ['b', 'none'], ['c', 'minor']]),
  );
  assert.deepEqual(rows, [
    { name: 'a', from: '0.3.0', to: '0.4.0', bump: 'minor' },
    { name: 'c', from: '0.0.0', to: '0.1.0', bump: 'minor' },
  ]);
});

test('checkBump refuses every unexpected outcome, naming each', () => {
  assert.throws(
    () =>
      checkBump(
        new Map([['a', '0.3.0'], ['b', '1.0.0'], ['c', '2.0.0']]),
        new Map([['a', '0.3.0'], ['b', '1.0.1'], ['c', '1.9.0']]),
        new Map([['a', 'patch'], ['c', 'patch'], ['ghost', 'minor']]),
      ),
    (error) =>
      /a: change files ask for patch, but it is still 0\.3\.0/.test(error.message) &&
      /b: moved 1\.0\.0 → 1\.0\.1 without a change file/.test(error.message) &&
      /c: change files ask for patch, but it is still 1\.9\.0/.test(error.message) &&
      /ghost: has change files but is not a published project/.test(error.message),
  );
});

test('unexpectedLeftovers accepts a "none" file Rush keeps for a package this release does not bump', () => {
  const kept = { path: 'kept.json', changes: [{ packageName: 'b', type: 'none' }] };
  assert.deepEqual(unexpectedLeftovers([kept], new Set(['a'])), []);
});

test('unexpectedLeftovers refuses every other file left behind', () => {
  const bumped = new Set(['a']);
  const releasing = { path: 'releasing.json', changes: [{ packageName: 'b', type: 'patch' }] };
  const noneForBumped = { path: 'none-for-bumped.json', changes: [{ packageName: 'a', type: 'none' }] };
  const mixed = {
    path: 'mixed.json',
    changes: [
      { packageName: 'b', type: 'none' },
      { packageName: 'c', type: 'minor' },
    ],
  };
  const kept = { path: 'kept.json', changes: [{ packageName: 'b', type: 'none' }] };
  assert.deepEqual(
    unexpectedLeftovers([releasing, noneForBumped, mixed, kept], bumped).map((f) => f.path),
    ['releasing.json', 'none-for-bumped.json', 'mixed.json'],
  );
});

// RFC 2606 domains only: the public-export check refuses any other address in this file.
const scoped = '{"local": "release", "domain": "example.com", "prefix": "common/changes/@butshouldwe/", "suffix": ".json", "exclude": "!"}';
const other = '{"local": "release", "domain": "example.com", "prefix": "docs/", "suffix": ".md", "exclude": "!"}';

test('pruneEmailPolicy drops a change-file record once no change file uses it', () => {
  const { text, dropped } = pruneEmailPolicy(`${scoped}\n${other}\n`, new Map());
  assert.equal(text, `${other}\n`);
  assert.deepEqual(dropped, [scoped]);
  assert.equal(pruneEmailPolicy(`${scoped}\n`, new Map()).text, '');
});

test('pruneEmailPolicy keeps a change-file record a remaining change file still uses', () => {
  const files = new Map([['common/changes/@butshouldwe/x/a.json', '{"email": "release@Example.com"}']]);
  assert.deepEqual(pruneEmailPolicy(`${scoped}\n`, files), { text: `${scoped}\n`, dropped: [] });
});

test('pruneEmailPolicy keeps a change-file record marked may_be_unused, even with no change file left', () => {
  const marked = scoped.replace(/\}$/, ', "may_be_unused": true}');
  assert.notEqual(marked, scoped);
  assert.deepEqual(pruneEmailPolicy(`${marked}\n${scoped}\n`, new Map()), { text: `${marked}\n`, dropped: [scoped] });
  // Only the JSON literal true keeps it, as the export check reads the flag.
  const quoted = scoped.replace(/\}$/, ', "may_be_unused": "true"}');
  assert.deepEqual(pruneEmailPolicy(`${quoted}\n`, new Map()).dropped, [quoted]);
});

test("the repository's change-file email record is marked may_be_unused, so a release keeps it", () => {
  const policy = readFileSync(join(root, '.public-export-emails'), 'utf8');
  const records = policy.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const scopedRecords = records.filter((r) => String(r.prefix).startsWith('common/changes/'));
  assert.ok(scopedRecords.length > 0);
  for (const r of scopedRecords) assert.equal(r.may_be_unused, true, `${r.local}@${r.domain}`);
  assert.equal(pruneEmailPolicy(policy, new Map()).dropped.length, 0);
});

test('pruneEmailPolicy applies the record scope: prefix, suffix and exclude', () => {
  for (const name of [
    'common/changes/@other/x/a.json',
    'common/changes/@butshouldwe/x/a.txt',
    'common/changes/@butshouldwe/x/a!.json',
  ]) {
    const files = new Map([[name, 'release@example.com']]);
    assert.deepEqual(pruneEmailPolicy(`${scoped}\n`, files).dropped, [scoped], name);
  }
});

test('renderTable lists each release', () => {
  assert.equal(
    renderTable([{ name: '@s/a', from: '0.3.0', to: '0.4.0', bump: 'minor' }]),
    '| Package | Version | Bump |\n| --- | --- | --- |\n| `@s/a` | 0.3.0 → 0.4.0 | minor |\n',
  );
});

// A bump must need no edit the script does not make. These are the files
// that used to carry a published version by hand.
test('the testbed fixture references plugin tarballs without a version', () => {
  const pkg = JSON.parse(
    readFileSync(join(root, 'packages/rush-testbed/fixture/common/autoinstallers/rush-plugins/package.json'), 'utf8'),
  );
  for (const [name, spec] of Object.entries(pkg.dependencies)) {
    assert.match(spec, /\.tgz$/, name);
    assert.doesNotMatch(spec, /-\d+\.\d+\.\d+\.tgz$/, name);
  }
});

test('the SBOM goldens record the tool version as a placeholder', () => {
  for (const file of ['web.cdx.json', 'docs.cdx.json']) {
    const bom = JSON.parse(readFileSync(join(root, 'packages/rush-testbed/golden', file), 'utf8'));
    const self = bom.metadata.tools.components.filter((c) => c.name === '@butshouldwe/rush-sbom-plugin');
    assert.deepEqual(
      self.map((c) => c.version),
      ['<rush-sbom-plugin package.json version>'],
      file,
    );
  }
});

test('the Version workflow runs on main, and only a job that runs no project code can write', () => {
  const text = readFileSync(join(root, '.github/workflows/version.yml'), 'utf8');
  const on = /^on:\n((?: {2}.*\n)+)/m.exec(text);
  assert.ok(on, 'on: block');
  assert.equal(on[1], '  push:\n    branches: [main]\n  workflow_dispatch:\n');
  assert.match(text, /^permissions: \{\}$/m);
  assert.match(text, /if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}/);
  assert.doesNotMatch(text, /id-token|pull_request_target|GITHUB_TOKEN|github\.token|persist-credentials: true/);
  for (const m of text.matchAll(/uses: ([^\s]+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, m[1]);
  assert.deepEqual([...new Set(text.match(/secrets\.[A-Z_]+/g))].sort(), [
    'secrets.RELEASE_APP_ID',
    'secrets.RELEASE_APP_PRIVATE_KEY',
  ]);

  // The job that runs project code holds no write token; the jobs that hold
  // the App token run none.
  const [, bump, push, close] = /\n {2}bump:\n([\s\S]*?)\n {2}push:\n([\s\S]*?)\n {2}close:\n([\s\S]*)$/.exec(text) ?? [];
  assert.ok(bump && push && close, 'three jobs: bump, push, close');
  const grants = (job) => [...job.matchAll(/^ {6}([a-z-]+): (read|write)$/gm)].map((m) => `${m[1]}: ${m[2]}`);
  assert.deepEqual(grants(bump), ['contents: read']);
  assert.match(push, /^ {4}permissions: \{\}$/m);
  assert.match(close, /^ {4}permissions: \{\}$/m);
  assert.doesNotMatch(bump, /secrets\.|create-github-app-token/);
  assert.match(bump, /persist-credentials: false/);
  assert.match(bump, /install-run-rush\.js install/);
  assert.match(bump, /node scripts\/version-bump\.mjs/);
  assert.match(bump, /node scripts\/version-pr-body\.mjs/);
  for (const job of [push, close]) {
    assert.doesNotMatch(job, /install-run-rush|\bnode\b|\bnpm\b|\bpnpm\b|setup-node/);
  }
  assert.match(push, /needs: bump/);
  assert.match(close, /needs: bump/);
  // The App token is minted only after the patch passed the version-file check.
  assert.ok(push.indexOf('a version bump never changes') < push.indexOf('create-github-app-token'));
  const pushes = [...push.matchAll(/\bpush --force .*$/gm)].map((m) => m[0].trim());
  assert.deepEqual(pushes, ['push --force origin HEAD:refs/heads/release/next']);
  assert.match(push, /::add-mask::\$auth/);
  assert.match(push, /--title "Version packages"/);
  assert.match(close, /gh pr close "\$number" --delete-branch/);
});
