import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  KNOWN_FIELDS,
  minParallelismForPhase,
  readOptions,
  resolveCobuildJitter,
} from './options.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Failure class: Rush no longer checks this file (the manifest declares no optionsSchema), so a
// malformed value would reach the scheduler as a weight. Every shape the schema refuses must be
// refused here, and both v0.1 and v0.2 examples must pass.
describe('readOptions', () => {
  it('accepts no options: Rush passes {} when the file is missing', () => {
    expect(readOptions(undefined)).toEqual({ ok: true, options: {} });
    expect(readOptions({})).toEqual({ ok: true, options: {} });
  });

  it("accepts the README's v0.1 example unchanged", () => {
    const example = {
      $schema: 'ignored by the plugin',
      supportedRushVersions: ['5.181.0'],
      source: 'median test duration per project, CI, 14 days to 2026-12-01',
      priorities: { '_phase:test': { 'app-web': 191, '@scope/ui-kit': 157, 'docs-site': 0 } },
    };
    expect(readOptions(example)).toEqual({ ok: true, options: example });
  });

  it('accepts full v0.2 options: slotWeights, minParallelism, and cobuildJitter', () => {
    const v02 = {
      supportedRushVersions: ['5.181.0', '5.182.1'],
      source: 'p50 non-cached durations, CI, 14 days',
      minParallelism: 6,
      cobuildJitter: { enabled: true, maxJitterSeconds: 4, fanOutThreshold: 3 },
      priorities: {
        '_phase:build': { '@scope/ui-kit': 75 },
        '_phase:test': { 'app-web': 191, '@scope/ui-kit': 157 },
      },
      slotWeights: {
        '_phase:test': { 'app-web': 3, '@scope/ui-kit': 3, 'docs-site': 1 },
      },
    };
    expect(readOptions(v02)).toEqual({ ok: true, options: v02 });
  });

  it('accepts per-phase minParallelism and boolean cobuildJitter shorthand', () => {
    const perPhase = {
      supportedRushVersions: ['5.181.0'],
      minParallelism: { '_phase:test': 6, '_phase:chromatic': 4 },
      cobuildJitter: true,
      priorities: { '_phase:test': { 'app-web': 120 } },
    };
    expect(readOptions(perPhase)).toEqual({ ok: true, options: perPhase });
  });

  it.each([
    ['an array', []],
    ['a string', 'priorities'],
    ['null', null],
  ])('refuses %s in place of an object', (_name, raw) => {
    expect(readOptions(raw)).toEqual({ ok: false, problems: ['the file must hold a JSON object'] });
  });

  it.each([
    [{ priority: {} }, 'unknown field "priority"'],
    [{ supportedRushVersions: '5.181.0' }, '"supportedRushVersions" must be an array'],
    [{ supportedRushVersions: [5.181] }, '"supportedRushVersions" must be an array'],
    [{ source: 14 }, '"source" must be a string'],
    [{ $schema: true }, '"$schema" must be a string'],
    [{ priorities: [] }, '"priorities" must be an object keyed by phase name'],
    [{ priorities: { '_phase:test': 191 } }, '"priorities._phase:test" must be an object'],
    [{ priorities: { '_phase:test': { a: '191' } } }, '"priorities._phase:test.a" must be a whole'],
    [{ priorities: { '_phase:test': { a: 1.5 } } }, '"priorities._phase:test.a" must be a whole'],
    [{ priorities: { '_phase:test': { a: -1 } } }, '"priorities._phase:test.a" must be a whole'],
    [{ slotWeights: [] }, '"slotWeights" must be an object keyed by phase name'],
    [{ slotWeights: { '_phase:test': 3 } }, '"slotWeights._phase:test" must be an object'],
    [
      { slotWeights: { '_phase:test': { a: 0 } } },
      '"slotWeights._phase:test.a" must be a positive whole number of slots, 1 or more',
    ],
    [
      { slotWeights: { '_phase:test': { a: -2 } } },
      '"slotWeights._phase:test.a" must be a positive whole number of slots, 1 or more',
    ],
    [
      { slotWeights: { '_phase:test': { a: 1.5 } } },
      '"slotWeights._phase:test.a" must be a positive whole number of slots, 1 or more',
    ],
    [
      { slotWeights: { '_phase:test': { a: '3' } } },
      '"slotWeights._phase:test.a" must be a positive whole number of slots, 1 or more',
    ],
    [
      { minParallelism: 0 },
      '"minParallelism" must be a positive whole number, 1 or more, or an object keyed by phase name',
    ],
    [
      { minParallelism: -4 },
      '"minParallelism" must be a positive whole number, 1 or more, or an object keyed by phase name',
    ],
    [
      { minParallelism: 2.5 },
      '"minParallelism" must be a positive whole number, 1 or more, or an object keyed by phase name',
    ],
    [
      { minParallelism: '6' },
      '"minParallelism" must be a positive whole number, 1 or more, or an object keyed by phase name',
    ],
    [
      { minParallelism: [] },
      '"minParallelism" must be a positive whole number, 1 or more, or an object keyed by phase name',
    ],
    [
      { minParallelism: { '_phase:test': 0 } },
      '"minParallelism._phase:test" must be a positive whole number, 1 or more',
    ],
    [{ cobuildJitter: 'yes' }, '"cobuildJitter" must be a boolean or an object'],
    [{ cobuildJitter: [] }, '"cobuildJitter" must be a boolean or an object'],
    [{ cobuildJitter: { nope: 1 } }, 'unknown field "cobuildJitter.nope"'],
    [{ cobuildJitter: { enabled: 'true' } }, '"cobuildJitter.enabled" must be a boolean'],
    [
      { cobuildJitter: { maxJitterSeconds: 0 } },
      '"cobuildJitter.maxJitterSeconds" must be a positive whole number, 1 or more',
    ],
    [
      { cobuildJitter: { fanOutThreshold: 0 } },
      '"cobuildJitter.fanOutThreshold" must be a positive whole number, 1 or more',
    ],
  ])('refuses %j', (raw, problem) => {
    const result = readOptions(raw);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.problems.join('\n')).toContain(problem);
  });

  it('reports every problem, not only the first', () => {
    const result = readOptions({
      extra: 1,
      source: 2,
      minParallelism: 0,
      priorities: { p: { a: -1, b: 'x' } },
      slotWeights: { p: { c: 0 } },
    });
    expect(result.ok ? [] : result.problems).toHaveLength(6);
  });

  // Failure class: the published JSON schema and readOptions() drift apart, so an editor accepts a
  // field the plugin refuses at runtime (or vice versa).
  it('keeps schemas/rush-operation-priority-plugin.schema.json in lockstep with KNOWN_FIELDS', () => {
    const schemaPath = path.join(
      packageRoot,
      'schemas',
      'rush-operation-priority-plugin.schema.json',
    );
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as {
      additionalProperties: boolean;
      properties: Record<string, unknown>;
    };
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual([...KNOWN_FIELDS].sort());
  });
});

describe('option helpers', () => {
  it('resolves minParallelism per phase or globally, defaulting to 1', () => {
    expect(minParallelismForPhase(undefined, '_phase:test')).toBe(1);
    expect(minParallelismForPhase(6, '_phase:test')).toBe(6);
    expect(minParallelismForPhase({ '_phase:test': 6 }, '_phase:test')).toBe(6);
    expect(minParallelismForPhase({ '_phase:test': 6 }, '_phase:build')).toBe(1);
  });

  it('normalizes cobuildJitter shorthand and defaults', () => {
    expect(resolveCobuildJitter(undefined)).toEqual({
      enabled: false,
      maxJitterSeconds: 3,
      fanOutThreshold: 3,
    });
    expect(resolveCobuildJitter(false).enabled).toBe(false);
    expect(resolveCobuildJitter(true)).toEqual({
      enabled: true,
      maxJitterSeconds: 3,
      fanOutThreshold: 3,
    });
    expect(resolveCobuildJitter({ maxJitterSeconds: 5, fanOutThreshold: 4 })).toEqual({
      enabled: true,
      maxJitterSeconds: 5,
      fanOutThreshold: 4,
    });
  });
});
