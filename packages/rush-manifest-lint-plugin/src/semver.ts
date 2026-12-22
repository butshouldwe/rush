import type { WorkspaceProtocolForm } from './types.js';

/**
 * Zero-dependency SemVer + pnpm protocol parser (`workspace:`, `catalog:`, `npm:`,
 * `patch:`, `file:`, `link:`, URLs, and full npm semver ranges).
 *
 * Never calls `semver.coerce` blindly on protocol specifiers such as `workspace:*`.
 */

export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
  readonly raw: string;
}

export type ComparatorOp = '=' | '>' | '>=' | '<' | '<=';

export interface SemVerComparator {
  readonly op: ComparatorOp;
  readonly version: SemVer;
}

/** A union (`||`) of conjunctions (space-separated comparators). */
export interface SemVerRange {
  readonly branches: readonly (readonly SemVerComparator[])[];
}

export type ParsedDependencySpec =
  | {
      readonly kind: 'workspace';
      readonly raw: string;
      readonly form: WorkspaceProtocolForm | 'workspace:invalid';
      readonly targetPackage?: string;
      readonly version?: SemVer;
    }
  | {
      readonly kind: 'catalog';
      readonly raw: string;
      readonly catalogName: string;
    }
  | {
      readonly kind: 'npm-alias';
      readonly raw: string;
      readonly aliasPackage: string;
      readonly innerRaw: string;
      readonly inner: ParsedDependencySpec;
    }
  | {
      readonly kind: 'protocol';
      readonly protocol: 'patch' | 'file' | 'link' | 'url';
      readonly raw: string;
    }
  | {
      readonly kind: 'semver';
      readonly raw: string;
      readonly exact: SemVer | undefined;
      readonly range: SemVerRange;
    }
  | {
      readonly kind: 'unparsed';
      readonly raw: string;
    };

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

const STRICT_EXACT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemVer(input: string, strictNoLeadingV = false): SemVer | undefined {
  const trimmed = input.trim();
  const match = (strictNoLeadingV ? STRICT_EXACT_SEMVER_RE : SEMVER_RE).exec(trimmed);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return undefined;
  }
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^(?:0|[1-9]\d*)$/.test(part) ? Number(part) : part))
    : [];
  return { major, minor, patch, prerelease, raw: trimmed };
}

export function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const ap = a.prerelease;
  const bp = b.prerelease;
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return 1;
  if (bp.length === 0) return -1;
  const limit = Math.min(ap.length, bp.length);
  for (let i = 0; i < limit; i++) {
    const ai = ap[i]!;
    const bi = bp[i]!;
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) return ai - bi;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return ap.length - bp.length;
}

export function formatSemVer(v: SemVer): string {
  const base = `${v.major}.${v.minor}.${v.patch}`;
  return v.prerelease.length > 0 ? `${base}-${v.prerelease.join('.')}` : base;
}

function makeVer(
  major: number,
  minor: number,
  patch: number,
  prerelease: readonly (string | number)[] = [],
): SemVer {
  const raw =
    prerelease.length > 0
      ? `${major}.${minor}.${patch}-${prerelease.join('.')}`
      : `${major}.${minor}.${patch}`;
  return { major, minor, patch, prerelease, raw };
}

const ZERO_VER = makeVer(0, 0, 0);

interface PartialVer {
  major: number | 'x';
  minor: number | 'x';
  patch: number | 'x';
  prerelease: readonly (string | number)[];
}

const PARTIAL_RE =
  /^v?(x|X|\*|0|[1-9]\d*)(?:\.(x|X|\*|0|[1-9]\d*)(?:\.(x|X|\*|0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?)?)?$/;

function toPartialPart(raw: string | undefined): number | 'x' {
  if (raw === undefined || raw === 'x' || raw === 'X' || raw === '*') return 'x';
  return Number(raw);
}

function parsePartial(token: string): PartialVer | undefined {
  if (token === '' || token === '*' || token === 'x' || token === 'X') {
    return { major: 'x', minor: 'x', patch: 'x', prerelease: [] };
  }
  const match = PARTIAL_RE.exec(token);
  if (!match) return undefined;
  const major = toPartialPart(match[1]);
  const minor = toPartialPart(match[2]);
  const patch = toPartialPart(match[3]);
  if (major === 'x' && (minor !== 'x' || patch !== 'x')) return undefined;
  if (minor === 'x' && patch !== 'x') return undefined;
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^(?:0|[1-9]\d*)$/.test(part) ? Number(part) : part))
    : [];
  return { major, minor, patch, prerelease };
}

