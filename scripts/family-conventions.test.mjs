// Family pins for two helpers every package keeps its own copy of (docs/family-conventions.md),
// the ordinal comparator `compareOrdinal` and the test helper `realTmpDir()`, and for the test
// budget every plugin's vitest config declares.
//
// Failures prevented:
// 1. A plugin orders output by the process locale, so the same input gives different output on
//    differently configured machines (Czech collates "ch" after "h").
// 2. A copy of either helper drifts from its siblings.
// 3. Code builds a temp directory from os.tmpdir() without resolving it, so a test passes where
//    the temp folder is a real directory and fails where it is reached through a link (macOS).
// 4. One plugin's spawn-heavy tests, or the hooks that build their repositories, run under a
//    shorter timeout than its siblings', or a reason for the budget drifts, so a suite flakes on a
//    loaded runner that the others ride out.
//
// The copies are read as source text, never imported, so the zero-workspace-imports contract
// holds. Every scanner below is first driven into its failing state, so a pattern that stops
// matching fails here instead of passing everything.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMPARATOR = 'packages/rush-config-plugin/src/order.ts';
const TMP_HELPER = 'packages/rush-config-plugin/tests/realTmpDir.ts';
const SYNTHETIC_TOPOLOGY = 'packages/rush-config-plugin/src/testing/syntheticMonorepo.ts';
const BUDGET_CONFIG = 'packages/rush-config-plugin/vitest.config.mjs';
// Code that may create a temp directory without realTmpDir(), each with the reason. Everything
// else in the family, tests and their support modules wherever they live, uses the helper.
const TMP_EXEMPT = new Map([
  [
    'packages/rush-worktree-plugin/src/proof.ts',
    'shipped code: a throwaway git object store whose path is never compared',
  ],
  [
    'packages/rush-fallow-plugin/src/defaultReportDir.property.mjs',
    'a standalone property script, run with node outside vitest',
  ],
  ['packages/rush-testbed/harness/benchmark.mjs', 'a standalone benchmark script, run with node'],
  [
    'packages/rush-testbed/harness/worktree-benchmark.mjs',
    'a standalone benchmark script, run with node',
  ],
]);
/** Benchmarks (`bench/`) are standalone node scripts that report timings, not paths. */
const isBenchmark = (file) => /^packages\/[^/]+\/bench\//.test(file);

// Tracked files plus new ones not yet added, so a copy created locally is checked before commit.
const listed = spawnSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'packages'],
  { cwd: root, encoding: 'utf8' },
);
assert.equal(listed.status, 0, `git ls-files failed: ${listed.stderr}`);
const files = [...new Set(listed.stdout.split('\0').filter(Boolean))].filter((file) =>
  fs.existsSync(path.join(root, file)),
);
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const packageOf = (file) => file.split('/').slice(0, 2).join('/');
const packages = [
  ...new Set(files.filter((f) => /^packages\/[^/]+\/package\.json$/.test(f)).map(packageOf)),
];
const published = packages.filter(
  (pkg) => JSON.parse(read(`${pkg}/package.json`)).private !== true,
);

test('README install ranges include the published plugin version', () => {
  // Use the semver installed by Rush's pinned node-core-library dependency.
  const require = createRequire(path.join(root, 'packages/rush-worktree-plugin/package.json'));
  const semver = createRequire(require.resolve('@rushstack/node-core-library'))('semver');
  const stale = [];
  let checked = 0;
  for (const pkg of published) {
    const { name, version } = JSON.parse(read(`${pkg}/package.json`));
    const dependencies = read(`${pkg}/README.md`).matchAll(
      /"(@butshouldwe\/[^"\s]+)"\s*:\s*"([^"]*)"/g,
    );
    for (const [, dependency, range] of dependencies) {
      if (dependency !== name) continue;
      checked++;
      if (!range.trim() || !semver.satisfies(version, range)) {
        stale.push(`${pkg}/README.md: ${range} does not include ${version}`);
      }
    }
  }
  assert.ok(checked > 0, 'expected install examples in plugin READMEs');
  assert.deepEqual(stale, []);
});

/** Source a package ships: TypeScript under src/, minus tests and test support. */
const isShippedSource = (file) =>
  published.includes(packageOf(file)) &&
  /^packages\/[^/]+\/src\/.+\.ts$/.test(file) &&
  !/\.test\.ts$/.test(file) &&
  !file.includes('/src/testing/');

/** Every script or module in a package, minus fixture data the tools read as input. */
const isCode = (file) =>
  /\.[cm]?[jt]s$/.test(file) && !/\/(fixture|golden|__fixtures__)\//.test(file);

