import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeReports } from './report.js';
import { findRushRepo } from './rushRepo.js';
import { scan, scanPooled, type ScanOptions } from './scan.js';
import type { Rollup, RushRepo } from './types.js';
import { realTmpDir } from './testing/realTmpDir.js';

/**
 * Parity: the pooled scan (native binary, bounded pool, one thread and no
 * cache per project pass) must write the same reports, byte for byte, as the
 * serial reference (fallow's Node launcher, one pass at a time). Both run
 * the real pinned fallow against a generated Rush repo that exercises every
 * project-pass path: unused, dev and optional dependencies, unlisted
 * dependencies (which need the root file list), a root-ignored fixture, and
 * a --changed-since scope.
 */

const PROJECTS = 16;
let root: string;
let repo: RushRepo;

function git(cwd: string, args: string[]): void {
  const hooks = realTmpDir('fallow-parity-hooks-');
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=parity',
      '-c',
      'commit.gpgsign=false',
      '-c',
      `core.hooksPath=${hooks}`,
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  );
  fs.rmSync(hooks, { recursive: true, force: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
}

function write(file: string, content: string | Record<string, unknown>): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
  );
}

beforeAll(() => {
  root = realTmpDir('fallow-parity-repo-');
  const projects = Array.from({ length: PROJECTS }, (_, i) => ({
    packageName: `p${i}`,
    projectFolder: `projects/p${i}`,
  }));
  write('rush.json', { rushVersion: '5.177.2', pnpmVersion: '11.11.0', projects });
  write('.fallowrc.json', { ignorePatterns: ['projects/p3/fixtures/**'] });
  for (let i = 0; i < PROJECTS; i++) {
    const dependencies: Record<string, string> = { ms: '2.1.3', 'left-pad': '1.3.0' };
    if (i > 0) dependencies[`p${i - 1}`] = 'workspace:*';
    write(`projects/p${i}/package.json`, {
      name: `p${i}`,
      version: '1.0.0',
      private: true,
      type: 'module',
      main: 'src/index.js',
      dependencies,
      ...(i % 2 === 0 ? { devDependencies: { 'build-helper': '1.0.0' } } : {}),
      ...(i % 5 === 0 ? { optionalDependencies: { 'fsevents-like': '1.0.0' } } : {}),
    });
    const imports = [
      i > 0 ? `import { used${i - 1} } from 'p${i - 1}';` : '',
      "import ms from 'ms';",
      i % 3 === 0 ? "import chalk from 'chalk-unlisted';" : '',
    ].filter(Boolean);
    write(
      `projects/p${i}/src/index.js`,
      `${imports.join('\n')}\nexport function used${i}() {\n` +
        `  return ${i > 0 ? `used${i - 1}() + ` : ''}ms('1s')${i % 3 === 0 ? ' + chalk' : ''};\n}\n` +
        `export function dead${i}() {\n  return ${i};\n}\n`,
    );
  }
  // A fixture the root config ignores (p3), plus a nested manifest not ignored by
  // root ignorePatterns (p4) so projectPasses.excluded is exercised too.
  write('projects/p3/fixtures/bad/package.json', {
    name: 'bad-fixture',
    version: '0.0.0',
    dependencies: { lodash: '4.17.21' },
  });
  write(
    'projects/p3/fixtures/bad/index.js',
    "import pad from 'leftpad-missing';\nexport default pad;\n",
  );
  write('projects/p4/nested/package.json', {
    name: 'nested-fixture',
    version: '0.0.0',
    dependencies: { 'nested-unused-dep': '1.0.0' },
  });
  git(root, ['init', '-q']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'base']);
  // A second commit, so --changed-since HEAD~1 has a non-empty scope and
  // --base HEAD~1 has findings to attribute in both passes: an orphan file
  // (root pass) and a dependency p3 declares and never imports (project pass).
  for (const i of [3, 7]) {
    fs.appendFileSync(
      path.join(root, `projects/p${i}/src/index.js`),
      `export function later${i}() {\n  return ${i};\n}\n`,
    );
  }
  write('projects/p7/src/orphan.js', 'export const orphan = 7;\n');
  const p3Manifest = path.join(root, 'projects/p3/package.json');
  const p3 = JSON.parse(fs.readFileSync(p3Manifest, 'utf8')) as {
    dependencies: Record<string, string>;
  };
  p3.dependencies['is-even'] = '1.0.0';
  write('projects/p3/package.json', p3);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'change p3 and p7']);
  repo = findRushRepo(root);
}, 60_000);

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** Every file under `dir`, as relative path → bytes. */
function tree(dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files.set(path.relative(dir, file), fs.readFileSync(file));
  }
  return files;
}

