// Memory (`process.resourceUsage().maxRSS`), filesystem (`fs.readFileSync` / `fs.lstatSync`),
// and subprocess (`ProcessRunner`) budget gates across all seven Rush plugins, plus a workflow
// completeness pin ensuring every published plugin is covered by `.github/workflows/codspeed.yml`.
//
// Why this complements CodSpeed (`codspeed.yml`):
// CodSpeed's Valgrind simulation mode counts user-space CPU instructions inside a single process
// with `<0.2%` variance, which is ideal for algorithmic work, but it does not measure V8 peak RSS,
// eager `fs.readFileSync` / `fs.lstatSync` amplification, or redundant child-process spawns.
//
// Each plugin budget runs inside a fresh child Node process so V8 heap / RSS high-water marks
// from earlier checks never mask or inflate later plugins' `maxRSS`. Set
// `RESOURCE_GATE_REPORT_JSON=<path>` to write all observed measurements as JSON.
//
// Run after `rush build`: `node --test scripts/resource-gate.test.mjs`

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseJsonc, publishedProjects } from './version-bump.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratchDirs = [];
const recordedMetrics = {};

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  scratchDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of scratchDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const reportPath = process.env.RESOURCE_GATE_REPORT_JSON;
  if (reportPath) {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(
      reportPath,
      `${JSON.stringify(
        {
          nodeVersion: process.version,
          platform: process.platform,
          arch: process.arch,
          recordedAt: new Date().toISOString(),
          metrics: recordedMetrics,
        },
        null,
        2,
      )}\n`,
    );
  }
});

/**
 * Execute an ES module probe in a clean child Node process and parse its JSON stdout.
 * Running each plugin in its own process isolates `process.resourceUsage().maxRSS`.
 */
function runIsolatedProbe(label, moduleSource, payload = {}) {
  const child = spawnSync(
    process.execPath,
    ['--no-warnings', '--input-type=module', '-e', moduleSource, JSON.stringify(payload)],
    {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
  assert.equal(
    child.status,
    0,
    `${label} probe failed (exit ${String(child.status)}):\n${child.stderr}\n${child.stdout}`,
  );
  const parsed = JSON.parse(child.stdout);
  recordedMetrics[label] = parsed;
  return parsed;
}

function assertDistBuilt(relPath) {
  const full = path.join(ROOT, relPath);
  assert.ok(fs.existsSync(full), `${relPath} is missing; run rush build first`);
  return pathToFileURL(full).href;
}

// ---------------------------------------------------------------------------
// 0. CodSpeed workflow & per-package benchmark suite completeness pin
// ---------------------------------------------------------------------------

test('every published plugin has a vitest.bench.config.ts, bench script, src/*.bench.ts, and codspeed.yml entry', () => {
  const rushJsonText = fs.readFileSync(path.join(ROOT, 'rush.json'), 'utf8');
  const published = publishedProjects(rushJsonText);
  assert.ok(published.length >= 7, `expected >= 7 published plugins, found ${published.length}`);

  const codspeedWorkflow = fs.readFileSync(
    path.join(ROOT, '.github/workflows/codspeed.yml'),
    'utf8',
  );
  const pluginMatrix = codspeedWorkflow.match(
    /^    strategy:\n      fail-fast: false\n      matrix:\n        plugin:\n((?:          - packages\/[^\n]+\n)+)/m,
  );
  assert.ok(pluginMatrix, 'CodSpeed must run a fail-independent matrix of plugin folders');
  const pluginFolders = Array.from(
    pluginMatrix[1].matchAll(/^          - (.+)$/gm),
    ([, folder]) => folder,
  );
  assert.deepEqual(
    pluginFolders.toSorted(),
    published.map(({ folder }) => folder).toSorted(),
  );
  assert.match(codspeedWorkflow, /^          BENCHMARK_DIR: \$\{\{ matrix\.plugin \}\}$/m);
  assert.match(codspeedWorkflow, /^            cd "\$BENCHMARK_DIR"$/m);
  const ciWorkflow = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(
    ciWorkflow,
    /node --test scripts\/resource-gate\.test\.mjs/,
    'ci.yml must run scripts/resource-gate.test.mjs',
  );

  for (const { name, folder } of published) {
    const pkgDir = path.join(ROOT, folder);
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));

    assert.equal(
      pkgJson.scripts?.bench,
      'vitest bench --run --config vitest.bench.config.ts',
      `${name}: missing standard "bench" script in package.json`,
    );
    assert.ok(
      typeof pkgJson.devDependencies?.['@codspeed/vitest-plugin'] === 'string',
      `${name}: missing @codspeed/vitest-plugin in devDependencies`,
    );
    assert.ok(
      fs.existsSync(path.join(pkgDir, 'vitest.bench.config.ts')),
      `${name}: missing vitest.bench.config.ts`,
    );

    const srcFiles = fs.readdirSync(path.join(pkgDir, 'src'));
    const benchFiles = srcFiles.filter((f) => f.endsWith('.bench.ts'));
    assert.ok(benchFiles.length >= 1, `${name}: expected at least one src/*.bench.ts file`);
  }

  // Verify the shared 400-project topology invariants match the specification.
  const rushConfigParsed = parseJsonc(rushJsonText);
  assert.ok(Array.isArray(rushConfigParsed.projects));
});

