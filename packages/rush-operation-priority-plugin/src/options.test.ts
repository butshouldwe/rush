import { describe, expect, it } from 'vitest';

import { readOptions } from './options.js';

// Failure class: Rush no longer checks this file (the manifest declares no optionsSchema), so a
// malformed value would reach the scheduler as a weight. Every shape the old schema refused must
// still be refused here, and the README's example must still pass.
describe('readOptions', () => {
  it('accepts no options: Rush passes {} when the file is missing', () => {
    expect(readOptions(undefined)).toEqual({ ok: true, options: {} });
    expect(readOptions({})).toEqual({ ok: true, options: {} });
  });

  it("accepts the README's example unchanged", () => {
    const example = {
      $schema: 'ignored by the plugin',
      supportedRushVersions: ['5.181.0'],
      source: 'median test duration per project, CI, 14 days to 2026-12-01',
      priorities: { '_phase:test': { 'app-web': 191, '@scope/ui-kit': 157, 'docs-site': 0 } },
    };
    expect(readOptions(example)).toEqual({ ok: true, options: example });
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
  ])('refuses %j', (raw, problem) => {
    const result = readOptions(raw);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.problems.join('\n')).toContain(problem);
  });

  it('reports every problem, not only the first', () => {
    const result = readOptions({ extra: 1, source: 2, priorities: { p: { a: -1, b: 'x' } } });
    expect(result.ok ? [] : result.problems).toHaveLength(4);
  });
});