function expandTilde(p: PartialVer): SemVerComparator[] {
  if (p.major === 'x') return [];
  if (p.minor === 'x') {
    return [
      { op: '>=', version: makeVer(p.major, 0, 0) },
      { op: '<', version: makeVer(p.major + 1, 0, 0, [0]) },
    ];
  }
  const lower = makeVer(p.major, p.minor, p.patch === 'x' ? 0 : p.patch, p.prerelease);
  return [
    { op: '>=', version: lower },
    { op: '<', version: makeVer(p.major, p.minor + 1, 0, [0]) },
  ];
}

function expandCaret(p: PartialVer): SemVerComparator[] {
  if (p.major === 'x') return [];
  if (p.minor === 'x') {
    return [
      { op: '>=', version: makeVer(p.major, 0, 0) },
      { op: '<', version: makeVer(p.major + 1, 0, 0, [0]) },
    ];
  }
  if (p.patch === 'x') {
    const upper = p.major === 0 ? makeVer(0, p.minor + 1, 0, [0]) : makeVer(p.major + 1, 0, 0, [0]);
    return [
      { op: '>=', version: makeVer(p.major, p.minor, 0) },
      { op: '<', version: upper },
    ];
  }
  const lower = makeVer(p.major, p.minor, p.patch, p.prerelease);
  let upper: SemVer;
  if (p.major > 0) upper = makeVer(p.major + 1, 0, 0, [0]);
  else if (p.minor > 0) upper = makeVer(0, p.minor + 1, 0, [0]);
  else upper = makeVer(0, 0, p.patch + 1, [0]);
  return [
    { op: '>=', version: lower },
    { op: '<', version: upper },
  ];
}

function expandPlainOrXRange(op: ComparatorOp | '', p: PartialVer): SemVerComparator[] | undefined {
  if (p.major === 'x') {
    return op === '' || op === '=' ? [] : undefined;
  }
  const major = p.major;
  if (p.minor === 'x') {
    if (op === '' || op === '=') {
      return [
        { op: '>=', version: makeVer(major, 0, 0) },
        { op: '<', version: makeVer(major + 1, 0, 0, [0]) },
      ];
    }
    if (op === '>=') return [{ op: '>=', version: makeVer(major, 0, 0) }];
    if (op === '>') return [{ op: '>=', version: makeVer(major + 1, 0, 0) }];
    if (op === '<') return [{ op: '<', version: makeVer(major, 0, 0, [0]) }];
    if (op === '<=') return [{ op: '<', version: makeVer(major + 1, 0, 0, [0]) }];
    return undefined;
  }
  const minor = p.minor;
  if (p.patch === 'x') {
    if (op === '' || op === '=') {
      return [
        { op: '>=', version: makeVer(major, minor, 0) },
        { op: '<', version: makeVer(major, minor + 1, 0, [0]) },
      ];
    }
    if (op === '>=') return [{ op: '>=', version: makeVer(major, minor, 0) }];
    if (op === '>') return [{ op: '>=', version: makeVer(major, minor + 1, 0) }];
    if (op === '<') return [{ op: '<', version: makeVer(major, minor, 0, [0]) }];
    if (op === '<=') return [{ op: '<', version: makeVer(major, minor + 1, 0, [0]) }];
    return undefined;
  }
  const exact = makeVer(major, minor, p.patch, p.prerelease);
  return [{ op: op === '' ? '=' : op, version: exact }];
}

