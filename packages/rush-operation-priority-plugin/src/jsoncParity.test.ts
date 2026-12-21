import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { describe, expect, it } from 'vitest';
import { parseJsonc } from './jsonc.js';

// Failure prevented: the JSONC copies drift apart (`docs/family-conventions.md`).
// `packages/rush-sbom-plugin/src/jsonc.ts` is the family source of truth; this package's copy
// reads `common/config/rush/command-line.json` for `rush operation-priority`. Zero-workspace-imports:
// the sibling implementation is evaluated from its source text, never imported.
const jsoncSource = fs.readFileSync(
  new URL('../../rush-sbom-plugin/src/jsonc.ts', import.meta.url),
  'utf8',
);

const siblingJs = stripTypeScriptTypes(jsoncSource, { mode: 'strip' }).replace(/^export /gm, '');
const sibling = new Function(`${siblingJs}\nreturn parseJsonc;`)() as (text: string) => unknown;

const ACCEPTED: Array<[string, string, unknown]> = [
  ['a bare object', '{"a":1}', { a: 1 }],
  ['line comments', '{\n  // note\n  "a": 1\n}', { a: 1 }],
  ['block comments', '{ /* note */ "a": 1 }', { a: 1 }],
  [
    'a URL inside a string',
    '{ "url": "https://example.test/a" }',
    { url: 'https://example.test/a' },
  ],
  ['block markers inside a string', '{ "s": "/* not a comment */" }', { s: '/* not a comment */' }],
  [
    'an escaped quote before a comment marker',
    '{ "s": "a \\" // not a comment" }',
    { s: 'a " // not a comment' },
  ],
  ['a trailing comma in an object', '{ "a": 1, }', { a: 1 }],
  ['a trailing comma in an array', '{ "a": [1, 2,] }', { a: [1, 2] }],
  ['a trailing comma before a comment', '{ "a": 1, // tail\n}', { a: 1 }],
  ['a comma and closing brace inside a string', '{ "a": "x,}" }', { a: 'x,}' }],
  ['nested trailing commas', '{ "a": { "b": [1,], }, }', { a: { b: [1] } }],
  ['a leading BOM', '\uFEFF{ "a": 1 }', { a: 1 }],
  ['duplicate keys (JSON.parse semantics, last wins)', '{ "a": 1, "a": 2 }', { a: 2 }],
  ['an empty object', '{}', {}],
];

const REJECTED: Array<[string, string]> = [
  ['empty input', ''],
  ['an unclosed string', '{ "a": "x }'],
  ['a trailing lone backslash', '{ "a": "x\\'],
  ['an unterminated block comment', '{ "a": 1 /* oops'],
  ['bare text', 'nope'],
];

describe('JSONC parity with rush-sbom-plugin', () => {
  it('found the sibling implementation', () => {
    expect(jsoncSource).toContain('export function parseJsonc');
    expect(typeof sibling).toBe('function');
  });

  it.each(ACCEPTED)('both accept %s', (_name, text, value) => {
    expect(parseJsonc(text)).toEqual(value);
    expect(sibling(text)).toEqual(value);
  });

  it.each(REJECTED)('both reject %s', (_name, text) => {
    expect(() => parseJsonc(text)).toThrow(SyntaxError);
    expect(() => sibling(text)).toThrow(SyntaxError);
  });
});