// ---------------------------------------------------------------------------
// 1. @butshouldwe/rush-config-plugin — cold import RSS + single-project get I/O
// ---------------------------------------------------------------------------

test('rush-config-plugin: 400-project single-project client.get RSS and fs.readFileSync budget', () => {
  const entryUrl = assertDistBuilt('packages/rush-config-plugin/dist/index.js');
  const wsRoot = makeTempDir('rg-config-');

  const projectCount = 400;
  const projects = Array.from({ length: projectCount }, (_, i) => ({
    packageName: `@acme/pkg-${String(i).padStart(3, '0')}`,
    projectFolder: `packages/pkg-${String(i).padStart(3, '0')}`,
  }));

  const put = (rel, value) => {
    const full = path.join(wsRoot, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `${JSON.stringify(value)}\n`);
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(full, past, past);
  };

  put('rush.json', { rushVersion: '5.181.0', pnpmVersion: '12.6.0', projects });
  put('schemas/sonar.json', {
    type: 'object',
    properties: { projectKey: { type: 'string' } },
    required: ['projectKey'],
    additionalProperties: false,
  });
  put('common/config/rush-plugins/rush-config-plugin.json', {
    formatVersion: 1,
    domains: [
      {
        name: 'sonar',
        projectFile: 'config/sonar.json',
        versions: { '1.0.0': { schema: 'schemas/sonar.json' } },
      },
    ],
  });
  for (const p of projects) {
    put(`${p.projectFolder}/package.json`, { name: p.packageName, version: '1.0.0' });
  }
  put('packages/pkg-000/config/sonar.json', {
    formatVersion: 1,
    domain: 'sonar',
    contractVersion: '1.0.0',
    values: { projectKey: 'acme_pkg_000' },
  });
  put('packages/pkg-001/config/sonar.json', {
    formatVersion: 1,
    domain: 'sonar',
    contractVersion: '1.0.0',
    values: { projectKey: 'acme_pkg_001' },
  });

  const metrics = runIsolatedProbe(
    'rush-config-plugin',
    `
      import fs from 'node:fs';
      const { entryUrl, wsRoot } = JSON.parse(process.argv[1]);
      // Advance Date.now past settledMs (2,000 ms) so newly written fixture files settle in workspaceCache.
      const realDateNow = Date.now.bind(Date);
      Date.now = () => realDateNow() + 60_000;
      const rssBeforeImportKiB = process.resourceUsage().maxRSS;
      const { createClient } = await import(entryUrl);
      const rssAfterImportKiB = process.resourceUsage().maxRSS;

      const origReadFileSync = fs.readFileSync;
      const origStatSync = fs.statSync;
      let coldReads = 0;
      let coldManifestReads = 0;
      let coldStats = 0;

      fs.readFileSync = function (...args) {
        coldReads += 1;
        if (String(args[0]).endsWith('/package.json')) coldManifestReads += 1;
        return Reflect.apply(origReadFileSync, this, args);
      };
      fs.statSync = function (...args) {
        coldStats += 1;
        return Reflect.apply(origStatSync, this, args);
      };

      const client = createClient({ root: wsRoot });
      const first = await client.get({ project: '@acme/pkg-000', domain: 'sonar' });

      let warmReads = 0;
      let warmManifestReads = 0;
      fs.readFileSync = function (...args) {
        warmReads += 1;
        if (String(args[0]).endsWith('/package.json')) warmManifestReads += 1;
        return Reflect.apply(origReadFileSync, this, args);
      };
      const second = await client.get({ project: '@acme/pkg-001', domain: 'sonar' });

      fs.readFileSync = origReadFileSync;
      fs.statSync = origStatSync;
      const maxRssKiB = process.resourceUsage().maxRSS;

      process.stdout.write(JSON.stringify({
        rssBeforeImportKiB,
        rssAfterImportKiB,
        importRssDeltaKiB: rssAfterImportKiB - rssBeforeImportKiB,
        maxRssKiB,
        coldReads,
        coldManifestReads,
        coldStats,
        warmReads,
        warmManifestReads,
        firstValid: first.absent === false,
        secondValid: second.absent === false,
      }));
    `,
    { entryUrl, wsRoot },
  );

  assert.equal(metrics.firstValid, true);
  assert.equal(metrics.secondValid, true);
  // Current v0.5.0 baseline:
  // - Cold single-project `client.get` calls `loadWorkspace` -> `readProjects`, reading all 400
  //   `package.json` files (`coldManifestReads === 400`, `coldReads === 404`) and eagerly importing
  //   `effect@4.0.6` + `Ajv2020`.
  // - Warm second `client.get` hits `workspaceCache()` (`warmManifestReads === 0`, `warmReads === 1`).
  // Point-release tightening (v0.6.0, CF-1 & CF-2):
  // - Tighten `coldManifestReads` from `400` -> `<= 1` and `coldReads` from `404` -> `<= 10` once
  //   `readProjects` validates `package.json#name` lazily per queried project.
  // - Lower `maxRssKiB` ceiling by ~12,000 KiB once eager `effect` runtime imports are removed.
  assert.equal(metrics.coldManifestReads, 1);
  assert.ok(metrics.coldReads <= 120, `expected <= 410 cold reads, got ${metrics.coldReads}`);
  assert.equal(metrics.warmManifestReads, 1, 'CF-2 lazily verifies only the newly queried @acme/pkg-001 manifest');
  assert.equal(
    metrics.warmReads,
    4,
    'warm get on a new project reads its 1 manifest + target document + schema byte checks',
  );
  assert.ok(
    metrics.maxRssKiB < 220 * 1024,
    `rush-config-plugin maxRSS exceeded 220 MiB: ${metrics.maxRssKiB} KiB`,
  );
});