function parseBranch(rawBranch: string): SemVerComparator[] | undefined {
  const normalized = rawBranch.trim().replace(/([><=~^])\s+/g, '$1');
  if (normalized === '' || normalized === '*' || normalized === 'x' || normalized === 'X') {
    return [];
  }

  // Expand hyphen ranges `A - B` before splitting on whitespace.
  const withHyphens = normalized.replace(
    /(\S+)\s+-\s+(\S+)/g,
    (_m, leftRaw: string, rightRaw: string) => `__HYPHEN__(${leftRaw},${rightRaw})`,
  );

  const tokens = withHyphens.split(/\s+/).filter(Boolean);
  const comparators: SemVerComparator[] = [];

  for (const token of tokens) {
    const hyphen = /^__HYPHEN__\(([^,]+),([^)]+)\)$/.exec(token);
    if (hyphen) {
      const left = parsePartial(hyphen[1]!);
      const right = parsePartial(hyphen[2]!);
      if (!left || !right) return undefined;
      if (left.major !== 'x') {
        const lVer = makeVer(
          left.major,
          left.minor === 'x' ? 0 : left.minor,
          left.patch === 'x' ? 0 : left.patch,
          left.prerelease,
        );
        comparators.push({ op: '>=', version: lVer });
      }
      if (right.major !== 'x') {
        if (right.minor === 'x') {
          comparators.push({ op: '<', version: makeVer(right.major + 1, 0, 0, [0]) });
        } else if (right.patch === 'x') {
          comparators.push({ op: '<', version: makeVer(right.major, right.minor + 1, 0, [0]) });
        } else {
          comparators.push({
            op: '<=',
            version: makeVer(right.major, right.minor, right.patch, right.prerelease),
          });
        }
      }
      continue;
    }

    if (token.startsWith('^')) {
      const p = parsePartial(token.slice(1));
      if (!p) return undefined;
      comparators.push(...expandCaret(p));
      continue;
    }
    if (token.startsWith('~')) {
      const p = parsePartial(token.slice(1));
      if (!p) return undefined;
      comparators.push(...expandTilde(p));
      continue;
    }

    const opMatch = /^(>=|<=|>|<|=)?(.*)$/.exec(token);
    if (!opMatch) return undefined;
    const op = (opMatch[1] ?? '') as ComparatorOp | '';
    const p = parsePartial(opMatch[2]!);
    if (!p) return undefined;
    const expanded = expandPlainOrXRange(op, p);
    if (!expanded) return undefined;
    comparators.push(...expanded);
  }

  return comparators;
}

export function parseSemVerRange(raw: string): SemVerRange | undefined {
  const parts = raw.split('||');
  const branches: SemVerComparator[][] = [];
  for (const part of parts) {
    const parsed = parseBranch(part);
    if (!parsed) return undefined;
    branches.push(parsed);
  }
  return branches.length > 0 ? { branches } : undefined;
}

function testComparator(v: SemVer, c: SemVerComparator): boolean {
  const cmp = compareSemVer(v, c.version);
  switch (c.op) {
    case '=':
      return cmp === 0;
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
  }
}

function branchSatisfied(v: SemVer, branch: readonly SemVerComparator[]): boolean {
  for (const c of branch) {
    if (!testComparator(v, c)) return false;
  }
  if (v.prerelease.length > 0) {
    if (branch.length === 0) return false;
    return branch.some(
      (c) =>
        c.version.prerelease.length > 0 &&
        c.version.major === v.major &&
        c.version.minor === v.minor &&
        c.version.patch === v.patch,
    );
  }
  return true;
}

export function satisfiesRange(v: SemVer, range: SemVerRange): boolean {
  return range.branches.some((branch) => branchSatisfied(v, branch));
}

function nextPatchCandidate(v: SemVer): SemVer {
  if (v.prerelease.length > 0) {
    return makeVer(v.major, v.minor, v.patch, [...v.prerelease, 0]);
  }
  return makeVer(v.major, v.minor, v.patch + 1);
}

/**
 * Lowest version that satisfies `range` (equivalent to `semver.minVersion`),
 * or `undefined` when the range is unsatisfiable (e.g. `>2.0.0 <1.0.0`).
 */
export function minVersionOfRange(range: SemVerRange): SemVer | undefined {
  let overallMin: SemVer | undefined;
  for (const branch of range.branches) {
    let candidate: SemVer = ZERO_VER;
    for (const c of branch) {
      if (c.op === '=') {
        if (compareSemVer(c.version, candidate) > 0) candidate = c.version;
      } else if (c.op === '>=') {
        if (compareSemVer(c.version, candidate) > 0) candidate = c.version;
      } else if (c.op === '>') {
        const bumped = nextPatchCandidate(c.version);
        if (compareSemVer(bumped, candidate) > 0) candidate = bumped;
      }
    }
    if (!branchSatisfied(candidate, branch)) continue;
    if (!overallMin || compareSemVer(candidate, overallMin) < 0) {
      overallMin = candidate;
    }
  }
  return overallMin;
}

