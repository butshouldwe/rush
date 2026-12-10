#!/usr/bin/env node
// Times validate, preview and apply through the built CLI against a generated Rush workspace.
//
//   node bench/workspace-bench.mjs [--projects 350] [--domains 2] [--runs 5] [--warmup 1]
//                                  [--cli dist/cli.js] [--keep]
//
// The workspace has `--projects` projects, each with one document per domain that extends a
// project-local base, so every evaluation reads an inheritance chain. Each operation is a fresh
// process, as it is under Rush: the numbers include Node start-up and module loading. Pass
// `--cli` to time another build (for example a build of the previous release) on the same
// workspace shape; a slow build can use `--runs 1 --warmup 0`. Results are wall-clock medians; the load average is printed beside them
// because a busy machine inflates every number.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values: options } = parseArgs({
  options: {
    projects: { type: 'string', default: '350' },
    domains: { type: 'string', default: '2' },
    runs: { type: 'string', default: '5' },
    warmup: { type: 'string', default: '1' },
    cli: { type: 'string', default: path.resolve(import.meta.dirname, '../dist/cli.js') },
    keep: { type: 'boolean', default: false },
  },
});
const projects = Number(options.projects);
const domains = Number(options.domains);
const runs = Number(options.runs);
const warmup = Number(options.warmup);
const cli = path.resolve(options.cli);
for (const [name, value] of Object.entries({ projects, domains, runs }))
  if (!Number.isInteger(value) || value < 1)
    throw new Error(`--${name} must be a positive integer`);
if (!Number.isInteger(warmup) || warmup < 0) throw new Error('--warmup must be a whole number');
if (!fs.existsSync(cli)) throw new Error(`No CLI at ${cli}; build the package first`);

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'config-rush-bench-')));
const put = (file, value) => {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
};

const properties = {
  channel: { type: ['string', 'null'] },
  addons: { type: 'array', items: { type: 'string' } },
  options: { type: 'object', additionalProperties: true },
};
put('schemas/fragment.json', { type: 'object', properties, additionalProperties: false });
put('schemas/effective.json', {
  type: 'object',
  properties,
  required: ['channel'],
  additionalProperties: false,
});
const entries = Array.from({ length: projects }, (_, i) => ({
  packageName: `@bench/p${i}`,
  projectFolder: `apps/p${i}`,
}));
put('rush.json', { rushVersion: '5.166.0', pnpmVersion: '10.24.0', projects: entries });
put('common/config/rush-plugins/rush-config-plugin.json', {
  formatVersion: 1,
  domains: Array.from({ length: domains }, (_, d) => ({
    name: `tool${d}`,
    projectFile: `config/tool${d}.json`,
    versions: {
      '1.0.0': { schema: 'schemas/effective.json', fragmentSchema: 'schemas/fragment.json' },
    },
  })),
});
const document = (domain, values, extra = {}) => ({
  formatVersion: 1,
  domain,
  contractVersion: '1.0.0',
  values,
  ...extra,
});
for (const { packageName, projectFolder } of entries) {
  put(`${projectFolder}/package.json`, { name: packageName, version: '1.0.0' });
  for (let d = 0; d < domains; d++) {
    const domain = `tool${d}`;
    put(`${projectFolder}/config/base${d}.json`, document(domain, { channel: 'base' }));
    put(
      `${projectFolder}/config/tool${d}.json`,
      document(domain, { addons: ['local'] }, { extends: `./base${d}.json` }),
    );
  }
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'config-rush-bench-plans-'));
let sequence = 0;
function run(args) {
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [cli, ...args, '--root', root, '--json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  if (result.status !== 0)
    throw new Error(
      `${args[0]} exited ${result.status}\n${result.stdout.slice(0, 2000)}${result.stderr.slice(0, 2000)}`,
    );
  return elapsed;
}
function preview() {
  const plan = path.join(scratch, `plan-${++sequence}.json`);
  const value = JSON.stringify(`bench-${sequence}`);
  const ms = run([
    'set',
    '--project',
    '@bench/p0',
    '--domain',
    'tool0',
    '--pointer',
    '/channel',
    '--value',
    value,
    '--result-file',
    plan,
  ]);
  return { ms, plan };
}
const operations = {
  validate: () => run(['validate']),
  preview: () => preview().ms,
  // Each apply needs a plan for a value not yet written; its preview is not timed.
  apply: () => run(['apply', '--plan-file', preview().plan]),
};

const median = (samples) => {
  const sorted = samples.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const before = os.loadavg();
const results = {};
try {
  for (const [name, operation] of Object.entries(operations)) {
    for (let i = 0; i < warmup; i++) operation(); // Warms the file cache; not counted.
    const samples = Array.from({ length: runs }, () => operation());
    results[name] = {
      medianMs: Math.round(median(samples)),
      minMs: Math.round(Math.min(...samples)),
      maxMs: Math.round(Math.max(...samples)),
    };
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
  if (!options.keep) fs.rmSync(root, { recursive: true, force: true });
}
const after = os.loadavg();

const report = {
  cli,
  projects,
  domains,
  pairs: projects * domains,
  runs,
  warmup,
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  cpus: os.cpus().length,
  loadavg1mBefore: Number(before[0].toFixed(2)),
  loadavg1mAfter: Number(after[0].toFixed(2)),
  results,
  ...(options.keep ? { workspace: root } : {}),
};
for (const [name, { medianMs, minMs, maxMs }] of Object.entries(results))
  console.error(`${name.padEnd(9)} median ${medianMs} ms (min ${minMs}, max ${maxMs})`);
console.error(
  `${projects} projects x ${domains} domains, ${runs} runs after ${warmup} warm-up, ` +
    `${report.node} ${report.platform}, ` +
    `${report.cpus} CPUs, 1-minute load ${report.loadavg1mBefore} -> ${report.loadavg1mAfter}`,
);
console.log(JSON.stringify(report));
