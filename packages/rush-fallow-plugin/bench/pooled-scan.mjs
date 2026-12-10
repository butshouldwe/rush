// Serial vs pooled scan on a generated Rush repo.
//
//   rushx build && node bench/pooled-scan.mjs [--projects 353] [--runs 3] [--concurrency N]
//
// The repo has N depth-2 projects (projects/p<i>), no root package.json and
// no installs. Each project imports the previous one and `ms`, declares one
// unused dependency, and has one extra export. Runs alternate serial and
// pooled so both see the same machine load. Every pair of runs is checked for
// byte-identical reports (generatedAt pinned), and the script exits 1 if any
// differ. It prints the host, the load average before and after, and the
// median of each path.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { findRushRepo, fallowVersion, scan, scanPooled, writeReports } = await import(
  path.join(here, '..', 'dist', 'index.mjs')
);

const { values } = parseArgs({
  options: {
    projects: { type: 'string', default: '353' },
    runs: { type: 'string', default: '3' },
    concurrency: { type: 'string' },
  },
});
const projectCount = Number(values.projects);
const runs = Number(values.runs);
const concurrency = values.concurrency ? Number(values.concurrency) : os.availableParallelism();

function git(cwd, args) {
  const result = spawnSync(
    'git',
    ['-c', 'user.email=t@t', '-c', 'user.name=bench', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
}

function generate(dir, n) {
  const projects = [];
  for (let i = 0; i < n; i++) {
    const folder = path.join(dir, 'projects', `p${i}`);
    fs.mkdirSync(path.join(folder, 'src'), { recursive: true });
    const dependencies = { ms: '2.1.3', 'left-pad': '1.3.0' };
    if (i > 0) dependencies[`p${i - 1}`] = 'workspace:*';
    fs.writeFileSync(
      path.join(folder, 'package.json'),
      JSON.stringify(
        {
          name: `p${i}`,
          version: '1.0.0',
          private: true,
          type: 'module',
          main: 'src/index.js',
          dependencies,
        },
        null,
        2,
      ),
    );
    const previous = i > 0 ? `import { used${i - 1} } from 'p${i - 1}';\n` : '';
    const call = i > 0 ? `  used${i - 1}();\n` : '';
    fs.writeFileSync(
      path.join(folder, 'src', 'index.js'),
      `${previous}import ms from 'ms';\nexport function used${i}() {\n${call}  return ms('1s');\n}\n` +
        `export function extra${i}() {\n  return ${i};\n}\n`,
    );
    projects.push({ packageName: `p${i}`, projectFolder: `projects/p${i}` });
  }
  fs.writeFileSync(
    path.join(dir, 'rush.json'),
    JSON.stringify({ rushVersion: '5.177.2', pnpmVersion: '11.11.0', projects }, null, 2),
  );
  git(dir, ['init', '-q']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'bench']);
}

function reportBytes(rollup) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fallow-bench-out-'));
  try {
    writeReports(rollup, out, { explicitOut: true });
    const files = new Map();
    for (const entry of fs.readdirSync(out, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) {
        const file = path.join(entry.parentPath, entry.name);
        files.set(path.relative(out, file), fs.readFileSync(file));
      }
    }
    return files;
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

function identical(a, b) {
  if (a.size !== b.size) return false;
  for (const [file, bytes] of a) if (!b.get(file)?.equals(bytes)) return false;
  return true;
}

const median = (xs) => xs.toSorted((x, y) => x - y)[Math.floor(xs.length / 2)];
const load = () =>
  os
    .loadavg()
    .map((x) => x.toFixed(2))
    .join(' ');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fallow-bench-repo-'));
try {
  generate(dir, projectCount);
  const repo = findRushRepo(dir);
  console.log(
    `host: ${os.platform()} ${os.arch()}, ${os.cpus().length} cores (${os.cpus()[0]?.model ?? '?'}), ` +
      `node ${process.version}, fallow ${fallowVersion()}`,
  );
  console.log(`repo: ${projectCount} projects; pool: ${concurrency}; runs: ${runs}`);
  console.log(`load average (1/5/15 min) before: ${load()}`);
  const serialSeconds = [];
  const pooledSeconds = [];
  let mismatches = 0;
  for (let run = 1; run <= runs; run++) {
    let started = performance.now();
    const serial = scan(repo, {});
    serialSeconds.push((performance.now() - started) / 1000);
    started = performance.now();
    // eslint-disable-next-line no-await-in-loop -- runs are sequential by design: they must not share the CPU.
    const pooled = await scanPooled(repo, {}, { concurrency });
    pooledSeconds.push((performance.now() - started) / 1000);
    pooled.generatedAt = serial.generatedAt;
    const same = identical(reportBytes(serial), reportBytes(pooled));
    if (!same) mismatches += 1;
    console.log(
      `run ${run}: serial ${serialSeconds.at(-1).toFixed(2)} s, pooled ${pooledSeconds.at(-1).toFixed(2)} s, ` +
        `${serial.monorepo.totalFindings} findings, reports ${same ? 'identical' : 'DIFFER'}`,
    );
  }
  console.log(`load average (1/5/15 min) after: ${load()}`);
  const s = median(serialSeconds);
  const p = median(pooledSeconds);
  console.log(
    `median: serial ${s.toFixed(2)} s, pooled ${p.toFixed(2)} s, ${(s / p).toFixed(1)}x faster`,
  );
  if (mismatches > 0) {
    console.error(`${mismatches} run(s) produced different reports`);
    process.exitCode = 1;
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
