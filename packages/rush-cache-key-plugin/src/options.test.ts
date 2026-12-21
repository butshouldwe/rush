import { describe, expect, it } from 'vitest';

import { readOptions } from './options.js';

describe('readOptions', () => {
  it('reads a missing file, which Rush passes as {} or undefined, as no options', () => {
    expect(readOptions(undefined)).toEqual({ ok: true, options: {} });
    expect(readOptions({})).toEqual({ ok: true, options: {} });
  });

  it('reads the supported Rush versions and optional phases', () => {
    expect(
      readOptions({
        $schema: 'https://example.com/schema.json',
        supportedRushVersions: ['5.182.1'],
      }),
    ).toEqual({ ok: true, options: { supportedRushVersions: ['5.182.1'] } });

    expect(
      readOptions({
        supportedRushVersions: ['5.182.1'],
        phases: ['_phase:build', '_phase:test'],
      }),
    ).toEqual({
      ok: true,
      options: {
        supportedRushVersions: ['5.182.1'],
        phases: ['_phase:build', '_phase:test'],
      },
    });
  });

  it('reports every problem, not only the first', () => {
    expect(
      readOptions({ supportedRushVersions: '5.182.1', $schema: 1, phases: [''], priorities: {} }),
    ).toEqual({
      ok: false,
      problems: [
        'unknown field "priorities"',
        '"$schema" must be a string',
        '"supportedRushVersions" must be an array of version strings',
        '"phases" must be an array of non-empty phase names',
      ],
    });
  });

  it('refuses a file that holds no JSON object', () => {
    for (const raw of [null, [], 'x', 1]) {
      expect(readOptions(raw)).toEqual({
        ok: false,
        problems: ['the file must hold a JSON object'],
      });
    }
  });

  it('refuses a version list with a non-string entry', () => {
    expect(readOptions({ supportedRushVersions: ['5.182.1', 5] })).toEqual({
      ok: false,
      problems: ['"supportedRushVersions" must be an array of version strings'],
    });
  });
});
