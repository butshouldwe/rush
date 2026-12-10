#!/usr/bin/env node
/**
 * Worktree create and remove, timed per stage, one plugin build against
 * another on the same source checkout.
 *
 *   node harness/worktree-benchmark.mjs prepare-fixture <dir>
 *     Copies the testbed fixture into <dir> as its own git repository
 *     (plugin registration removed: the benchmark runs the plugin's own
 *     bin), then installs it, which also installs its Rush engine.
 *   node harness/worktree-benchmark.mjs prepare-synthetic <dir> [--projects N]
 *     Generates a Rush repository of N projects (default 40) that depend on
 *     file-heavy public packages and on each other, resolves it with
 *     `rush update` (network), commits the lockfile and installs it. It
 *     pins this repository's own Rush and pnpm, a second version pair next
 *     to the fixture's.
 *   node harness/worktree-benchmark.mjs run --source <dir>
 *       --arm <name>=<plugin dist folder> [--arm ...] [--runs N] [--out <file>]
 *     Each round creates a worktree with install and removes it again, once
 *     per arm. Arms alternate order every round, so drift in machine load
 *     falls on both. A remove whose files are still being deleted in the
 *     background is waited out before the next step, and that time is
 *     reported separately: it is off the command's critical path, but it
 *     still competes for the disk. Reports p50 and p90 per stage and the
 *     load average before and after every step.
 *
 * Every command runs with HOME in a scratch folder, so no ~/.claude.json
 * lock is taken; the npm cache, ~/.npmrc and Rush's global folder stay the
 * user's, so the npm bootstrap of the Rush engine costs what it costs in
 * daily use.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testbedRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = path.join(testbedRoot, 'fixture');
const repoRoot = path.resolve(testbedRoot, '..', '..');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function sh(bin, args, cwd, env = {}) {
  const result = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  return result;
}

function must(result, what) {
  if (result.status !== 0) {
    fail(
      `${what} failed (exit ${result.status})\n${result.stdout.slice(-3000)}\n${result.stderr.slice(-3000)}`,
    );
  }
  return result;
}

function git(cwd, ...args) {
  return must(
    sh('git', ['-c', 'user.email=bench@example.com', '-c', 'user.name=bench', ...args], cwd),
    `git ${args[0]}`,
  );
}

function rushIn(cwd, args) {
  return must(
    sh(
      process.execPath,
      [path.join(cwd, 'common', 'scripts', 'install-run-rush.js'), ...args],
      cwd,
    ),
    `rush ${args.join(' ')}`,
  );
}

/** Files, folders and links under `root`, links not followed. */
function countEntries(root) {
  let count = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      count += 1;
      if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
    }
  }
  return count;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function copyRushScripts(from, dir) {
  const scripts = path.join(dir, 'common', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  for (const name of [
    'install-run.js',
    'install-run-rush.js',
    'install-run-rushx.js',
    'install-run-rush-pnpm.js',
  ]) {
    fs.copyFileSync(path.join(from, 'common', 'scripts', name), path.join(scripts, name));
  }
}

function finishRepo(dir, update) {
  fs.writeFileSync(path.join(dir, '.gitignore'), 'common/temp/\nnode_modules/\n.rush/\n');
  git(dir, 'init', '-q', '-b', 'main');
  if (update) rushIn(dir, ['update']);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'benchmark source');
  rushIn(dir, ['install']);
  const installed = countEntries(path.join(dir, 'common', 'temp'));
  console.log(`${dir}: installed; common/temp holds ${installed} entries`);
}

function prepareFixture(dir) {
  if (fs.existsSync(dir)) fail(`${dir} exists`);
  fs.cpSync(fixtureRoot, dir, {
    recursive: true,
    // Install output only: node_modules, .rush, common/temp, common/deploy*.
    filter: (src) => {
      const rel = path.relative(fixtureRoot, src).split(path.sep).join('/');
      return !(
        /(^|\/)(node_modules|\.rush)(\/|$)/.test(rel) ||
        /^common\/(temp|deploy[^/]*)(\/|$)/.test(rel)
      );
    },
  });
  // The benchmark runs the plugin's bin, not `rush worktree-create`.
  fs.rmSync(path.join(dir, 'common', 'config', 'rush', 'rush-plugins.json'), { force: true });
  fs.rmSync(path.join(dir, 'common', 'config', 'rush-plugins'), { recursive: true, force: true });
  fs.rmSync(path.join(dir, 'common', 'autoinstallers'), { recursive: true, force: true });
  finishRepo(dir, false);
}

/** File-heavy public packages, the kind a front-end monorepo installs.
 * Their install scripts are denied (`globalAllowBuilds`): pnpm 11 and later
 * refuse to install while one is undecided, and none is needed here. */