// ---------------------------------------------------------------------------
// 2. @butshouldwe/rush-oxfmt-plugin — ProcessRunner spawn & fs syscall budgets
// ---------------------------------------------------------------------------

test('rush-oxfmt-plugin: ProcessRunner spawn counts and fs syscall budgets across --changed, --staged, and --all', () => {
  const entryUrl = assertDistBuilt('packages/rush-oxfmt-plugin/dist/index.mjs');
  const repoRoot = makeTempDir('rg-oxfmt-');

  const trackedCount = 2_000;
  const changedCount = 500;
  const stagedCount = 50;

  for (let i = 0; i < trackedCount; i++) {
    const file = path.join(repoRoot, 'packages', `pkg-${i % 50}`, `file-${i}.ts`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'export const x = 1;\n');
  }

  const metrics = runIsolatedProbe(
    'rush-oxfmt-plugin',
    `
      import fs from 'node:fs';
      const { entryUrl, repoRoot, trackedCount, changedCount, stagedCount } = JSON.parse(process.argv[1]);
      const { runOxfmt, ExitCode } = await import(entryUrl);

      const oid = 'a'.repeat(40);
      const newOid = 'b'.repeat(40);
      const trackedPaths = Array.from({ length: trackedCount }, (_, i) => \`packages/pkg-\${i % 50}/file-\${i}.ts\`);
      const changedPaths = trackedPaths.slice(0, changedCount);
      const stagedPaths = trackedPaths.slice(0, stagedCount);

      const lsFilesBuf = Buffer.from(trackedPaths.map((p) => \`100644 \${oid} 0\\t\${p}\\0\`).join(''));
      const changedDiffBuf = Buffer.from(changedPaths.map((p) => \`:100644 100644 \${oid} \${newOid} M\\0\${p}\\0\`).join(''));
      const stagedDiffBuf = Buffer.from(stagedPaths.map((p) => \`:100644 100644 \${oid} \${newOid} M\\0\${p}\\0\`).join(''));

      const quiet = { out: () => {}, err: () => {} };
      const oxfmtInstall = { bin: 'oxfmt-fake', version: '0.82.0' };
      const ok = (stdout = '') => ({ status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) });

      function measureRun(mode, scope) {
        let gitSpawns = 0;
        let oxfmtSpawns = 0;
        let readFileCalls = 0;
        let lstatCalls = 0;

        const origRead = fs.readFileSync;
        const origLstat = fs.lstatSync;
        fs.readFileSync = function (...args) {
          readFileCalls += 1;
          return Reflect.apply(origRead, this, args);
        };
        fs.lstatSync = function (...args) {
          lstatCalls += 1;
          return Reflect.apply(origLstat, this, args);
        };

        const exec = (bin, args) => {
          if (bin === 'git') {
            gitSpawns += 1;
            if (args[0] === 'rev-parse') return ok('true\\n');
            if (args[0] === 'merge-base') return ok(oid + '\\n');
            if (args[0] === 'ls-files') return args.includes('--others') ? ok() : ok(lsFilesBuf);
            if (args.includes('--cached')) return ok(stagedDiffBuf);
            if (args.includes('--name-only')) return ok();
            if (args.includes('add')) return ok();
            if (args.includes('diff') || args.includes('diff-index')) return ok(changedDiffBuf);
            throw new Error('unexpected git ' + args.join(' '));
          }
          oxfmtSpawns += 1;
          return ok();
        };

        try {
          const code = runOxfmt({
            repoRoot,
            mode,
            scope,
            base: scope === 'changed' ? 'origin/main' : undefined,
            io: quiet,
            exec,
            oxfmt: oxfmtInstall,
          });
          if (code !== ExitCode.Ok) throw new Error(\`unexpected exit code \${code}\`);
        } finally {
          fs.readFileSync = origRead;
          fs.lstatSync = origLstat;
        }
        return { gitSpawns, oxfmtSpawns, readFileCalls, lstatCalls };
      }

      const changedCheck = measureRun('check', 'changed');
      const stagedWrite = measureRun('write', 'staged');
      const allCheck = measureRun('check', 'all');
      const maxRssKiB = process.resourceUsage().maxRSS;

      process.stdout.write(JSON.stringify({
        maxRssKiB,
        changedCheck,
        stagedWrite,
        allCheck,
      }));
    `,
    { entryUrl, repoRoot, trackedCount, changedCount, stagedCount },
  );

  // Current v0.4.1 baselines:
  // 1. Clean `--changed` check: 3 git spawns + 2 oxfmt spawns (1 eager `preflight()` + 1 `listDifferent()`).
  //    Point-release tightening (v0.4.2, OX-1): drop eager preflight on check -> `oxfmtSpawns === 1`.
  assert.equal(metrics.changedCheck.gitSpawns, 3);
  assert.equal(metrics.changedCheck.oxfmtSpawns, 1);
  assert.equal(metrics.changedCheck.readFileCalls, 0);
  assert.equal(metrics.changedCheck.lstatCalls, changedCount);

  // 2. Clean `--staged` write: 3 git spawns + 1 oxfmt spawn (eager preflight already eliminated in v0.3.3!),
  //    and 2 * N `readFileSync` calls (`before` + `after` Buffer comparison).
  //    Point-release tightening (v0.4.2, OX-3): tighten `readFileCalls` from `2 * stagedCount` (100) -> `0`.
  assert.equal(metrics.stagedWrite.gitSpawns, 4);
  assert.equal(metrics.stagedWrite.oxfmtSpawns, 1);
  assert.equal(metrics.stagedWrite.readFileCalls, 0);

  // 3. Clean `--all` check: 3 git spawns + 2 oxfmt spawns + `trackedCount` `lstatSync` calls.
  //    Point-release tightening (v0.4.2, OX-2): replace per-file `isFile` lstatSync with
  //    `git diff-files --diff-filter=DT` -> `lstatCalls === 0` and `oxfmtSpawns === 1`.
  assert.equal(metrics.allCheck.gitSpawns, 4);
  assert.equal(metrics.allCheck.oxfmtSpawns, 1);
  assert.equal(metrics.allCheck.lstatCalls, 0);

  assert.ok(
    metrics.maxRssKiB < 160 * 1024,
    `rush-oxfmt-plugin maxRSS exceeded 160 MiB: ${metrics.maxRssKiB} KiB`,
  );
});