function parseWorkspaceSpec(rawSpec: string): ParsedDependencySpec {
  const rest = rawSpec.slice('workspace:'.length).trim();
  if (rest === '*') return { kind: 'workspace', raw: rawSpec, form: 'workspace:*' };
  if (rest === '^') return { kind: 'workspace', raw: rawSpec, form: 'workspace:^' };
  if (rest === '~') return { kind: 'workspace', raw: rawSpec, form: 'workspace:~' };

  // Handle workspace:@scope/pkg@^1.0.0 alias syntax in pnpm as well!
  const aliasAt = rest.startsWith('@') ? rest.indexOf('@', 1) : rest.indexOf('@');
  const targetPackage = aliasAt > 0 ? rest.slice(0, aliasAt) : undefined;
  const verPart = aliasAt > 0 ? rest.slice(aliasAt + 1) : rest;

  if (verPart === '*') {
    return { kind: 'workspace', raw: rawSpec, form: 'workspace:*', targetPackage };
  }
  if (verPart === '^') {
    return { kind: 'workspace', raw: rawSpec, form: 'workspace:^', targetPackage };
  }
  if (verPart === '~') {
    return { kind: 'workspace', raw: rawSpec, form: 'workspace:~', targetPackage };
  }
  if (verPart.startsWith('^')) {
    const version = parseSemVer(verPart.slice(1), true);
    if (version) {
      return {
        kind: 'workspace',
        raw: rawSpec,
        form: 'workspace:^version',
        targetPackage,
        version,
      };
    }
  }
  if (verPart.startsWith('~')) {
    const version = parseSemVer(verPart.slice(1), true);
    if (version) {
      return {
        kind: 'workspace',
        raw: rawSpec,
        form: 'workspace:~version',
        targetPackage,
        version,
      };
    }
  }
  const exact = parseSemVer(verPart, true);
  if (exact) {
    return {
      kind: 'workspace',
      raw: rawSpec,
      form: 'workspace:version',
      targetPackage,
      version: exact,
    };
  }
  return { kind: 'workspace', raw: rawSpec, form: 'workspace:invalid', targetPackage };
}

/** Classify any `package.json` dependency specifier safely without throwing. */
export function parseDependencySpec(rawSpec: string, depth = 0): ParsedDependencySpec {
  const trimmed = rawSpec.trim();
  if (trimmed.startsWith('workspace:')) {
    return parseWorkspaceSpec(trimmed);
  }
  if (trimmed.startsWith('catalog:')) {
    const catalogName = trimmed.slice('catalog:'.length).trim() || 'default';
    return { kind: 'catalog', raw: rawSpec, catalogName };
  }
  if (trimmed.startsWith('npm:') && depth < 3) {
    const rest = trimmed.slice('npm:'.length).trim();
    if (rest.length === 0) return { kind: 'unparsed', raw: rawSpec };
    const atIndex = rest.startsWith('@') ? rest.indexOf('@', 1) : rest.indexOf('@');
    const aliasPackage = atIndex > 0 ? rest.slice(0, atIndex) : rest;
    const innerRaw = atIndex > 0 ? rest.slice(atIndex + 1) : '*';
    if (!aliasPackage || aliasPackage === '@') return { kind: 'unparsed', raw: rawSpec };
    return {
      kind: 'npm-alias',
      raw: rawSpec,
      aliasPackage,
      innerRaw,
      inner: parseDependencySpec(innerRaw, depth + 1),
    };
  }
  if (trimmed.startsWith('patch:')) {
    return { kind: 'protocol', protocol: 'patch', raw: rawSpec };
  }
  if (trimmed.startsWith('file:')) {
    return { kind: 'protocol', protocol: 'file', raw: rawSpec };
  }
  if (trimmed.startsWith('link:') || trimmed.startsWith('portal:')) {
    return { kind: 'protocol', protocol: 'link', raw: rawSpec };
  }
  if (
    trimmed.startsWith('git+') ||
    trimmed.startsWith('git://') ||
    trimmed.startsWith('github:') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://')
  ) {
    return { kind: 'protocol', protocol: 'url', raw: rawSpec };
  }

  const exact = parseSemVer(trimmed, true);
  const range = parseSemVerRange(trimmed);
  if (range) {
    return { kind: 'semver', raw: rawSpec, exact, range };
  }
  return { kind: 'unparsed', raw: rawSpec };
}
