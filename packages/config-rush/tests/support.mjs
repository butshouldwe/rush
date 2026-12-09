// Shared fixtures for the vitest suites. Not a test file itself: vitest only collects *.test.mjs.
import { afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createClient } from '../dist/index.js';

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
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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
  put('common/config/rush-plugins/config-rush-plugin.json', {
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
      path.join(f.root, 'common/config/rush-plugins/config-rush-plugin.json'),
      'utf8',
    ),
  );
}
export function saveRegistry(f, r) {
  f.put('common/config/rush-plugins/config-rush-plugin.json', r);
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
