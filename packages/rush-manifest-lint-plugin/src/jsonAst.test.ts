import { describe, expect, it } from 'vitest';
import { parseJsonDocument, resolveAstField } from './jsonAst.js';

describe('parseJsonDocument', () => {
  it('parses valid JSON values and matches JSON.parse semantics', () => {
    const raw = JSON.stringify(
      {
        name: '@scope/pkg',
        version: '1.2.3',
        private: false,
        count: 0,
        negative: -42.5e-2,
        emptyObj: {},
        emptyArr: [],
        keywords: ['rush', 'plugin', 'escaped "quote" \\ \n \t \u0041'],
        nullable: null,
      },
      null,
      2,
    );
    const parsed = parseJsonDocument(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual(JSON.parse(raw));
    expect(parsed.duplicates).toEqual([]);
  });

  it('preserves exact source key order even when numeric keys appear after string keys', () => {
    const raw = '{\n  "name": "pkg",\n  "10": "ten",\n  "2": "two",\n  "scripts": {}\n}\n';
    const parsed = parseJsonDocument(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.root.kind !== 'object') return;
    // Object.keys(JSON.parse(raw)) reorders ["2", "10", "name", "scripts"], whereas AST preserves source order!
    expect(parsed.root.properties.map((p) => p.key)).toEqual(['name', '10', '2', 'scripts']);
  });

  it('detects duplicate object keys at top level and arbitrary nested depth in a single pass', () => {
    const raw = [
      '{',
      '  "name": "pkg",',
      '  "scripts": {',
      '    "build": "tsc",',
      '    "test": "vitest",',
      '    "build": "tsdown"',
      '  },',
      '  "exports": {',
      '    "./sub": {',
      '      "types": "./a.d.ts",',
      '      "types": "./b.d.ts"',
      '    }',
      '  },',
      '  "name": "pkg-duplicate"',
      '}',
    ].join('\n');

    const parsed = parseJsonDocument(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.duplicates).toEqual([
      {
        pointer: '/scripts/build',
        key: 'build',
        line: 6,
        column: 5,
        firstLine: 4,
        firstColumn: 5,
      },
      {
        pointer: '/exports/.~1sub/types',
        key: 'types',
        line: 11,
        column: 7,
        firstLine: 10,
        firstColumn: 7,
      },
      {
        pointer: '/name',
        key: 'name',
        line: 14,
        column: 3,
        firstLine: 2,
        firstColumn: 3,
      },
    ]);
  });

  it('handles __proto__ safely as an own property without mutating Object.prototype', () => {
    const raw = '{ "__proto__": { "polluted": true }, "name": "safe" }';
    const parsed = parseJsonDocument(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const obj = parsed.value as Record<string, unknown>;
    expect(Object.getPrototypeOf(obj)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(obj, '__proto__')).toBe(true);
  });

  it.each([
    ['empty input', '', 'Unexpected end of JSON input'],
    ['BOM prefix', '\uFEFF{"a": 1}', 'byte order mark'],
    ['trailing comma in object', '{"a": 1,}', 'Trailing comma in object'],
    ['trailing comma in array', '[1, 2,]', 'Trailing comma in array'],
    ['leading zero', '{"a": 01}', 'Leading zeros'],
    ['single quotes', "{'a': 1}", 'Expected double-quoted property name'],
    ['comments', '{"a": 1 /* comment */}', 'Expected "," or "}"'],
    ['unescaped newline in string', '{"a": "hello\nworld"}', 'Unescaped control character'],
    ['bad escape', '{"a": "\\x20"}', 'Invalid escape character'],
    ['bad unicode escape', '{"a": "\\u12G4"}', 'Invalid Unicode escape'],
    ['trailing garbage', '{"a": 1} true', 'Unexpected trailing content'],
  ])('rejects invalid JSON (%s) with line and column', (_label, input, expectedText) => {
    const parsed = parseJsonDocument(input);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.message).toContain(expectedText);
    expect(parsed.line).toBeGreaterThanOrEqual(1);
    expect(parsed.column).toBeGreaterThanOrEqual(1);
  });

  it('resolves both dot paths and RFC 6901 JSON pointers on AST objects', () => {
    const parsed = parseJsonDocument(
      '{\n  "packageManager": "pnpm@10.0.0",\n  "scripts": {\n    "prepare": "husky",\n    "a/b~c": "echo ok"\n  }\n}',
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.root.kind !== 'object') return;
    expect(resolveAstField(parsed.root, 'packageManager')?.pointer).toBe('/packageManager');
    expect(resolveAstField(parsed.root, 'scripts.prepare')?.pointer).toBe('/scripts/prepare');
    expect(resolveAstField(parsed.root, '/scripts/a~1b~0c')?.property.value.jsValue).toBe(
      'echo ok',
    );
    expect(resolveAstField(parsed.root, 'scripts.nonexistent')).toBeUndefined();
  });
});
