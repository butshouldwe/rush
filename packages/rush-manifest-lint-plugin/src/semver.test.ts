import { describe, expect, it } from 'vitest';
import {
  compareSemVer,
  formatSemVer,
  minVersionOfRange,
  parseDependencySpec,
  parseSemVer,
  parseSemVerRange,
  satisfiesRange,
} from './semver.js';

function minVersionForExpr(expr: string): string | undefined {
  const r = parseSemVerRange(expr);
  expect(r, expr).toBeDefined();
  const v = minVersionOfRange(r!);
  return v ? formatSemVer(v) : undefined;
}

describe('semver and dependency protocol parser', () => {
  it('classifies workspace:*, workspace:^, workspace:~, versioned workspace ranges, and aliases', () => {
    expect(parseDependencySpec('workspace:*')).toEqual({
      kind: 'workspace',
      raw: 'workspace:*',
      form: 'workspace:*',
    });
    expect(parseDependencySpec('workspace:^')).toEqual({
      kind: 'workspace',
      raw: 'workspace:^',
      form: 'workspace:^',
    });
    expect(parseDependencySpec('workspace:^6.2.4')).toMatchObject({
      kind: 'workspace',
      form: 'workspace:^version',
      version: { major: 6, minor: 2, patch: 4 },
    });
    expect(parseDependencySpec('workspace:~1.2.0')).toMatchObject({
      kind: 'workspace',
      form: 'workspace:~version',
      version: { major: 1, minor: 2, patch: 0 },
    });
    expect(parseDependencySpec('workspace:1.0.0')).toMatchObject({
      kind: 'workspace',
      form: 'workspace:version',
      version: { major: 1, minor: 0, patch: 0 },
    });
    expect(parseDependencySpec('workspace:@scope/other@^2.1.0')).toMatchObject({
      kind: 'workspace',
      form: 'workspace:^version',
      targetPackage: '@scope/other',
      version: { major: 2, minor: 1, patch: 0 },
    });
    expect(parseDependencySpec('workspace:>=1.0.0')).toMatchObject({
      kind: 'workspace',
      form: 'workspace:invalid',
    });
  });

  it('classifies catalog:, npm: aliases (scoped and unscoped), patch:, file:, link:, and URLs', () => {
    expect(parseDependencySpec('catalog:')).toEqual({
      kind: 'catalog',
      raw: 'catalog:',
      catalogName: 'default',
    });
    expect(parseDependencySpec('catalog:react19')).toEqual({
      kind: 'catalog',
      raw: 'catalog:react19',
      catalogName: 'react19',
    });

    const scopedAlias = parseDependencySpec('npm:@scope/pkg@^3.4.5');
    expect(scopedAlias).toMatchObject({
      kind: 'npm-alias',
      aliasPackage: '@scope/pkg',
      innerRaw: '^3.4.5',
      inner: { kind: 'semver' },
    });

    const bareAlias = parseDependencySpec('npm:oxfmt@0.67.0');
    expect(bareAlias).toMatchObject({
      kind: 'npm-alias',
      aliasPackage: 'oxfmt',
      innerRaw: '0.67.0',
      inner: { kind: 'semver', exact: { major: 0, minor: 67, patch: 0 } },
    });

    expect(parseDependencySpec('patch:pkg@1.0.0#patches/pkg.patch').kind).toBe('protocol');
    expect(parseDependencySpec('file:../local').kind).toBe('protocol');
    expect(parseDependencySpec('link:../linked').kind).toBe('protocol');
    expect(parseDependencySpec('https://example.com/pkg.tgz').kind).toBe('protocol');
  });

  it('computes minimum satisfiable versions and range satisfaction accurately', () => {
    expect(minVersionForExpr('^5.8.0')).toBe('5.8.0');
    expect(minVersionForExpr('~0.67.2')).toBe('0.67.2');
    expect(minVersionForExpr('>=22.13.0 <25.0.0')).toBe('22.13.0');
    expect(minVersionForExpr('>1.2.3 <2.0.0')).toBe('1.2.4');
    expect(minVersionForExpr('^18.2.0 || ^19.0.0')).toBe('18.2.0');
    expect(minVersionForExpr('*')).toBe('0.0.0');
    expect(minVersionForExpr('1.2.x')).toBe('1.2.0');
    expect(minVersionForExpr('1.2.0 - 2.3.0')).toBe('1.2.0');
    expect(minVersionForExpr('>2.0.0 <1.0.0')).toBeUndefined();

    const range = parseSemVerRange('^18.2.0 || ^19.0.0')!;
    expect(satisfiesRange(parseSemVer('18.3.1')!, range)).toBe(true);
    expect(satisfiesRange(parseSemVer('19.1.0')!, range)).toBe(true);
    expect(satisfiesRange(parseSemVer('17.0.2')!, range)).toBe(false);
    expect(satisfiesRange(parseSemVer('19.0.0-rc.1')!, range)).toBe(false);
  });

  it('orders prerelease identifiers according to SemVer 2.0', () => {
    const versions = [
      '1.0.0',
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-2',
      '1.0.0-10',
    ];
    const sorted = versions
      .map((v) => parseSemVer(v)!)
      .toSorted(compareSemVer)
      .map(formatSemVer);
    expect(sorted).toEqual([
      '1.0.0-2',
      '1.0.0-10',
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0',
    ]);
  });
});
