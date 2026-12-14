// Shared fixtures for the vitest suites. Not a test file itself: vitest only collects *.test.mjs.
import { afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createClient } from '../dist/index.js';
import { realTmpDir } from './realTmpDir.ts';

export const cliPath = path.resolve(import.meta.dirname, '../dist/cli.js');

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/**
 * A fresh temporary directory at its physical path, removed after the test. The library reports
 * physical paths, and the temporary directory is often reached through a link (macOS `/var` is
 * `/private/var`), so expectations are built from the same spelling. The linked-root tests in
 * correctness.test.mjs cover a repository reached through a link on every platform.
 */
export function scratch(prefix = 'config-rush-test-') {
  const directory = realTmpDir(prefix);
  roots.push(directory);
  return directory;
}

/** A one-project Rush repository with one `tool` domain, created in `options.root` or a fresh scratch directory. */
export function fixture(options = {}) {
  const root = options.root ?? scratch();
  const put = (file, value) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(value));
  };
  put('rush.json', {
    rushVersion: '5.177.2',
    pnpmVersion: '10.24.0',
    projects: [{ packageName: '@example/app', projectFolder: 'apps/app' }],
  });
  put('apps/app/package.json', { name: '@example/app', version: '1.0.0' });
  put('schemas/fragment.json', {
    type: 'object',
    properties: {
      channel: { type: ['string', 'null'] },
      addons: { type: 'array', items: { type: 'string' } },
      options: { type: 'object', additionalProperties: true },
    },
    additionalProperties: false,
  });
  put('schemas/effective.json', {
    type: 'object',
    properties: {
      channel: { type: ['string', 'null'] },
      addons: { type: 'array', items: { type: 'string' } },
      options: { type: 'object', additionalProperties: true },
    },
    required: ['channel'],
    additionalProperties: false,
  });
  put('common/config/rush-plugins/rush-config-plugin.json', {
    formatVersion: 1,
    domains: [
      {
        name: 'tool',
        projectFile: 'config/tool.json',
        versions: {
          '1.0.0': { schema: 'schemas/effective.json', fragmentSchema: 'schemas/fragment.json' },
        },
      },
    ],
  });
  put('apps/app/config/tool.json', {
    formatVersion: 1,
    domain: 'tool',
    contractVersion: '1.0.0',
    values: { channel: null },
  });
  return { root, put, client: createClient({ root }) };
}

export function doc(values, extra = {}) {
  return { formatVersion: 1, domain: 'tool', contractVersion: '1.0.0', values, ...extra };
}
export function registry(f) {
  return JSON.parse(
    fs.readFileSync(
      path.join(f.root, 'common/config/rush-plugins/rush-config-plugin.json'),
      'utf8',
    ),
  );
}
export function saveRegistry(f, r) {
  f.put('common/config/rush-plugins/rush-config-plugin.json', r);
}

/** Runs the built CLI with `--json` and parses its envelope. */
export function cli(f, args, options = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...args, '--json'], {
    encoding: 'utf8',
    cwd: options.cwd ?? f.root,
    env: { ...process.env, ...options.env },
  });
  return { status: result.status, envelope: JSON.parse(result.stdout), stderr: result.stderr };
}

const counted = [
  'readFileSync',
  'openSync',
  'realpathSync',
  'lstatSync',
  'statSync',
  'readdirSync',
];

/**
 * Runs `operation` while counting synchronous fs calls: `total`, `calls` per function, and
 * `manifestReads`, which counts readFileSync per package.json.
 */
export async function countFs(root, operation) {
  const originals = Object.fromEntries(counted.map((name) => [name, fs[name]]));
  const counts = { total: 0, calls: {}, manifestReads: new Map() };
  for (const name of counted) {
    const original = originals[name];
    counts.calls[name] = 0;
    const wrapped = function (...args) {
      counts.total++;
      counts.calls[name]++;
      const file = String(args[0]);
      if (name === 'readFileSync' && file.startsWith(root) && file.endsWith('/package.json'))
        counts.manifestReads.set(file, (counts.manifestReads.get(file) ?? 0) + 1);
      return Reflect.apply(original, this, args);
    };
    if (original.native) wrapped.native = original.native;
    fs[name] = wrapped;
  }
  try {
    await operation();
  } finally {
    for (const name of counted) fs[name] = originals[name];
  }
  return counts;
}

/** `projects` projects × `domains` domains, each document inheriting a project-local base. */
export function workspace(projects, domains) {
  const f = fixture({ root: fs.realpathSync(scratch()) });
  const entries = Array.from({ length: projects }, (_, i) => ({
    packageName: `@example/p${i}`,
    projectFolder: `apps/p${i}`,
  }));
  f.put('rush.json', { projects: entries });
  const reg = registry(f);
  reg.domains = Array.from({ length: domains }, (_, d) => ({
    ...reg.domains[0],
    name: `tool${d}`,
    projectFile: `config/tool${d}.json`,
  }));
  saveRegistry(f, reg);
  for (const { packageName, projectFolder } of entries) {
    f.put(`${projectFolder}/package.json`, { name: packageName, version: '1.0.0' });
    for (let d = 0; d < domains; d++) {
      const domain = `tool${d}`;
      f.put(`${projectFolder}/config/base${d}.json`, { ...doc({ channel: 'base' }), domain });
      f.put(`${projectFolder}/config/tool${d}.json`, {
        ...doc({ addons: ['local'] }, { extends: `./base${d}.json` }),
        domain,
      });
    }
  }
  return { ...f, client: createClient({ root: f.root }) };
}