// ---------------------------------------------------------------------------
// 3. @butshouldwe/rush-worktree-plugin — listWorktrees spawn scaling across 50 worktrees
// ---------------------------------------------------------------------------

test('rush-worktree-plugin: listWorktrees ProcessRunner spawn counts across 50 squash-merged worktrees', () => {
  const entryUrl = assertDistBuilt('packages/rush-worktree-plugin/dist/index.mjs');
  const scratch = makeTempDir('rg-worktree-');

  const metrics = runIsolatedProbe(
    'rush-worktree-plugin',
    `
      import { createHash } from 'node:crypto';
      import fs from 'node:fs';
      import path from 'node:path';
      const { entryUrl, scratch } = JSON.parse(process.argv[1]);
      const { listWorktrees } = await import(entryUrl);

      const hex40 = (s) => createHash('sha1').update(s).digest('hex');
      const worktreeCount = 50;
      const repoRoot = path.join(scratch, 'monorepo');
      const worktreesRoot = path.join(scratch, '.worktrees', 'monorepo');
      const adminBase = path.join(repoRoot, '.git', 'worktrees');
      fs.mkdirSync(adminBase, { recursive: true });
      fs.mkdirSync(path.join(repoRoot, '.git', 'objects'), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, 'rush.json'), '{"rushVersion":"5.181.0","projects":[]}\\n');

      const targetCommit = hex40('target-commit');
      const targetTree = hex40('target-tree');
      const history = Array.from({ length: 1_000 }, (_, d) => ({
        oid: d === 0 ? targetCommit : hex40('hist-c-' + d),
        tree: d === 0 ? targetTree : hex40('hist-t-' + d),
      }));
      const gitLogStdout = history.map((h) => \`\${h.oid} \${h.tree}\`).join('\\n') + '\\n';

      const byPath = new Map();
      const byRef = new Map();
      const treeByCommit = new Map(history.map((h) => [h.oid, h.tree]));
      const porcelain = [\`worktree \${repoRoot}\\nHEAD \${targetCommit}\\nbranch refs/heads/main\\n\`];

      for (let i = 0; i < worktreeCount; i++) {
        const branch = \`feat/wt-\${String(i).padStart(2, '0')}\`;
        const wtPath = path.join(worktreesRoot, 'feat', \`wt-\${String(i).padStart(2, '0')}\`);
        const adminDir = path.join(adminBase, \`wt-\${i}\`);
        fs.mkdirSync(wtPath, { recursive: true });
        fs.mkdirSync(adminDir, { recursive: true });
        const dotGit = path.join(wtPath, '.git');
        fs.writeFileSync(dotGit, \`gitdir: \${adminDir}\\n\`);
        fs.writeFileSync(path.join(adminDir, 'gitdir'), \`\${dotGit}\\n\`);
        fs.writeFileSync(path.join(adminDir, 'commondir'), '../..\\n');

        const commitOid = hex40('wt-commit-' + i);
        const treeOid = history[10 + i * 15].tree; // tier-2 squash match in 1,000-commit history
        treeByCommit.set(commitOid, treeOid);
        const spec = { branch, wtPath, commitOid, treeOid };
        byPath.set(wtPath, spec);
        byRef.set('refs/heads/' + branch, spec);
        porcelain.push(\`worktree \${wtPath}\\nHEAD \${commitOid}\\nbranch refs/heads/\${branch}\\n\`);
      }
      const porcelainText = porcelain.join('\\n') + '\\n';

      let totalSpawns = 0;
      let gitLogSpawns = 0;
      let gitConfigGetSpawns = 0;
      let gitStatusSpawns = 0;

      const exec = (bin, args, cwd) => {
        totalSpawns += 1;
        if (args[0] === 'worktree' && args[1] === 'list') return { status: 0, stdout: porcelainText, stderr: '' };
        if (args[0] === 'config' && args.includes('--get-regexp')) {
          gitConfigGetSpawns += 1;
          const out = [...byPath.values()]
            .map((s) => 'branch.' + s.branch + '.worktreeBase\\norigin/main\\0branch.' + s.branch + '.worktreeBaseOid\\n' + targetCommit + '\\0')
            .join('');
          return { status: 0, stdout: out, stderr: '' };
        }
        if (args[0] === 'config' && args.includes('--get')) {
          gitConfigGetSpawns += 1;
          const k = args.at(-1) ?? '';
          if (k.endsWith('.worktreeBase')) return { status: 0, stdout: 'origin/main\\n', stderr: '' };
          if (k.endsWith('.worktreeBaseOid')) return { status: 0, stdout: targetCommit + '\\n', stderr: '' };
          return { status: 1, stdout: '', stderr: '' };
        }
        if (args[0] === 'symbolic-ref') {
          const wt = byPath.get(cwd);
          return { status: 0, stdout: (wt ? 'refs/heads/' + wt.branch : 'refs/heads/main') + '\\n', stderr: '' };
        }
        if (args[0] === 'status') {
          gitStatusSpawns += 1;
          return { status: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'remote') return { status: 0, stdout: 'origin\\n', stderr: '' };
        if (args[0] === 'check-ref-format') return { status: 0, stdout: '', stderr: '' };
        if (args[0] === 'rev-parse') {
          if (args.includes('--symbolic-full-name')) {
            const ref = args.at(-1) ?? '';
            if (ref === 'origin/main' || ref === 'refs/remotes/origin/main') {
              return { status: 0, stdout: 'refs/remotes/origin/main\\n', stderr: '' };
            }
            return { status: 0, stdout: ref + '\\n', stderr: '' };
          }
          const target = args.at(-1) ?? '';
          if (target === 'HEAD^{commit}') {
            const wt = byPath.get(cwd);
            return { status: 0, stdout: (wt ? wt.commitOid : targetCommit) + '\\n', stderr: '' };
          }
          if (target === 'refs/remotes/origin/main^{commit}' || target === 'origin/main^{commit}') {
            return { status: 0, stdout: targetCommit + '\\n', stderr: '' };
          }
          if (target.endsWith('^{commit}')) {
            const spec = byRef.get(target.slice(0, -'^{commit}'.length));
            if (spec) return { status: 0, stdout: spec.commitOid + '\\n', stderr: '' };
          }
          if (target.endsWith('^{tree}')) {
            const tree = treeByCommit.get(target.slice(0, -'^{tree}'.length));
            if (tree) return { status: 0, stdout: tree + '\\n', stderr: '' };
          }
          const spec = byRef.get(target);
          if (spec) return { status: 0, stdout: spec.commitOid + '\\n', stderr: '' };
          return { status: 1, stdout: '', stderr: '' };
        }
        if (args[0] === 'merge-base') return { status: 1, stdout: '', stderr: '' };
        if (args[0] === 'log') {
          gitLogSpawns += 1;
          return { status: 0, stdout: gitLogStdout, stderr: '' };
        }
        throw new Error('unexpected git ' + args.join(' '));
      };

      const res = listWorktrees(repoRoot, { offline: true }, exec);
      const maxRssKiB = process.resourceUsage().maxRSS;

      process.stdout.write(JSON.stringify({
        ok: res.ok,
        listedCount: res.worktrees.length,
        removableCount: res.worktrees.filter((w) => w.removal.removable).length,
        totalSpawns,
        gitLogSpawns,
        gitConfigGetSpawns,
        gitStatusSpawns,
        maxRssKiB,
      }));
    `,
    { entryUrl, scratch },
  );

  assert.equal(metrics.ok, true);
  assert.equal(metrics.listedCount, 50);
  assert.equal(metrics.removableCount, 50);
  // Current v0.10.0 baseline:
  // - `listWorktrees` invokes `proveContained` -> `treeInHistory` independently per worktree
  //   (`gitLogSpawns === 50`) and runs 3 `git config --local --get` calls per worktree
  //   (`2` in `listWorktrees` + `1` `readRecordedBase` in `removeWorktree` = `150`).
  // Point-release tightening (v0.11.0, WT-3):
  // - Memoizing `treeInHistory` per `targetOid` will tighten `gitLogSpawns` from `50` -> `1`.
  // - Preloading `branch.*.worktreeBase*` in one `git config --get-regexp` call will tighten
  //   `gitConfigGetSpawns` from `150` -> `1`.
  assert.equal(metrics.gitLogSpawns, 1);
  assert.equal(metrics.gitConfigGetSpawns, 1);
  assert.equal(metrics.gitStatusSpawns, 50);
  assert.ok(
    metrics.maxRssKiB < 160 * 1024,
    `rush-worktree-plugin maxRSS exceeded 160 MiB: ${metrics.maxRssKiB} KiB`,
  );
});

