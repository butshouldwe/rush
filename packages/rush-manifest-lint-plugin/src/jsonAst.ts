/**
 * Single-pass RFC 8259 JSON parser that simultaneously:
 * 1. Produces the parsed JS value (preserving `__proto__` as an own data property without prototype pollution).
 * 2. Preserves exact source property order on every object node (unaffected by V8's array-index key reordering).
 * 3. Records duplicate object keys at any depth with exact 1-based line/column positions for both occurrences.
 *
 * Every targeted `package.json` is read and scanned once.
 */

export interface JsonLocation {
  readonly offset: number;
  readonly line: number;
  readonly column: number;
}

export type JsonAstNode = JsonObjectNode | JsonArrayNode | JsonPrimitiveNode;

export interface JsonProperty {
  readonly key: string;
  readonly keyLocation: JsonLocation;
  readonly value: JsonAstNode;
}

export interface JsonObjectNode extends JsonLocation {
  readonly kind: 'object';
  readonly properties: readonly JsonProperty[];
  readonly jsValue: Record<string, unknown>;
}

export interface JsonArrayNode extends JsonLocation {
  readonly kind: 'array';
  readonly elements: readonly JsonAstNode[];
  readonly jsValue: unknown[];
}

export interface JsonPrimitiveNode extends JsonLocation {
  readonly kind: 'primitive';
  readonly jsValue: string | number | boolean | null;
}

export interface DuplicateKeyFinding {
  readonly pointer: string;
  readonly key: string;
  readonly line: number;
  readonly column: number;
  readonly firstLine: number;
  readonly firstColumn: number;
}

export type JsonParseResult =
  | {
      readonly ok: true;
      readonly root: JsonAstNode;
      readonly value: unknown;
      readonly duplicates: readonly DuplicateKeyFinding[];
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly offset: number;
      readonly line: number;
      readonly column: number;
    };

class SyntaxFailure extends Error {
  constructor(
    message: string,
    readonly offset: number,
    readonly line: number,
    readonly column: number,
  ) {
    super(message);
  }
}

export function escapeJsonPointerToken(token: string): string {
  return token.replaceAll('~', '~0').replaceAll('/', '~1');
}

export function unescapeJsonPointerToken(token: string): string {
  return token.replaceAll('~1', '/').replaceAll('~0', '~');
}

function defineOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, '__proto__', {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else {
    target[key] = value;
  }
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

/** Parse a raw JSON document in one linear pass. */
export function parseJsonDocument(source: string): JsonParseResult {
  const len = source.length;
  let pos = 0;
  let line = 1;
  let lineStart = 0;
  const duplicates: DuplicateKeyFinding[] = [];

  const column = (): number => pos - lineStart + 1;
  const here = (): JsonLocation => ({ offset: pos, line, column: column() });
  const fail = (message: string, loc: JsonLocation = here()): never => {
    throw new SyntaxFailure(message, loc.offset, loc.line, loc.column);
  };

  if (len > 0 && source.charCodeAt(0) === 0xfeff) {
    return {
      ok: false,
      message: 'Unexpected UTF-8 byte order mark (BOM) at line 1, column 1',
      offset: 0,
      line: 1,
      column: 1,
    };
  }

  function skipWhitespace(): void {
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09) {
        pos++;
      } else if (ch === 0x0a) {
        pos++;
        line++;
        lineStart = pos;
      } else if (ch === 0x0d) {
        pos++;
        if (pos < len && source.charCodeAt(pos) === 0x0a) pos++;
        line++;
        lineStart = pos;
      } else {
        break;
      }
    }
  }

  function readString(): { text: string; location: JsonLocation } {
    const startLoc = here();
    pos++; // consume opening '"'
    let chunkStart = pos;
    let out = '';

    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x22) {
        // '"'
        const text =
          out.length === 0 ? source.slice(chunkStart, pos) : out + source.slice(chunkStart, pos);
        pos++;
        return { text, location: startLoc };
      }
      if (ch === 0x5c) {
        // '\'
        if (pos > chunkStart) out += source.slice(chunkStart, pos);
        pos++;
        if (pos >= len) fail('Unterminated escape sequence in string');
        const esc = source.charCodeAt(pos);
        switch (esc) {
          case 0x22:
            out += '"';
            pos++;
            break;
          case 0x5c:
            out += '\\';
            pos++;
            break;
          case 0x2f:
            out += '/';
            pos++;
            break;
          case 0x62:
            out += '\b';
            pos++;
            break;
          case 0x66:
            out += '\f';
            pos++;
            break;
          case 0x6e:
            out += '\n';
            pos++;
            break;
          case 0x72:
            out += '\r';
            pos++;
            break;
          case 0x74:
            out += '\t';
            pos++;
            break;
          case 0x75: {
            if (pos + 4 >= len) fail('Incomplete Unicode escape sequence in string');
            const h1 = source.charCodeAt(pos + 1);
            const h2 = source.charCodeAt(pos + 2);
            const h3 = source.charCodeAt(pos + 3);
            const h4 = source.charCodeAt(pos + 4);
            if (!isHexDigit(h1) || !isHexDigit(h2) || !isHexDigit(h3) || !isHexDigit(h4)) {
              fail('Invalid Unicode escape sequence in string');
            }
            const codeUnit = Number.parseInt(source.slice(pos + 1, pos + 5), 16);
            out += String.fromCharCode(codeUnit);
            pos += 5;
            break;
          }
          default:
            fail(`Invalid escape character "\\${String.fromCharCode(esc)}" in string`);
        }
        chunkStart = pos;
        continue;
      }
      if (ch < 0x20) {
        fail('Unescaped control character in string');
      }
      pos++;
    }
    return fail('Unterminated string literal', startLoc);
  }

  function readNumber(): JsonPrimitiveNode {
    const startLoc = here();
    const start = pos;
    if (source.charCodeAt(pos) === 0x2d) {
      pos++;
      if (pos >= len) fail('Unexpected end of number after "-"');
    }
    const firstDigit = source.charCodeAt(pos);
    if (firstDigit === 0x30) {
      pos++;
      if (pos < len) {
        const next = source.charCodeAt(pos);
        if (next >= 0x30 && next <= 0x39) {
          fail('Leading zeros are not permitted in JSON numbers');
        }
      }
    } else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
      pos++;
      while (pos < len) {
        const d = source.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos++;
        else break;
      }
    } else {
      fail('Invalid number literal');
    }

    if (pos < len && source.charCodeAt(pos) === 0x2e) {
      pos++;
      if (pos >= len || source.charCodeAt(pos) < 0x30 || source.charCodeAt(pos) > 0x39) {
        fail('Expected digit after decimal point in number');
      }
      while (pos < len) {
        const d = source.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos++;
        else break;
      }
    }

    if (pos < len) {
      const exp = source.charCodeAt(pos);
      if (exp === 0x65 || exp === 0x45) {
        pos++;
        if (pos < len) {
          const sign = source.charCodeAt(pos);
          if (sign === 0x2b || sign === 0x2d) pos++;
        }
        if (pos >= len || source.charCodeAt(pos) < 0x30 || source.charCodeAt(pos) > 0x39) {
          fail('Expected digit in number exponent');
        }
        while (pos < len) {
          const d = source.charCodeAt(pos);
          if (d >= 0x30 && d <= 0x39) pos++;
          else break;
        }
      }
    }

    const raw = source.slice(start, pos);
    return {
      kind: 'primitive',
      ...startLoc,
      jsValue: Number(raw),
    };
  }

  function readKeyword(word: string, jsValue: boolean | null): JsonPrimitiveNode {
    const startLoc = here();
    if (!source.startsWith(word, pos)) {
      fail(`Unexpected token at line ${startLoc.line}, column ${startLoc.column}`, startLoc);
    }
    pos += word.length;
    return { kind: 'primitive', ...startLoc, jsValue };
  }

  function readObject(pointer: string): JsonObjectNode {
    const startLoc = here();
    pos++; // '{'
    skipWhitespace();
    const properties: JsonProperty[] = [];
    const jsValue: Record<string, unknown> = {};
    if (pos < len && source.charCodeAt(pos) === 0x7d) {
      pos++;
      return { kind: 'object', ...startLoc, properties, jsValue };
    }

    const seen = new Map<string, JsonLocation>();
    for (;;) {
      skipWhitespace();
      if (pos >= len) fail('Unterminated object', startLoc);
      if (source.charCodeAt(pos) !== 0x22) {
        fail('Expected double-quoted property name in object');
      }
      const { text: key, location: keyLocation } = readString();
      const childPointer = `${pointer}/${escapeJsonPointerToken(key)}`;
      const previous = seen.get(key);
      if (previous !== undefined) {
        duplicates.push({
          pointer: childPointer,
          key,
          line: keyLocation.line,
          column: keyLocation.column,
          firstLine: previous.line,
          firstColumn: previous.column,
        });
      } else {
        seen.set(key, keyLocation);
      }

      skipWhitespace();
      if (pos >= len || source.charCodeAt(pos) !== 0x3a) {
        fail('Expected ":" after property name in object');
      }
      pos++; // ':'
      const valueNode = readValue(childPointer);
      properties.push({ key, keyLocation, value: valueNode });
      defineOwnProperty(jsValue, key, valueNode.jsValue);

      skipWhitespace();
      if (pos >= len) fail('Unterminated object', startLoc);
      const sep = source.charCodeAt(pos);
      if (sep === 0x2c) {
        pos++;
        skipWhitespace();
        if (pos < len && source.charCodeAt(pos) === 0x7d) {
          fail('Trailing comma in object is not valid JSON');
        }
        continue;
      }
      if (sep === 0x7d) {
        pos++;
        return { kind: 'object', ...startLoc, properties, jsValue };
      }
      fail('Expected "," or "}" after property value in object');
    }
  }

  function readArray(pointer: string): JsonArrayNode {
    const startLoc = here();
    pos++; // '['
    skipWhitespace();
    const elements: JsonAstNode[] = [];
    const jsValue: unknown[] = [];
    if (pos < len && source.charCodeAt(pos) === 0x5d) {
      pos++;
      return { kind: 'array', ...startLoc, elements, jsValue };
    }

    let index = 0;
    for (;;) {
      const element = readValue(`${pointer}/${index}`);
      elements.push(element);
      jsValue.push(element.jsValue);
      index++;

      skipWhitespace();
      if (pos >= len) fail('Unterminated array', startLoc);
      const sep = source.charCodeAt(pos);
      if (sep === 0x2c) {
        pos++;
        skipWhitespace();
        if (pos < len && source.charCodeAt(pos) === 0x5d) {
          fail('Trailing comma in array is not valid JSON');
        }
        continue;
      }
      if (sep === 0x5d) {
        pos++;
        return { kind: 'array', ...startLoc, elements, jsValue };
      }
      fail('Expected "," or "]" after array element');
    }
  }

  function readValue(pointer: string): JsonAstNode {
    skipWhitespace();
    if (pos >= len) fail('Unexpected end of JSON input');
    const ch = source.charCodeAt(pos);
    switch (ch) {
      case 0x7b:
        return readObject(pointer);
      case 0x5b:
        return readArray(pointer);
      case 0x22: {
        const str = readString();
        return { kind: 'primitive', ...str.location, jsValue: str.text };
      }
      case 0x74:
        return readKeyword('true', true);
      case 0x66:
        return readKeyword('false', false);
      case 0x6e:
        return readKeyword('null', null);
      default:
        if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
          return readNumber();
        }
        return fail(`Unexpected character "${String.fromCharCode(ch)}"`);
    }
  }

  try {
    const root = readValue('');
    skipWhitespace();
    if (pos < len) {
      fail('Unexpected trailing content after JSON root value');
    }
    return {
      ok: true,
      root,
      value: root.jsValue,
      duplicates,
    };
  } catch (error) {
    if (error instanceof SyntaxFailure) {
      return {
        ok: false,
        message: `${error.message} (line ${error.line}, column ${error.column})`,
        offset: error.offset,
        line: error.line,
        column: error.column,
      };
    }
    throw error;
  }
}

