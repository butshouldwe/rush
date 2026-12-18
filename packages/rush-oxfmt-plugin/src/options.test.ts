import { describe, expect, it } from 'vitest';
import { readOptions } from './options.js';

// Failure class: a mistyped option is silently ignored and the run uses a
// default the user did not choose, or a valid file is refused.
describe('readOptions', () => {
  it.each([undefined, {}])('accepts %j as every default', (raw) => {
    expect(readOptions(raw)).toEqual({ ok: true, options: {} });
  });

  it('accepts every option the README documents', () => {
    const raw = {
      $schema: './anything.json',
      baseRef: 'origin/main',
      excludeRushManaged: false,
      exclude: ['generated/**', '**/*.snap'],
      config: 'tools/.oxfmtrc.json',
      defaultScope: 'staged',
    };
    expect(readOptions(raw)).toEqual({
      ok: true,
      options: {
        baseRef: 'origin/main',
        excludeRushManaged: false,
        exclude: ['generated/**', '**/*.snap'],
        config: 'tools/.oxfmtrc.json',
        defaultScope: 'staged',
      },
    });
  });

  it.each([null, [], 'main', 3, true])('refuses %j: the file must hold an object', (raw) => {
    expect(readOptions(raw)).toEqual({
      ok: false,
      problems: ['the file must hold a JSON object'],
    });
  });

  it.each([
    [{ baseref: 'main' }, 'unknown option "baseref"'],
    [{ $schema: 1 }, '"$schema" must be a string'],
    [{ baseRef: '' }, '"baseRef" must be a non-empty string'],
    [{ config: 7 }, '"config" must be a non-empty string'],
    [{ excludeRushManaged: 'false' }, '"excludeRushManaged" must be true or false'],
    [{ defaultScope: 'repo' }, '"defaultScope" must be one of "all", "staged", "changed", "none"'],
    [{ defaultScope: true }, '"defaultScope" must be one of "all", "staged", "changed", "none"'],
    [{ defaultscope: 'staged' }, 'unknown option "defaultscope"'],
    [{ exclude: 'dist/**' }, '"exclude" must be an array of non-empty strings'],
    [{ exclude: ['dist/**', ''] }, '"exclude" must be an array of non-empty strings'],
    [{ exclude: ['dist/**', 'dist/**'] }, '"exclude" lists the same glob more than once'],
  ])('refuses %j', (raw, problem) => {
    expect(readOptions(raw)).toEqual({ ok: false, problems: [problem] });
  });

  it('reports every problem, not only the first', () => {
    const result = readOptions({ baseRef: 1, config: '', excludeRushManaged: 0, extra: true });
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.problems).toHaveLength(4);
  });
});