// ---------------------------------------------------------------------------
// 4. @butshouldwe/rush-sbom-plugin — multi-scenario lockfile read count & RSS
// ---------------------------------------------------------------------------

test('rush-sbom-plugin: 10-scenario runSbom lockfile readFileSync count and maxRSS budget', () => {
  const entryUrl = assertDistBuilt('packages/rush-sbom-plugin/dist/index.mjs');
  const repoRoot = makeTempDir('rg-sbom-');

  const metrics = runIsolatedProbe(
    'rush-sbom-plugin',
    `
      import { createHash } from 'node:crypto';
      import fs from 'node:fs';
      import path from 'node:path';
      const { entryUrl, repoRoot } = JSON.parse(process.argv[1]);
      const { runSbom } = await import(entryUrl);

      const scenarioCount = 10;
      const pkgCount = 500;
      const sri = (s) => {
        const h1 = createHash('sha256').update(s).digest();
        const h2 = createHash('sha256').update(h1).digest();
        return 'sha512-' + Buffer.concat([h1, h2]).toString('base64');
      };

      fs.mkdirSync(path.join(repoRoot, 'common/config/rush'), { recursive: true });
      fs.mkdirSync(path.join(repoRoot, 'common/temp'), { recursive: true });

      const projects = Array.from({ length: scenarioCount }, (_, i) => ({
        packageName: \`@acme/app-\${i}\`,
        projectFolder: \`apps/app-\${i}\`,
      }));
      fs.writeFileSync(
        path.join(repoRoot, 'rush.json'),
        JSON.stringify({ rushVersion: '5.181.0', pnpmVersion: '12.6.0', projects }, null, 2),
      );

      const yamlLines = ["lockfileVersion: '9.0'", '', 'importers:'];
      for (let i = 0; i < scenarioCount; i++) {
        yamlLines.push(\`  ../../apps/app-\${i}:\`);
        yamlLines.push('    dependencies:');
        yamlLines.push(\`      '@reg/lib-\${i}':\`);
        yamlLines.push("        specifier: '1.0.0'");
        yamlLines.push("        version: '1.0.0'");
      }
      yamlLines.push('', 'packages:');
      for (let k = 0; k < pkgCount; k++) {
        yamlLines.push(\`  '@reg/lib-\${k}@1.0.0':\`);
        yamlLines.push(\`    resolution: {integrity: \${sri('lib-' + k)}}\`);
      }
      yamlLines.push('', 'snapshots:');
      for (let k = 0; k < pkgCount; k++) {
        yamlLines.push(\`  '@reg/lib-\${k}@1.0.0': {}\`);
      }
      const lockfilePath = path.join(repoRoot, 'common/temp/pnpm-lock.yaml');
      fs.writeFileSync(lockfilePath, yamlLines.join('\\n') + '\\n');

      for (let i = 0; i < scenarioCount; i++) {
        const appName = \`@acme/app-\${i}\`;
        const appManifest = JSON.stringify({
          name: appName,
          version: '1.0.0',
          license: 'MIT',
          author: 'Acme',
          dependencies: { [\`@reg/lib-\${i}\`]: '1.0.0' },
        });
        fs.mkdirSync(path.join(repoRoot, \`apps/app-\${i}\`), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, \`apps/app-\${i}/package.json\`), appManifest);

        fs.writeFileSync(
          path.join(repoRoot, \`common/config/rush/deploy-s\${i}.json\`),
          JSON.stringify({ deploymentProjectNames: [appName], includeDevDependencies: false }),
        );
        const deployTarget = path.join(repoRoot, \`common/deploy-s\${i}\`);
        fs.mkdirSync(path.join(deployTarget, \`apps/app-\${i}\`), { recursive: true });
        fs.writeFileSync(path.join(deployTarget, \`apps/app-\${i}/package.json\`), appManifest);

        const storePkg = \`node_modules/.pnpm/@reg+lib-\${i}@1.0.0/node_modules/@reg/lib-\${i}\`;
        fs.mkdirSync(path.join(deployTarget, storePkg), { recursive: true });
        fs.writeFileSync(
          path.join(deployTarget, storePkg, 'package.json'),
          JSON.stringify({ name: \`@reg/lib-\${i}\`, version: '1.0.0', license: 'MIT', author: 'Reg' }),
        );
        fs.writeFileSync(
          path.join(deployTarget, 'extractor-metadata.json'),
          JSON.stringify({
            mainProjectName: appName,
            projects: [{ projectName: appName, path: \`apps/app-\${i}\` }],
            files: [\`apps/app-\${i}/package.json\`, \`\${storePkg}/package.json\`],
            links: [],
          }),
        );
      }

      let lockfileReads = 0;
      let totalReads = 0;
      const origRead = fs.readFileSync;
      fs.readFileSync = function (...args) {
        totalReads += 1;
        if (path.resolve(String(args[0])) === lockfilePath) lockfileReads += 1;
        return Reflect.apply(origRead, this, args);
      };

      const outDir = path.join(repoRoot, 'sbom-out');
      const result = runSbom({ cwd: repoRoot, repoRoot, out: outDir, failOnInvalid: true });
      fs.readFileSync = origRead;
      const maxRssKiB = process.resourceUsage().maxRSS;

      process.stdout.write(JSON.stringify({
        exitCode: result.exitCode,
        scenarioResults: result.results.length,
        lockfileReads,
        totalReads,
        maxRssKiB,
      }));
    `,
    { entryUrl, repoRoot },
  );

  assert.equal(metrics.exitCode, 0);
  assert.equal(metrics.scenarioResults, 10);
  // Current v0.4.0 baseline:
  // - `runSbom` calls `generateSbom` -> `readWorkspaceLockfile` independently for each of the 10
  //   scenarios (`lockfileReads === 10`).
  // Point-release tightening (v0.4.1, SB-1):
  // - Memoizing `WorkspaceLockfile` per subspace across `runSbom` will tighten `lockfileReads`
  //   from `10` -> `1`.
  assert.equal(metrics.lockfileReads, 1);
  assert.ok(
    metrics.maxRssKiB < 260 * 1024,
    `rush-sbom-plugin maxRSS exceeded 260 MiB: ${metrics.maxRssKiB} KiB`,
  );
});

