import { describe, expect, it } from 'vitest';
import { DETAIL_TEMPLATES, formatDetail, splitDetail, type DetailTemplate } from './detail.js';
import { findingsFromCheck } from './rollup.js';
import type { FallowCheckSection, Finding } from './types.js';

const projects = [{ packageName: 'web', projectFolder: 'apps/web' }];

/** One entry of every category findingsFromCheck maps, each value from `value`. */
function everyCategory(value: (slot: string) => string): Finding[] {
  const check: FallowCheckSection = {
    total_findings: 15,
    findings: [
      { rule: 'unused-file', details: { path: 'apps/web/src/a.ts' } },
      {
        rule: 'unused-export',
        details: { path: 'apps/web/src/a.ts', export_name: value('export') },
      },
      { rule: 'unused-type', details: { path: 'apps/web/src/a.ts', export_name: value('type') } },
      {
        rule: 'unused-class-member',
        details: {
          path: 'apps/web/src/a.ts',
          parent_name: value('parent'),
          member_name: value('member'),
        },
      },
      {
        rule: 'unresolved-import',
        details: { path: 'apps/web/src/a.ts', specifier: value('specifier') },
      },
      {
        rule: 'duplicate-export',
        details: {
          export_name: value('duplicate'),
          locations: [{ path: `apps/web/src/${value('file')}` }, { path: 'apps/web/src/b.ts' }],
        },
      },
      {
        rule: 'unused-dependency',
        details: { path: 'apps/web/package.json', package_name: value('dependency') },
      },
      {
        rule: 'unused-dev-dependency',
        details: { path: 'apps/web/package.json', package_name: value('dev') },
      },
      {
        rule: 'unused-optional-dependency',
        details: { path: 'apps/web/package.json', package_name: value('optional') },
      },
      {
        rule: 'unlisted-dependency',
        details: {
          package_name: value('unlisted'),
          imported_from: [{ path: 'apps/web/src/a.ts' }],
        },
      },
      {
        rule: 'unlisted-dependency',
        details: {
          package_name: value('unlisted-many'),
          imported_from: [{ path: 'apps/web/src/a.ts' }, { path: 'apps/web/src/b.ts' }],
        },
      },
      {
        rule: 'dev-dependency-in-production',
        details: { path: 'apps/web/package.json', package_name: value('production') },
      },
      {
        rule: 'circular-dependency',
        details: { files: [`apps/web/src/${value('cycle')}`, 'apps/web/src/b.ts'] },
      },
      {
        rule: 'circular-dependency',
        details: {
          files: ['apps/web/src/a.ts', `apps/web/src/${value('cross')}`],
          is_cross_package: true,
        },
      },
      {
        rule: 'boundary-violation',
        details: {
          from_path: 'apps/web/src/a.ts',
          to_path: `apps/web/src/${value('to-path')}`,
          from_zone: value('from-zone'),
          to_zone: value('to-zone'),
          import_specifier: value('boundary-specifier'),
        },
      },
    ],
  };
  return findingsFromCheck(check, projects, 'root-pass');
}

const allTemplates = Object.values(DETAIL_TEMPLATES).flat() as DetailTemplate[];
const SLOTS = /`\{\}`|\{\}|\{n\}/g;

/** The detail a template writes for these values, or undefined if it takes another count. */
function formats(template: string, values: string[]): string | undefined {
  if ((template.match(SLOTS)?.length ?? 0) !== values.length) return undefined;
  return formatDetail(template as DetailTemplate, values);
}

/** The template's prose pieces, in order, as the report renders them. */
function proseOf(template: string): string[] {
  return template.split(SLOTS).filter((text) => text !== '');
}