/**
 * Resolve a field selector on an object AST node:
 * - Selectors starting with `/` are evaluated as RFC 6901 JSON Pointers (e.g. `/scripts/prepare`).
 * - Selectors without a leading `/` first check for an exact top-level property of that name,
 *   then walk `.`-delimited segments (`scripts.prepare` -> `obj.scripts.prepare`).
 */
export function resolveAstField(
  root: JsonObjectNode,
  selector: string,
): { pointer: string; property: JsonProperty } | undefined {
  if (selector.startsWith('/')) {
    const tokens = selector.slice(1).split('/').map(unescapeJsonPointerToken);
    return walkTokens(root, tokens);
  }
  const direct = root.properties.find((prop) => prop.key === selector);
  if (direct !== undefined) {
    return { pointer: `/${escapeJsonPointerToken(selector)}`, property: direct };
  }
  if (!selector.includes('.')) return undefined;
  return walkTokens(root, selector.split('.'));
}

function walkTokens(
  root: JsonObjectNode,
  tokens: readonly string[],
): { pointer: string; property: JsonProperty } | undefined {
  let current: JsonObjectNode = root;
  let pointer = '';
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const prop = current.properties.find((candidate) => candidate.key === token);
    if (!prop) return undefined;
    pointer += `/${escapeJsonPointerToken(token)}`;
    if (i === tokens.length - 1) {
      return { pointer, property: prop };
    }
    if (prop.value.kind !== 'object') return undefined;
    current = prop.value;
  }
  return undefined;
}
