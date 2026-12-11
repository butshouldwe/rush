/**
 * A finding's `detail` is fixed prose around values from the scanned
 * repository: export and package names, import specifiers, paths, zone names.
 * The rollup stores each detail as one string, and that string is the JSON
 * contract. The Markdown report splits it back with the same template so it
 * can render every repository value as a code span and only the template's
 * own prose as text. Escaping plain text is not enough: GitHub's file view
 * links bare URLs and email addresses after it decodes entities, and it leaves
 * code spans alone.
 *
 * Template syntax: `{}` is a repository value; `` `{}` `` is a value the JSON
 * string quotes in backticks; `{n}` is a count the plugin writes.
 */
export const DETAIL_TEMPLATES = {
  'unused-file': ['file is never imported by any entry point'],
  'unused-export': ['export `{}` is never imported anywhere in the monorepo'],
  'unused-type': ['type export `{}` is never imported'],
  'unused-class-member': ['class member `{}` is never used'],
  'unresolved-import': ['import `{}` cannot be resolved'],
  'duplicate-export': ['export `{}` is declared in multiple files: {}'],
  'unused-dependency': ['dependency `{}` is declared but never imported'],
  'unused-dev-dependency': ['devDependency `{}` is declared but never imported'],
  'unused-optional-dependency': ['optionalDependency `{}` is declared but never imported'],
  'unlisted-dependency': [
    '`{}` is imported but not declared in package.json',
    '`{}` is imported but not declared in package.json ({n} import sites)',
  ],
  'dev-dependency-in-production': ['devDependency `{}` is used by production code'],
  'circular-dependency': ['import cycle: {}', 'cross-package import cycle: {}'],
  'boundary-violation': ['boundary violation: {} cannot import {} via `{}` ({})'],
} as const satisfies Record<string, readonly string[]>;

export type DetailTemplate = (typeof DETAIL_TEMPLATES)[keyof typeof DETAIL_TEMPLATES][number];

/** One piece of a split detail: template prose, a repository value, or a count. */
export interface DetailPart {
  kind: 'prose' | 'value' | 'count';
  text: string;
}

interface Compiled {
  /** Prose around the slots, as rendered (quote backticks removed). */
  prose: string[];
  /** Prose around the slots, as it appears in the JSON string. */
  stored: string[];
  slots: Array<'value' | 'count'>;
}

const SLOT = /(`\{\}`|\{\}|\{n\})/;
const compiled = new Map<string, Compiled>();

function compile(template: string): Compiled {
  const cached = compiled.get(template);
  if (cached) return cached;
  const pieces = template.split(SLOT);
  const prose: string[] = [];
  const slots: Compiled['slots'] = [];
  const quoted: boolean[] = [];
  for (const [i, piece] of pieces.entries()) {
    if (i % 2 === 0) prose.push(piece);
    else {
      slots.push(piece === '{n}' ? 'count' : 'value');
      quoted.push(piece === '`{}`');
    }
  }
  const stored = prose.map(
    (text, i) => `${quoted[i - 1] ? '`' : ''}${text}${quoted[i] ? '`' : ''}`,
  );
  const result = { prose, stored, slots };
  compiled.set(template, result);
  return result;
}

/** Fill a template's slots in order. The result is the finding's `detail`. */
export function formatDetail(
  template: DetailTemplate,
  values: ReadonlyArray<string | number>,
): string {
  const { stored, slots } = compile(template);
  if (values.length !== slots.length) {
    throw new Error(
      `detail template "${template}" takes ${slots.length} value(s), got ${values.length}`,
    );
  }
  return stored.map((text, i) => (i < values.length ? `${text}${values[i]}` : text)).join('');
}

/**
 * Split a detail back into prose and values with the templates for its
 * finding type. Returns undefined when none matches, such as a detail an API
 * caller wrote. Only template prose ever comes back as `prose`, so a value
 * that happens to contain a template's own words can at most move a boundary
 * between values; it cannot turn repository text into prose. Matching is a
 * linear scan, never a backtracking regular expression.
 */
export function splitDetail(type: string, detail: string): DetailPart[] | undefined {
  const templates: readonly string[] =
    (DETAIL_TEMPLATES as Record<string, readonly string[]>)[type] ?? [];
  for (const template of templates) {
    const parts = splitWith(compile(template), detail);
    if (parts) return parts;
  }
  return undefined;
}

function splitWith({ prose, stored, slots }: Compiled, detail: string): DetailPart[] | undefined {
  const head = stored[0]!;
  const tail = stored.at(-1)!;
  if (slots.length === 0) return detail === head ? [{ kind: 'prose', text: prose[0]! }] : undefined;
  if (!detail.startsWith(head) || !detail.endsWith(tail)) return undefined;
  const end = detail.length - tail.length;
  if (end < head.length) return undefined;

  const parts: DetailPart[] = [];
  if (prose[0]) parts.push({ kind: 'prose', text: prose[0] });
  let cursor = head.length;
  for (const [i, slot] of slots.entries()) {
    const last = i === slots.length - 1;
    const next = last ? end : detail.indexOf(stored[i + 1]!, cursor);
    if (next < 0 || next + (last ? 0 : stored[i + 1]!.length) > end) return undefined;
    const text = detail.slice(cursor, next);
    if (slot === 'count' && !/^[0-9]+$/.test(text)) return undefined;
    parts.push({ kind: slot, text });
    const after = prose[i + 1]!;
    if (after) parts.push({ kind: 'prose', text: after });
    cursor = next + stored[i + 1]!.length;
  }
  return parts;
}