describe('finding detail templates', () => {
  it('match every detail findingsFromCheck writes, and cover every template', () => {
    const findings = everyCategory((slot) => `v-${slot}`);
    const used = new Set<string>();
    for (const finding of findings) {
      const parts = splitDetail(finding.type, finding.detail);
      expect(parts, `${finding.type}: ${finding.detail}`).toBeDefined();
      const templates: readonly string[] =
        DETAIL_TEMPLATES[finding.type as keyof typeof DETAIL_TEMPLATES];
      const values = parts!.filter(({ kind }) => kind !== 'prose').map(({ text }) => text);
      const template = templates.find((candidate) => formats(candidate, values) === finding.detail);
      expect(template).toBeDefined();
      used.add(template!);
    }
    expect([...used].toSorted()).toEqual(allTemplates.toSorted());
  });

  it('give back the exact values of an ordinary detail', () => {
    const detail = formatDetail(DETAIL_TEMPLATES['boundary-violation'][0], [
      'ui',
      'internal',
      'lib-b/internal',
      'apps/lib-b/src/internal.ts',
    ]);
    expect(detail).toBe(
      'boundary violation: ui cannot import internal via `lib-b/internal` (apps/lib-b/src/internal.ts)',
    );
    expect(splitDetail('boundary-violation', detail)).toEqual([
      { kind: 'prose', text: 'boundary violation: ' },
      { kind: 'value', text: 'ui' },
      { kind: 'prose', text: ' cannot import ' },
      { kind: 'value', text: 'internal' },
      { kind: 'prose', text: ' via ' },
      { kind: 'value', text: 'lib-b/internal' },
      { kind: 'prose', text: ' (' },
      { kind: 'value', text: 'apps/lib-b/src/internal.ts' },
      { kind: 'prose', text: ')' },
    ]);
    expect(
      splitDetail(
        'unlisted-dependency',
        formatDetail(DETAIL_TEMPLATES['unlisted-dependency'][1], ['chalk', 2]),
      ),
    ).toEqual([
      { kind: 'value', text: 'chalk' },
      { kind: 'prose', text: ' is imported but not declared in package.json (' },
      { kind: 'count', text: '2' },
      { kind: 'prose', text: ' import sites)' },
    ]);
  });

  it.each([
    ['backticks', 'a`b``c'],
    ['template prose', '` cannot import ` via `` (` is never imported'],
    ['Markdown and HTML', '![x](https://example.com/p.png) <img src=x> a@example.com'],
    ['empty', ''],
  ])('never return repository text as prose, even when a value holds %s', (_label, crafted) => {
    for (const finding of everyCategory(() => crafted)) {
      const parts = splitDetail(finding.type, finding.detail);
      expect(parts, `${finding.type}: ${finding.detail}`).toBeDefined();
      const templates: readonly string[] =
        DETAIL_TEMPLATES[finding.type as keyof typeof DETAIL_TEMPLATES];
      const values = parts!.filter(({ kind }) => kind !== 'prose').map(({ text }) => text);
      const prose = parts!.filter(({ kind }) => kind === 'prose').map(({ text }) => text);
      // A value holding a template's words can move a boundary between
      // values, but the prose is the template's and the values rebuild the
      // detail exactly.
      expect(
        templates.some(
          (template) =>
            formats(template, values) === finding.detail &&
            JSON.stringify(proseOf(template)) === JSON.stringify(prose),
        ),
      ).toBe(true);
    }
  });

  it('match nothing for a detail no template wrote', () => {
    expect(splitDetail('unresolved-import', 'import x cannot be resolved')).toBeUndefined();
    expect(splitDetail('unresolved-import', 'import `x`')).toBeUndefined();
    expect(splitDetail('unused-file', 'file is never imported')).toBeUndefined();
    expect(splitDetail('not-a-type', 'anything')).toBeUndefined();
    expect(
      splitDetail(
        'unlisted-dependency',
        '`x` is imported but not declared in package.json (two import sites)',
      ),
    ).toBeUndefined();
  });

  it('refuse a value count that does not fit the template', () => {
    expect(() => formatDetail(DETAIL_TEMPLATES['unresolved-import'][0], [])).toThrow(
      'takes 1 value(s), got 0',
    );
  });
});
