import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { describe, expect, it } from 'vitest';
import { parseJsonc } from './rushRepo.js';

// Failure prevented (ADR-067 amendment 1, R2): the two JSONC copies drift
// apart. `packages/rush-sbom-plugin/src/jsonc.ts` is the family source of truth;
// this package's copy lives inline in `src/rushRepo.ts`. The identical
// trailing-comma-inside-a-string bug had to be fixed twice by hand once
// (3c55ea5), so the pair must keep the same accept/reject decision and the
// same parsed value for the same input. Zero-workspace-imports: the sibling
// implementation is evaluated from its source text, never imported.
// config-rush reads JSONC through the `jsonc-parser` dependency and refuses
// duplicate keys on purpose; that divergence is recorded in
// `docs/family-conventions.md` and is not this test's subject.
const jsoncSource = fs.readFileSync(
  new URL('../../rush-sbom-plugin/src/jsonc.ts', import.meta.url),
  'utf8',
);

// The sibling file is TypeScript; stripTypeScriptTypes removes the non-null
// assertions and generics before evaluation (Node 22.13+; CI runs Node 26).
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

describe('JSONC parity with sbom-rush (ADR-067 amendment 1, R2)', () => {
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