const HEAVY = [
  'typescript',
  'webpack',
  '@babel/core',
  '@babel/preset-env',
  'eslint',
  'jest',
  'date-fns',
  'rxjs',
  'lodash',
  'lodash-es',
  'core-js',
  '@mui/material',
  '@emotion/react',
  '@emotion/styled',
  'react',
  'react-dom',
  'vite',
  'rollup',
  'prettier',
];

function prepareSynthetic(dir, projects) {
  if (fs.existsSync(dir)) fail(`${dir} exists`);
  const ownRushJson = fs.readFileSync(path.join(repoRoot, 'rush.json'), 'utf8');
  const version = (key) => new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`).exec(ownRushJson)[1];
  const names = Array.from({ length: projects }, (_, i) => `p${String(i).padStart(2, '0')}`);
  writeJson(path.join(dir, 'rush.json'), {
    rushVersion: version('rushVersion'),
    pnpmVersion: version('pnpmVersion'),
    nodeSupportedVersionRange: '>=22.0.0 <27.0.0',
    projects: names.map((name) => ({ packageName: name, projectFolder: `projects/${name}` })),
  });
  writeJson(path.join(dir, 'common', 'config', 'rush', 'pnpm-config.json'), {
    useWorkspaces: true,
    globalAllowBuilds: { 'core-js': false, '@parcel/watcher': false, esbuild: false },
  });
  copyRushScripts(repoRoot, dir);
  names.forEach((name, i) => {
    const dependencies = {};
    // Six heavy packages per project, rotating through the list.
    for (let k = 0; k < 6; k += 1) dependencies[HEAVY[(i * 5 + k) % HEAVY.length]] = '*';
    // and two workspace siblings, so the graph has depth
    for (const j of [i - 1, i - 7]) if (j >= 0) dependencies[names[j]] = 'workspace:*';
    writeJson(path.join(dir, 'projects', name, 'package.json'), {
      name,
      version: '1.0.0',
      private: true,
      dependencies,
    });
  });
  finishRepo(dir, true);
}

const STAGES = {
  create: ['git-worktree-add', 'share-store-and-cache', 'rush-install'],
  remove: ['removal-preflight', 'git-worktree-remove', 'branch-delete', 'state-prune'],
};

function percentile(values, p) {
  const sorted = values.toSorted((a, b) => a - b);
  if (sorted.length === 0) return Number.NaN;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

function load() {
  return Number(os.loadavg()[0].toFixed(1));
}

function secs(ms) {
  return `${(ms / 1000).toFixed(2)} s`;
}

function timed(fn) {
  const start = process.hrtime.bigint();
  const value = fn();
  return { ms: Number(process.hrtime.bigint() - start) / 1e6, value };
}

function runBenchmark(options) {
  const source = fs.realpathSync(options.source);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-bench-home-'));
  for (const name of ['.npmrc', '.npm']) {
    const real = path.join(os.homedir(), name);
    if (fs.existsSync(real)) fs.symlinkSync(real, path.join(home, name));
  }
  const env = {
    HOME: home,
    RUSH_GLOBAL_FOLDER: process.env.RUSH_GLOBAL_FOLDER ?? path.join(os.homedir(), '.rush'),
  };
  const recycler = path.join(source, '.git', 'rush-worktree-recycler');

  const step = (arm, verb, branch) => {
    const args = [path.join(arm.dist, 'cli.mjs'), verb, branch, '--from', source, '--json'];
    if (verb === 'create') args.push('--no-warm-claude');
    const loadBefore = load();
    const ran = timed(() => sh(process.execPath, args, source, env));
    const report = JSON.parse(must(ran.value, `${arm.name} ${verb}`).stdout);
    if (!report.ok) fail(`${arm.name} ${verb} reported failure:\n${ran.value.stdout}`);
    return {
      ms: ran.ms,
      stages: Object.fromEntries(report.stages.map((s) => [s.name, s.ms])),
      report,
      load: [loadBefore, load()],
    };
  };
  // A background delete still running would slow the next step down.
  const drainRecycler = () =>
    timed(() => {
      while (fs.existsSync(recycler) && fs.readdirSync(recycler).length > 0) {
        spawnSync('sleep', ['0.05']);
      }
    }).ms;
  const removeTimed = (arm, branch) => {
    const removed = step(arm, 'remove', branch);
    const recycled = removed.report.recycled !== undefined;
    const backgroundMs = drainRecycler();
    return { ...removed, recycled, backgroundMs: recycled ? backgroundMs : 0 };
  };

  const builder = options.arms[0];
  const samples = [];
  for (let round = 0; round < options.runs; round += 1) {
    const order = round % 2 === 0 ? options.arms : options.arms.toReversed();
    for (const arm of order) {
      // 1. The arm creates (with install) and removes its own worktree.
      const own = `bench-${arm.name}-${round}`;
      const created = step(arm, 'create', own);
      const ownTree = countEntries(created.report.worktreePath);
      const removedOwn = removeTimed(arm, own);
      // 2. The arm removes a worktree the first arm built, so every arm
      //    removes the same tree.
      const same = `bench-${arm.name}-${round}-same`;
      const built = step(builder, 'create', same);
      const sameTree = countEntries(built.report.worktreePath);
      drainRecycler();
      const removedSame = removeTimed(arm, same);

      const sample = {
        arm: arm.name,
        round,
        engine: created.report.engine?.kind ?? 'install-run-rush.js',
        create: { ms: created.ms, stages: created.stages, load: created.load },
        ownTree,
        removeOwn: removedOwn,
        sameTree,
        removeSame: removedSame,
      };
      delete sample.removeOwn.report;
      delete sample.removeSame.report;
      samples.push(sample);
      console.log(
        `${arm.name.padEnd(8)} round ${round}: create ${secs(created.ms)} (${sample.engine}) · ` +
          `remove own ${secs(removedOwn.ms)} (${ownTree} entries) · ` +
          `remove same ${secs(removedSame.ms)} (${sameTree} entries)` +
          `${removedSame.recycled ? `, +${secs(removedSame.backgroundMs)} in the background` : ''} · ` +
          `load ${created.load[0]} → ${removedSame.load[1]}`,
      );
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
  return {
    source,
    runs: options.runs,
    builder: builder.name,
    cpus: os.cpus().length,
    node: process.version,
    samples,
  };
}

function summarize(result) {
  const arms = [...new Set(result.samples.map((s) => s.arm))];
  const lines = [
    `| seconds, p50 / p90 | ${arms.join(' | ')} |`,
    `|---|${arms.map(() => '---').join('|')}|`,
  ];
  const metric = (label, pick) => {
    const cells = arms.map((arm) => {
      const values = result.samples
        .filter((s) => s.arm === arm)
        .map(pick)
        .filter((v) => v !== undefined);
      return `${(percentile(values, 50) / 1000).toFixed(2)} / ${(percentile(values, 90) / 1000).toFixed(2)}`;
    });
    lines.push(`| ${label} | ${cells.join(' | ')} |`);
  };
  metric('create, total', (s) => s.create.ms);
  for (const stage of STAGES.create) metric(`  ${stage}`, (s) => s.create.stages[stage]);
  metric('remove its own worktree, total', (s) => s.removeOwn.ms);
  metric('remove the same worktree, total', (s) => s.removeSame.ms);
  for (const stage of STAGES.remove) metric(`  ${stage}`, (s) => s.removeSame.stages[stage]);
  metric('  then deleted in the background', (s) => s.removeSame.backgroundMs);
  const loads = result.samples.flatMap((s) => [s.create.load[0], s.removeSame.load[1]]);
  lines.push('');
  lines.push(
    `n = ${result.runs} per arm, arms alternating · same worktree built by ${result.builder} · ` +
      `${result.cpus} CPUs · Node ${result.node} · 1-min load ${Math.min(...loads)}–${Math.max(...loads)}`,
  );
  for (const arm of arms) {
    const own = result.samples.filter((s) => s.arm === arm);
    const median = (pick) => Math.round(percentile(own.map(pick), 50));
    lines.push(
      `${arm}: engine ${[...new Set(own.map((s) => s.engine))].join(', ')} · ` +
        `own worktree ${median((s) => s.ownTree)} entries · same worktree ${median((s) => s.sameTree)} entries`,
    );
  }
  return lines.join('\n');
}

function parseRunArgs(argv) {
  const options = { arms: [], runs: 5 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--source') options.source = value;
    else if (flag === '--runs') options.runs = Number(value);
    else if (flag === '--out') options.out = value;
    else if (flag === '--arm') {
      const at = value.indexOf('=');
      if (at <= 0) fail(`--arm takes <name>=<dist folder>, got ${value}`);
      options.arms.push({ name: value.slice(0, at), dist: path.resolve(value.slice(at + 1)) });
    } else fail(`unknown flag ${flag}`);
    i += 1;
  }
  if (!options.source || options.arms.length === 0 || !(options.runs >= 1)) {
    fail('run needs --source <dir> and at least one --arm <name>=<dist folder>');
  }
  return options;
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'prepare-fixture' && rest[0]) {
  prepareFixture(path.resolve(rest[0]));
} else if (command === 'prepare-synthetic' && rest[0]) {
  const at = rest.indexOf('--projects');
  prepareSynthetic(path.resolve(rest[0]), at === -1 ? 40 : Number(rest[at + 1]));
} else if (command === 'run') {
  const options = parseRunArgs(rest);
  const result = runBenchmark(options);
  if (options.out) writeJson(path.resolve(options.out), result);
  console.log(`\n${summarize(result)}`);
} else {
  fail(
    'usage: worktree-benchmark.mjs prepare-fixture <dir> | prepare-synthetic <dir> [--projects N] | run --source <dir> --arm <name>=<dist> ... [--runs N] [--out <file>]',
  );
}