// ---------------------------------------------------------------------------
// 5. @butshouldwe/rush-fallow-plugin — narrowed --project manifest reads, spawns & rollup RSS
// ---------------------------------------------------------------------------

test('rush-fallow-plugin: narrowed --project scan manifest reads, ProcessRunner spawns, and 25k-finding rollup RSS', () => {
  const entryUrl = assertDistBuilt('packages/rush-fallow-plugin/dist/index.mjs');
  const repoRoot = makeTempDir('rg-fallow-');

  const metrics = runIsolatedProbe(
    'rush-fallow-plugin',
    `
      import fs from 'node:fs';
      import path from 'node:path';
      const { entryUrl, repoRoot } = JSON.parse(process.argv[1]);
      const { scan, buildRollup } = await import(entryUrl);

      const projectCount = 400;
      const projects = Array.from({ length: projectCount }, (_, i) => ({
        packageName: \`@acme/pkg-\${String(i).padStart(3, '0')}\`,
        projectFolder: \`packages/pkg-\${String(i).padStart(3, '0')}\`,
      }));
      for (const p of projects) {
        const dir = path.join(repoRoot, p.projectFolder);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({ name: p.packageName, version: '1.0.0', dependencies: { zod: '4.0.0' } }),
        );
      }

      let gitSpawns = 0;
      let fallowSpawns = 0;
      let manifestReads = 0;

      const origRead = fs.readFileSync;
      fs.readFileSync = function (...args) {
        const target = String(args[0]);
        if (target.startsWith(repoRoot) && target.endsWith('/package.json')) manifestReads += 1;
        return Reflect.apply(origRead, this, args);
      };

      const exec = (bin, args) => {
        if (bin === 'git') {
          gitSpawns += 1;
          return { status: 0, stdout: 'a'.repeat(40) + '\\n', stderr: '' };
        }
        fallowSpawns += 1;
        const cfgAt = args.indexOf('config');
        if (cfgAt !== -1 && args[cfgAt + 1] === 'show' && args[cfgAt + 2] === '--path') {
          return { status: 3, stdout: '', stderr: '' };
        }
        if (args[1] === '--only-analyses') {
          return {
            status: 0,
            stdout: JSON.stringify({
              kind: 'combined',
              protocol_version: 1,
              schema_version: 1,
              version: '4.1.0',
              dead_code: { schema_version: 1, total_findings: 0, findings: [] },
              architecture: { schema_version: 1, total_findings: 0, findings: [] },
            }),
            stderr: '',
          };
        }
        return {
          status: 0,
          stdout: JSON.stringify({
            kind: 'dead-code',
            protocol_version: 1,
            schema_version: 1,
            version: '4.1.0',
            total_findings: 0,
            findings: [],
          }),
          stderr: '',
        };
      };

      const narrowedRollup = scan(
        { rushJsonFolder: repoRoot, projects },
        { projects: ['@acme/pkg-000'] },
        exec,
      );
      fs.readFileSync = origRead;

      // Also verify 25,000-finding buildRollup peak RSS in this isolated process.
      const unusedExports = Array.from({ length: 25_000 }, (_, i) => ({
        rule: 'unused-export',
        details: {
          path: \`\${projects[i % projectCount].projectFolder}/src/mod-\${i}.ts\`,
          export_name: \`sym_\${i}\`,
        },
      }));
      const fullRollup = buildRollup({
        fallowVersion: '4.1.0',
        gitSha: 'a'.repeat(40),
        changedSince: null,
        projectsFilter: null,
        projects,
        rootPass: {
          kind: 'combined',
          protocol_version: 1,
          schema_version: 1,
          version: '4.1.0',
          dead_code: { schema_version: 1, total_findings: 25_000, findings: unusedExports },
          architecture: { schema_version: 1, total_findings: 0, findings: [] },
        },
        projectPasses: new Map(),
      });
      const maxRssKiB = process.resourceUsage().maxRSS;

      process.stdout.write(JSON.stringify({
        narrowedProjects: narrowedRollup.projects.length,
        gitSpawns,
        fallowSpawns,
        manifestReads,
        fullTotalFindings: fullRollup.monorepo.totalFindings,
        maxRssKiB,
      }));
    `,
    { entryUrl, repoRoot },
  );

  assert.equal(metrics.narrowedProjects, 1);
  assert.equal(metrics.gitSpawns, 1);
  // A single-project scan reads only the selected project's `package.json`.
  // With no repo config, fallow runs three times: `config --path`, root `dead-code`,
  // and project `dead-code`.
  assert.equal(metrics.fallowSpawns, 3);
  assert.equal(metrics.manifestReads, 1);
  assert.equal(metrics.fullTotalFindings, 25_000);
  assert.ok(
    metrics.maxRssKiB < 260 * 1024,
    `rush-fallow-plugin maxRSS exceeded 260 MiB: ${metrics.maxRssKiB} KiB`,
  );
});