/** 1-based line numbers where `text` compares strings by locale. */
function localeSites(text) {
  return text
    .split('\n')
    .flatMap((line, i) => (/\.localeCompare\(|\bIntl\.Collator\b/.test(line) ? [i + 1] : []));
}

/** 1-based line numbers where `text` makes a temp directory from the OS temp folder directly. */
function rawTmpSites(text) {
  const sites = [];
  for (const match of text.matchAll(/\bmkdtemp(?:Sync)?\((?:(?!;)[\s\S])*?\btmpdir\(\)/g)) {
    sites.push(text.slice(0, match.index).split('\n').length);
  }
  return sites;
}

/**
 * Each `testTimeout:` in `text` with the comment lines directly above it and a `hookTimeout:` line
 * directly below it, if there is one, unindented, with LF line endings. A Windows checkout can end
 * lines in CRLF, and `.` does not match the `\r`, so the text is normalized first or the comment
 * lines would drop out of the block.
 */
function budgetBlocks(text) {
  const lf = text.split('\r\n').join('\n');
  const block = /(?:^[ \t]*\/\/.*\n)*^[ \t]*testTimeout:.*(?:\n[ \t]*hookTimeout:.*)?$/gm;
  return [...lf.matchAll(block)].map((match) =>
    match[0].replace(/^[ \t]+/gm, ''),
  );
}

/** Files that declare `name` as a function or a const. */
function declarationsOf(name) {
  const declaration = new RegExp(`\\b(?:function|const|let|var)\\s+${name}\\b`);
  return files.filter((file) => /\.(ts|mjs|js)$/.test(file) && declaration.test(read(file)));
}

test('the scanners detect what they ban', () => {
  assert.deepEqual(
    localeSites('a\nx.sort((a, b) => a.localeCompare(b));\nnew Intl.Collator()'),
    [2, 3],
  );
  assert.deepEqual(localeSites('// `localeCompare` follows the locale'), []);
  assert.deepEqual(
    rawTmpSites(
      "const a = fs.mkdtempSync(path.join(os.tmpdir(), 'a-'));\n" +
        'const b = await fs.promises.mkdtemp(\n  join(tmpdir(), prefix),\n);\n' +
        "const c = fs.mkdtempSync(path.join(scratch, 'c-'));",
    ),
    [1, 2],
  );
  assert.deepEqual(
    budgetBlocks(
      '  test: {\n    // why\n    // more\n    testTimeout: 30_000,\n  },\n' +
        'const testTimeout = 1;\n  testTimeout: 5000,',
    ),
    ['// why\n// more\ntestTimeout: 30_000,', 'testTimeout: 5000,'],
  );
  assert.deepEqual(budgetBlocks('  // why\r\n  testTimeout: 30_000,\r\n'), [
    '// why\ntestTimeout: 30_000,',
  ]);
  assert.deepEqual(
    budgetBlocks('  // why\r\n  testTimeout: 30_000,\r\n  hookTimeout: 30_000,\r\n  },'),
    ['// why\ntestTimeout: 30_000,\nhookTimeout: 30_000,'],
  );
  // A hookTimeout that is not directly below the testTimeout stays out of the block.
  assert.deepEqual(
    budgetBlocks('  testTimeout: 30_000,\n  include: [],\n  hookTimeout: 30_000,'),
    ['testTimeout: 30_000,'],
  );
  assert.ok(published.length >= 4, `expected the published plugins, found ${published.join(', ')}`);
});

test('no plugin orders shipped output by the process locale', () => {
  const sites = files
    .filter(isShippedSource)
    .flatMap((file) => localeSites(read(file)).map((line) => `${file}:${line}`));
  assert.deepEqual(sites, [], 'sort with compareOrdinal from src/order.ts instead');
});

test('every compareOrdinal is a byte-identical copy of the family comparator', () => {
  const canonical = read(COMPARATOR);
  for (const file of declarationsOf('compareOrdinal')) {
    assert.match(
      file,
      /^packages\/[^/]+\/src\/order\.ts$/,
      `${file} declares its own compareOrdinal`,
    );
    assert.equal(read(file), canonical, `${file} differs from ${COMPARATOR}`);
  }
});

test('every realTmpDir is a byte-identical copy of the family helper', () => {
  const canonical = read(TMP_HELPER);
  for (const file of declarationsOf('realTmpDir')) {
    assert.match(file, /\/realTmpDir\.ts$/, `${file} declares its own realTmpDir`);
    assert.equal(read(file), canonical, `${file} differs from ${TMP_HELPER}`);
  }
});

test('every buildSyntheticMonorepo is a byte-identical copy of the family benchmark topology', () => {
  const canonical = read(SYNTHETIC_TOPOLOGY);
  const copies = declarationsOf('buildSyntheticMonorepo');
  assert.ok(
    copies.length >= 6,
    `expected >= 6 copies of buildSyntheticMonorepo, found ${copies.length}`,
  );
  for (const file of copies) {
    assert.match(
      file,
      /^packages\/[^/]+\/src\/testing\/syntheticMonorepo\.ts$/,
      `${file} declares its own buildSyntheticMonorepo`,
    );
    assert.equal(read(file), canonical, `${file} differs from ${SYNTHETIC_TOPOLOGY}`);
  }
});

test('temp directories come from realTmpDir()', () => {
  for (const file of TMP_EXEMPT.keys()) {
    assert.ok(files.includes(file), `stale exemption: ${file}`);
    assert.ok(rawTmpSites(read(file)).length > 0, `stale exemption: ${file} makes no temp dir`);
  }
  const sites = files
    .filter(
      (file) =>
        isCode(file) &&
        !file.endsWith('/realTmpDir.ts') &&
        !TMP_EXEMPT.has(file) &&
        !isBenchmark(file),
    )
    .flatMap((file) => rawTmpSites(read(file)).map((line) => `${file}:${line}`));
  assert.deepEqual(sites, [], 'use realTmpDir(prefix) from the package copy of realTmpDir.ts');
});

test('every plugin runs its tests under the family test budget', () => {
  const [budget, ...extra] = budgetBlocks(read(BUDGET_CONFIG));
  assert.ok(budget && extra.length === 0, `${BUDGET_CONFIG} must declare one testTimeout`);
  assert.match(budget, /^\/\/ /, `${BUDGET_CONFIG} gives no reason for its testTimeout`);
  assert.match(budget, /\nhookTimeout: /, `${BUDGET_CONFIG} leaves hooks on vitest's default`);
  for (const pkg of published) {
    const configs = files.filter(
      (file) =>
        path.dirname(file) === pkg && /^vitest\.config\.[cm]?[jt]s$/.test(path.basename(file)),
    );
    assert.equal(configs.length, 1, `${pkg} has ${configs.length} vitest configs`);
    assert.deepEqual(
      budgetBlocks(read(configs[0])),
      [budget],
      `${configs[0]} differs from the test budget in ${BUDGET_CONFIG}`,
    );
  }
});

// ICU on Windows takes its default locale from the OS settings, not from LC_ALL.
const localeSkip = process.platform === 'win32' && 'ICU on Windows ignores LC_ALL';

test('the comparator orders by code unit under cs_CZ.UTF-8', { skip: localeSkip }, () => {
  const copies = declarationsOf('compareOrdinal');
  // Each adjacent pair sorts one way by code unit and the other by Czech collation.
  const corpus = ['h', 'chat', 'Zeta', 'alpha', 'b.js', 'B.js', 'lib_a', 'lib-a', 'ä', 'b'];
  const probe = `
    const { stripTypeScriptTypes } = await import('node:module');
    const fs = await import('node:fs');
    const [corpus, ...copies] = JSON.parse(process.argv[1]);
    const out = { czech: Math.sign('chat'.localeCompare('h')), locale: corpus.toSorted((a, b) => a.localeCompare(b)), copies: {} };
    for (const file of copies) {
      const js = stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { mode: 'strip' });
      const { compareOrdinal } = await import('data:text/javascript,' + encodeURIComponent(js));
      out.copies[file] = corpus.toSorted(compareOrdinal);
    }
    process.stdout.write(JSON.stringify(out));`;
  const child = spawnSync(
    process.execPath,
    ['--no-warnings', '--input-type=module', '-e', probe, JSON.stringify([corpus, ...copies])],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'cs_CZ.UTF-8', LANG: 'cs_CZ.UTF-8' },
    },
  );
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  // If the child did not collate as Czech, the rest proves nothing: fail by name.
  assert.equal(
    result.czech,
    1,
    'LOCALE_FIXTURE_INEFFECTIVE: cs_CZ did not collate "chat" after "h"',
  );
  const ordinal = corpus.toSorted();
  assert.notDeepEqual(result.locale, ordinal, 'the corpus no longer separates the two orders');
  assert.deepEqual(Object.keys(result.copies), copies);
  for (const file of copies) assert.deepEqual(result.copies[file], ordinal, file);
});