function reportTree(rollup: Rollup): Map<string, Buffer> {
  const out = realTmpDir('fallow-parity-out-');
  try {
    writeReports(rollup, out, { explicitOut: true });
    return tree(out);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

/**
 * How long one pooled fallow run may take here before the scan kills it and fails with
 * FALLOW_RUSH_TIMEOUT, which names the run. A run takes a few seconds; the bound sits well inside
 * each test's budget, so a stall fails with that name rather than as a bare vitest timeout. The
 * serial reference has no such bound: it is the library path, not the one the CLI runs.
 */
const PASS_TIMEOUT_MS = 40_000;

describe('pooled scan parity with the serial reference (real fallow)', () => {
  const cases: Array<[string, ScanOptions]> = [
    ['whole repository', {}],
    ['--changed-since HEAD~1', { changedSince: 'HEAD~1' }],
    ['--base HEAD~1', { base: 'HEAD~1' }],
    ['--project p3 p7', { projects: ['p7', 'p3'] }],
  ];

  it.each(cases)(
    '%s: the same report files, byte for byte',
    async (_label, options) => {
      const serial = scan(repo, options);
      const pooled = await scanPooled(repo, options, {
        concurrency: 4,
        passTimeoutMs: PASS_TIMEOUT_MS,
      });
      // The clock is the one input the two runs cannot share.
      pooled.generatedAt = serial.generatedAt;

      const expected = reportTree(serial);
      const actual = reportTree(pooled);
      expect([...actual.keys()].toSorted()).toEqual([...expected.keys()].toSorted());
      for (const [file, bytes] of expected) {
        expect(actual.get(file)?.equals(bytes), file).toBe(true);
      }
    },
    120_000,
  );

  it('the comparison is not vacuous: the whole-repository report exercises every path', async () => {
    const rollup = await scanPooled(repo, {}, { concurrency: 4, passTimeoutMs: PASS_TIMEOUT_MS });
    expect(rollup.monorepo.byType).toMatchObject({
      // One per project, and is-even, which the second commit adds to p3.
      'unused-dependency': PROJECTS + 1,
      'unused-dev-dependency': PROJECTS / 2,
      'unused-optional-dependency': 4,
      'unlisted-dependency': 6,
    });
    // p3's root-ignored fixture (lodash, leftpad-missing) is skipped by fallow 4.1.0,
    // and p4's nested manifest (nested-unused-dep) is excluded by the plugin and counted.
    expect(rollup.monorepo.accounting.projectPasses.excluded).toBeGreaterThanOrEqual(1);
    const p3 = rollup.projects.find((p) => p.project === 'p3')!;
    expect(p3.findings.map((f) => f.detail).join('\n')).not.toMatch(/lodash|leftpad-missing/);
    const p4 = rollup.projects.find((p) => p.project === 'p4')!;
    expect(p4.findings.map((f) => f.detail).join('\n')).not.toContain('nested-unused-dep');
  }, 120_000);

  it('the --base comparison is not vacuous: it reports what HEAD~1..HEAD adds, and only that', async () => {
    const rollup = await scanPooled(
      repo,
      { base: 'HEAD~1' },
      { concurrency: 4, passTimeoutMs: PASS_TIMEOUT_MS },
    );
    const details = rollup.projects.flatMap((p) =>
      p.findings.map((f) => `${p.project} ${f.type} ${f.path} ${f.detail}`),
    );
    expect(details.toSorted()).toEqual([
      expect.stringMatching(/^p3 unused-dependency .*is-even/),
      expect.stringMatching(/^p7 unused-file projects\/p7\/src\/orphan\.js/),
    ]);
    // p3's chalk-unlisted import and its other unused dependencies were there
    // at HEAD~1: seen, counted, not reported.
    expect(rollup.monorepo.accounting.projectPasses.inherited).toBeGreaterThan(0);
  }, 120_000);
});