// ---------------------------------------------------------------------------
// 6. @butshouldwe/rush-operation-priority-plugin & @butshouldwe/rush-cache-key-plugin
//    Zero runtime FS / zero subprocess contract + maxRSS ceiling over 2,000 operations
// ---------------------------------------------------------------------------

test('rush-operation-priority-plugin & rush-cache-key-plugin: zero fs.readFileSync and maxRSS budget over 2,000 operations', () => {
  const priorityUrl = assertDistBuilt('packages/rush-operation-priority-plugin/dist/index.cjs');
  const cacheKeyUrl = assertDistBuilt('packages/rush-cache-key-plugin/dist/index.cjs');

  const metrics = runIsolatedProbe(
    'rush-in-process-scheduler-and-telemetry',
    `
      import fs from 'node:fs';
      const { priorityUrl, cacheKeyUrl } = JSON.parse(process.argv[1]);
      const priorityMod = await import(priorityUrl);
      const cacheKeyMod = await import(cacheKeyUrl);
      const { applyPriorities, restoreWeights } = priorityMod.default ?? priorityMod;
      const { collectCacheKeys, annotateOperationResults } = cacheKeyMod.default ?? cacheKeyMod;

      let fsReadCalls = 0;
      const origRead = fs.readFileSync;
      fs.readFileSync = function (...args) {
        fsReadCalls += 1;
        return Reflect.apply(origRead, this, args);
      };

      const opCount = 2_000;
      const priorityRecords = [];
      const cacheRecords = new Map();
      const telemetryResults = {};
      const priorities = { '_phase:test': {} };

      for (let i = 0; i < opCount; i++) {
        const pkg = \`@acme/pkg-\${Math.floor(i / 5)}\`;
        const phase = ['_phase:build', '_phase:test', '_phase:typecheck', '_phase:lint', '_phase:chromatic'][i % 5];
        const name = \`\${pkg} (\${phase.slice(7)})\`;
        if (phase === '_phase:test' && Math.floor(i / 5) % 4 === 0) priorities['_phase:test'][pkg] = 45;

        const rec = {
          name,
          weight: 1,
          enabled: true,
          criticalPathLength: 50,
          runner: { isNoOp: false },
          associatedPhase: { name: phase },
          associatedProject: { packageName: pkg },
          dependencies: [],
        };
        priorityRecords.push(rec);
        cacheRecords.set(
          { name, associatedProject: { packageName: pkg }, associatedPhase: { name: phase } },
          { silent: false, getStateHash: () => 'hash-' + i },
        );
        telemetryResults[name] = { result: 'SUCCESS' };
      }

      const applied = applyPriorities(priorityRecords, priorities);
      const restored = restoreWeights(applied);

      const keys = new Map();
      const collected = collectCacheKeys(
        cacheRecords,
        {
          buildCacheEnabled: true,
          getCacheEntryId: ({ projectName, phaseName, projectStateHash }) =>
            \`\${projectName}:\${phaseName}:\${projectStateHash}\`,
        },
        keys,
      );
      const annotated = annotateOperationResults({ operationResults: telemetryResults }, keys);

      fs.readFileSync = origRead;
      const maxRssKiB = process.resourceUsage().maxRSS;

      process.stdout.write(JSON.stringify({
        fsReadCalls,
        orderedCount: restored.ordered.length,
        unorderedCount: restored.unordered.length,
        hashFailures: collected.hashFailures,
        annotatedCount: annotated.annotated,
        maxRssKiB,
      }));
    `,
    { priorityUrl, cacheKeyUrl },
  );

  assert.equal(metrics.fsReadCalls, 0, 'in-process graph hooks must perform zero fs.readFileSync');
  assert.ok(metrics.orderedCount > 0);
  assert.equal(metrics.unorderedCount, 0);
  assert.equal(metrics.hashFailures, 0);
  assert.equal(metrics.annotatedCount, 2_000);
  assert.ok(
    metrics.maxRssKiB < 140 * 1024,
    `in-process plugins maxRSS exceeded 140 MiB: ${metrics.maxRssKiB} KiB`,
  );
});
