import { describe, expect, it } from 'vitest';
import { FallowRushError } from './errors.js';
import { compareOrdinal } from './order.js';
import {
  attributePath,
  buildRollup,
  degradedAnalyses,
  findingsFromCheck,
  RUSH_PLUMBING,
  UNATTRIBUTED,
} from './rollup.js';
import type { FallowCheckSection, RushProject, WorkspaceDiagnosticEntry } from './types.js';
import type { BuildRollupInput } from './rollup.js';

const projects: RushProject[] = [
  { packageName: 'lib-b', projectFolder: 'projects/lib-b' },
  { packageName: 'lib-c', projectFolder: 'projects/lib-c' },
  { packageName: 'lib-d', projectFolder: 'projects/lib-d' },
  { packageName: 'web-app', projectFolder: 'projects/web-app' },
];

function emptyCheck(): FallowCheckSection {
  return {
    total_issues: 0,
    summary: {},
    unused_files: [],
    unused_exports: [],
    unused_dependencies: [],
    circular_dependencies: [],
  };
}

/** Shaped like fallow 3.3.0's real fixture output (B1 probe). */
function rootCheck(): FallowCheckSection {
  return {
    ...emptyCheck(),
    total_issues: 4,
    unused_files: ['common/scripts/install-run.js', 'common/scripts/install-run-rush.js'],
    unused_exports: [{ path: 'projects/lib-b/src/index.js', export_name: 'deadHelper', line: 8 }],
    circular_dependencies: [
      {
        files: ['projects/lib-c/src/index.js', 'projects/lib-d/src/index.js'],
        is_cross_package: true,
      },
    ],
  };
}

describe('attributePath', () => {
  it('maps project folders to package names', () => {
    expect(attributePath('projects/web-app/src/index.js', projects)).toBe('web-app');
    expect(attributePath('projects/lib-b/package.json', projects)).toBe('lib-b');
  });
  it('sends common/* to the rush plumbing bucket', () => {
    expect(attributePath('common/scripts/install-run.js', projects)).toBe(RUSH_PLUMBING);
    expect(attributePath('common/temp/package.json', projects)).toBe(RUSH_PLUMBING);
  });
  it('leaves unknown paths unattributed', () => {
    expect(attributePath('tools/random.js', projects)).toBe(UNATTRIBUTED);
  });
  it('does not confuse folder prefixes (projects/lib-b2 is not lib-b)', () => {
    expect(attributePath('projects/lib-b2/src/x.js', projects)).toBe(UNATTRIBUTED);
  });
  it('attributes nested project folders by longest prefix regardless of rush.json order', () => {
    const nestedOuterFirst: RushProject[] = [
      { packageName: 'outer-web', projectFolder: 'apps/web' },
      { packageName: 'inner-widget', projectFolder: 'apps/web/packages/widget' },
    ];
    expect(attributePath('apps/web/packages/widget/src/index.ts', nestedOuterFirst)).toBe(
      'inner-widget',
    );
    expect(attributePath('apps/web/src/app.tsx', nestedOuterFirst)).toBe('outer-web');
    expect(attributePath('apps/web/packages/other/src/x.ts', nestedOuterFirst)).toBe('outer-web');

    const nestedInnerFirst = nestedOuterFirst.toReversed();
    expect(attributePath('apps/web/packages/widget/src/index.ts', nestedInnerFirst)).toBe(
      'inner-widget',
    );
    expect(attributePath('apps/web/src/app.tsx', nestedInnerFirst)).toBe('outer-web');
  });
});

describe('findingsFromCheck', () => {
  it('attributes a cross-package cycle to every involved project', () => {
    const findings = findingsFromCheck(rootCheck(), projects, 'root-pass');
    const cycles = findings.filter((f) => f.type === 'circular-dependency');
    expect(cycles.map((c) => c.project).toSorted()).toEqual(['lib-c', 'lib-d']);
    expect(cycles[0]?.crossProject).toEqual(['lib-c', 'lib-d']);
  });

  it('normalizes backslash separators at ingestion (Windows-emitted paths)', () => {
    const check: FallowCheckSection = {
      ...emptyCheck(),
      unused_files: ['projects\\web-app\\src\\orphan.js'],
    };
    const findings = findingsFromCheck(check, projects, 'root-pass');
    expect(findings[0]?.project).toBe('web-app');
    expect(findings[0]?.path).toBe('projects/web-app/src/orphan.js');
  });

  it('tolerates a malformed circular-dependency entry missing its files array', () => {
    // fallow output is external (post-cutoff tool); a cycle entry without
    // `files` must not crash the whole scan with a raw TypeError.
    const check: FallowCheckSection = {
      ...emptyCheck(),
      circular_dependencies: [{ is_cross_package: true } as unknown as { files: string[] }],
    };
    expect(() => findingsFromCheck(check, projects, 'root-pass')).not.toThrow();
    expect(findingsFromCheck(check, projects, 'root-pass')).toEqual([]);
  });

  it('maps the four pinned Fallow 3.6 categories into attributed findings', () => {
    const check: FallowCheckSection = {
      ...emptyCheck(),
      unresolved_imports: [{ path: 'projects/web-app/src/index.ts', specifier: './missing' }],
      unused_class_members: [
        {
          path: 'projects/lib-b/src/service.ts',
          parent_name: 'Service',
          member_name: 'legacy',
        },
      ],
      duplicate_exports: [
        {
          export_name: 'Config',
          locations: [
            { path: 'projects/lib-c/src/config.ts' },
            { path: 'projects/lib-d/src/config.ts' },
          ],
        },
      ],
      boundary_violations: [
        {
          from_path: 'projects/web-app/src/ui.ts',
          to_path: 'projects/lib-b/src/internal.ts',
          from_zone: 'ui',
          to_zone: 'internal',
          import_specifier: 'lib-b/internal',
        },
      ],
    };
    const findings = findingsFromCheck(check, projects, 'root-pass');
    expect(findings.map((finding) => finding.type).toSorted()).toEqual([
      'boundary-violation',
      'duplicate-export',
      'duplicate-export',
      'unresolved-import',
      'unused-class-member',
    ]);
    expect(findings.find((finding) => finding.type === 'unresolved-import')?.project).toBe(
      'web-app',
    );
  });
});

describe('buildRollup (the fixture acceptance shape)', () => {
  const rollup = buildRollup({
    fallowVersion: '3.3.0',
    gitSha: 'a'.repeat(40),
    changedSince: null,
    projectsFilter: null,
    projects,
    // dupes/health shaped like real fallow 3.3.0 (see rollup.realoutput.test.ts)
    rootPass: {
      kind: 'combined',
      check: rootCheck(),
      dupes: {
        clone_groups: [],
        clone_families: [],
        stats: { clone_groups: 0, duplication_percentage: 0 },
      },
      health: { summary: { files_analyzed: 4, coverage_model: 'static_estimated' } },
    },
    projectPasses: new Map([
      [
        'web-app',
        {
          ...emptyCheck(),
          total_issues: 2,
          unused_dependencies: [
            { package_name: 'mri', path: 'package.json', location: 'dependencies' },
          ],
          unused_exports: [{ path: 'src/index.js', export_name: 'main' }], // must be discarded
        },
      ],
    ]),
  });

  it('finds the three planted flaws, attributed to the right projects', () => {
    const byProject = new Map(rollup.projects.map((p) => [p.project, p]));
    expect(byProject.get('lib-b')?.findings.map((f) => f.type)).toEqual(['unused-export']);
    expect(byProject.get('web-app')?.findings.map((f) => f.type)).toEqual(['unused-dependency']);
    expect(byProject.get('lib-c')?.findings.map((f) => f.type)).toEqual(['circular-dependency']);
    expect(byProject.get('lib-d')?.findings.map((f) => f.type)).toEqual(['circular-dependency']);
  });

  it('discards reachability findings from the per-project pass (false-positive-prone)', () => {
    const webApp = rollup.projects.find((p) => p.project === 'web-app');
    expect(webApp?.findings.some((f) => f.type === 'unused-export')).toBe(false);
  });

  it('rebases per-project paths onto the project folder', () => {
    const webApp = rollup.projects.find((p) => p.project === 'web-app');
    expect(webApp?.findings[0]?.path).toBe('projects/web-app/package.json');
  });

  it('excludes rush plumbing from projects but reports it monorepo-wide', () => {
    expect(rollup.monorepo.rushPlumbing).toHaveLength(2);
    expect(rollup.monorepo.rushPlumbing.every((f) => f.project === RUSH_PLUMBING)).toBe(true);
    const allProjectFindings = rollup.projects.flatMap((p) => p.findings);
    expect(allProjectFindings.some((f) => f.path.startsWith('common/'))).toBe(false);
  });

  it('counts distinct problems in the monorepo totals (one cycle = one finding)', () => {
    // 1 dead export + 1 unused dep + 1 cycle. The cycle still appears in BOTH
    // lib-c's and lib-d's project rollups (per-project attribution), but the
    // monorepo aggregate must not double-count a single problem.
    expect(rollup.monorepo.totalFindings).toBe(3);
    expect(rollup.monorepo.byType).toEqual({
      'unused-export': 1,
      'unused-dependency': 1,
      'circular-dependency': 1,
    });
  });

  it('orders findings deterministically', () => {
    const keys = rollup.projects.flatMap((p) => p.findings).map((f) => [f.project, f.type, f.path]);
    const byKey = (a: string[], b: string[]): number =>
      compareOrdinal(a[0]!, b[0]!) || compareOrdinal(a[1]!, b[1]!) || compareOrdinal(a[2]!, b[2]!);
    expect(keys).toEqual(keys.toSorted(byKey));
  });

  it('accounts for both passes: reachability entries of a project pass are excluded, counted', () => {
    expect(rollup.monorepo.accounting).toEqual({
      rootPass: { total: 4, mapped: 4, unsupported: 0, excluded: 0, inherited: 0 },
      projectPasses: { total: 2, mapped: 1, unsupported: 0, excluded: 1, inherited: 0 },
    });
  });

  it('surfaces nonempty unmapped categories under monorepo.unsupported', () => {
    const unsupportedRollup = buildRollup({
      fallowVersion: '3.54.0',
      gitSha: 'a'.repeat(40),
      changedSince: null,
      projectsFilter: null,
      projects,
      rootPass: {
        ...emptyCheck(),
        total_issues: 2,
        summary: { policy_violations: 2 },
        policy_violations: [{ path: 'one' }, { path: 'two' }],
      },
      projectPasses: new Map(),
    });
    expect(unsupportedRollup.monorepo.unsupported).toEqual([
      { category: 'policy_violations', count: 2 },
    ]);
    expect(unsupportedRollup.monorepo.accounting.rootPass).toEqual({
      total: 2,
      mapped: 0,
      unsupported: 2,
      excluded: 0,
      inherited: 0,
    });
  });

  it('fails when fallow counts findings the plugin cannot see (accounting invariant)', () => {
    // fallow's summary folds devDependencies into unused_dependencies, so a
    // count read from the summary is not a category count: only entries in
    // category arrays are, and they must add up to total_issues.
    const build = (rootPass: FallowCheckSection) => () =>
      buildRollup({
        fallowVersion: '3.54.0',
        gitSha: 'a'.repeat(40),
        changedSince: null,
        projectsFilter: null,
        projects,
        rootPass,
        projectPasses: new Map(),
      });
    expect(build({ ...emptyCheck(), total_issues: 3, summary: { unlisted_binaries: 3 } })).toThrow(
      /root pass: fallow counted 3 finding\(s\), but its categories hold 0/,
    );
    expect(
      build({ ...emptyCheck(), total_issues: 1, brand_new_category: [{ path: 'x' }] }),
    ).toThrow(/other arrays in the output: brand_new_category \(1\)/);
    try {
      build({ ...emptyCheck(), total_issues: 1 })();
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(FallowRushError);
      expect((error as FallowRushError).code).toBe('FALLOW_RUSH_ACCOUNTING_MISMATCH');
      expect((error as FallowRushError).exitCode).toBe(1);
    }
  });

  it('maps unused dev and optional dependencies and attributes unlisted ones by import site', () => {
    const findings = findingsFromCheck(
      {
        ...emptyCheck(),
        total_issues: 3,
        unused_dev_dependencies: [
          { package_name: 'is-odd', path: 'projects/web-app/package.json' },
        ],
        unused_optional_dependencies: [
          { package_name: 'fsevents', path: 'projects/lib-b/package.json' },
        ],
        unlisted_dependencies: [
          {
            package_name: 'chalk',
            imported_from: [
              { path: 'projects/lib-c/src/a.js', line: 1, col: 0 },
              { path: 'projects/lib-c/src/b.js', line: 1, col: 0 },
            ],
          },
        ],
      },
      projects,
      'root-pass',
    );
    expect(findings).toEqual([
      {
        type: 'unused-dev-dependency',
        project: 'web-app',
        path: 'projects/web-app/package.json',
        detail: 'devDependency `is-odd` is declared but never imported',
        source: 'root-pass',
      },
      {
        type: 'unused-optional-dependency',
        project: 'lib-b',
        path: 'projects/lib-b/package.json',
        detail: 'optionalDependency `fsevents` is declared but never imported',
        source: 'root-pass',
      },
      {
        type: 'unlisted-dependency',
        project: 'lib-c',
        path: 'projects/lib-c/src/a.js',
        detail: '`chalk` is imported but not declared in package.json (2 import sites)',
        source: 'root-pass',
      },
    ]);
  });

  it('keeps only in-scope project-pass entries when given the root file set', () => {
    const scoped = buildRollup({
      fallowVersion: '3.54.0',
      gitSha: 'a'.repeat(40),
      changedSince: null,
      projectsFilter: null,
      projects,
      rootPass: emptyCheck(),
      projectPasses: new Map([
        [
          'web-app',
          {
            ...emptyCheck(),
            total_issues: 5,
            unused_dependencies: [
              { package_name: 'mri', path: 'package.json' },
              { package_name: 'lodash', path: 'fixtures/bad/package.json' },
            ],
            unlisted_dependencies: [
              { package_name: 'kept', imported_from: [{ path: 'src/index.js' }] },
              { package_name: 'ignored', imported_from: [{ path: 'fixtures/bad/index.js' }] },
            ],
            type_only_dependencies: [{ package_name: 'nested', path: 'fixtures/bad/package.json' }],
          },
        ],
      ]),
      rootFiles: new Set(['projects/web-app/src/index.js']),
    });
    const webApp = scoped.projects.find((p) => p.project === 'web-app')!;
    expect(webApp.findings.map((f) => `${f.type} ${f.path}`)).toEqual([
      'unlisted-dependency projects/web-app/src/index.js',
      'unused-dependency projects/web-app/package.json',
    ]);
    expect(scoped.monorepo.unsupported).toEqual([]);
    expect(scoped.monorepo.accounting.projectPasses).toEqual({
      total: 5,
      mapped: 2,
      unsupported: 0,
      excluded: 3,
      inherited: 0,
    });
  });
});

describe('buildRollup with a base (introduced findings only)', () => {
  const base = {
    ref: 'origin/main',
    mergeBase: 'b'.repeat(40),
    scope: { changedFiles: 1, projectPasses: ['lib-b'], unclaimedFiles: [] },
  };
  const flagged = (introduced: boolean, export_name: string) => ({
    path: 'projects/lib-b/src/index.js',
    export_name,
    introduced,
  });
  // Entries are written loosely (with or without `introduced`) and cast at
  // the boundary, as fallow's JSON arrives.
  const input = (rootUnused: unknown[], webAppDeps: unknown[]): BuildRollupInput => ({
    fallowVersion: '3.54.0',
    gitSha: 'a'.repeat(40),
    changedSince: null,
    projectsFilter: null,
    projects,
    base,
    rootPass: {
      kind: 'audit',
      check: {
        ...emptyCheck(),
        total_issues: rootUnused.length,
        unused_exports: rootUnused as FallowCheckSection['unused_exports'],
      },
      dupes: null,
      health: null,
    },
    projectPasses: new Map([
      [
        'web-app',
        {
          ...emptyCheck(),
          total_issues: webAppDeps.length,
          unused_dependencies: webAppDeps as FallowCheckSection['unused_dependencies'],
        },
      ],
    ]),
  });

  it('reports introduced entries and counts the rest as inherited', () => {
    const rollup = buildRollup(
      input(
        [flagged(true, 'planted'), flagged(false, 'deadHelper')],
        [
          {
            package_name: 'mri',
            path: 'package.json',
            location: 'dependencies',
            introduced: false,
          },
        ],
      ),
    );
    expect(rollup.base).toEqual(base);
    expect(rollup.projects.flatMap((p) => p.findings).map((f) => f.detail)).toEqual([
      expect.stringContaining('planted'),
    ]);
    expect(rollup.monorepo.totalFindings).toBe(1);
    expect(rollup.monorepo.accounting).toEqual({
      rootPass: { total: 2, mapped: 1, unsupported: 0, excluded: 0, inherited: 1 },
      projectPasses: { total: 1, mapped: 0, unsupported: 0, excluded: 0, inherited: 1 },
    });
  });

  it('only inherited findings make a report with nothing in it', () => {
    const rollup = buildRollup(input([flagged(false, 'deadHelper')], []));
    expect(rollup.monorepo.totalFindings).toBe(0);
    expect(rollup.monorepo.accounting.rootPass.inherited).toBe(1);
  });

  it('refuses an entry with no introduced flag rather than counting it as inherited', () => {
    expect(() =>
      buildRollup(input([{ path: 'projects/lib-b/src/index.js', export_name: 'x' }], [])),
    ).toThrow(/root pass: a "unused_exports" entry has no "introduced" flag/);
    expect(() =>
      buildRollup(
        input([], [{ package_name: 'mri', path: 'package.json', location: 'dependencies' }]),
      ),
    ).toThrow(/has no "introduced" flag/);
  });

  it('reads no introduced flags without a base', () => {
    const rollup = buildRollup({ ...input([flagged(false, 'deadHelper')], []), base: null });
    expect(rollup.base).toBeNull();
    expect(rollup.monorepo.totalFindings).toBe(1);
    expect(rollup.monorepo.accounting.rootPass.inherited).toBe(0);
  });
});

describe('ordering is ordinal, not locale-sensitive', () => {
  it('compareOrdinal orders by UTF-16 code unit', () => {
    // localeCompare puts lowercase first and folds case; ordinal order puts
    // every uppercase ASCII letter before every lowercase one.
    expect(['b', 'a', 'B', 'A', '_', '-'].toSorted(compareOrdinal)).toEqual([
      '-',
      'A',
      'B',
      '_',
      'a',
      'b',
    ]);
    expect(compareOrdinal('x', 'x')).toBe(0);
  });

  it('sorts projects, types and paths the same in every locale', () => {
    const mixed: RushProject[] = [
      { packageName: 'alpha', projectFolder: 'projects/alpha' },
      { packageName: 'Zeta', projectFolder: 'projects/Zeta' },
    ];
    const rollup = buildRollup({
      fallowVersion: '3.54.0',
      gitSha: 'a'.repeat(40),
      changedSince: null,
      projectsFilter: null,
      projects: mixed,
      rootPass: {
        kind: 'combined',
        check: {
          ...emptyCheck(),
          total_issues: 3,
          unused_exports: [
            { path: 'projects/alpha/src/b.js', export_name: 'one' },
            { path: 'projects/alpha/src/B.js', export_name: 'two' },
            { path: 'projects/Zeta/src/index.js', export_name: 'three' },
          ],
        },
        dupes: null,
        health: null,
      },
      projectPasses: new Map(),
    });
    expect(rollup.projects.map((p) => p.project)).toEqual(['Zeta', 'alpha']);
    const alpha = rollup.projects.find((p) => p.project === 'alpha')!;
    expect(alpha.findings.map((f) => f.path)).toEqual([
      'projects/alpha/src/B.js',
      'projects/alpha/src/b.js',
    ]);
  });
});

/** fallow's own text for the diagnostic (a Rush-layout fixture run with no install), the same in
 * 3.55.0, 3.57.0 and 3.58.0. */
const NODE_MODULES_MISSING =
  "'node_modules' does not exist. Package exports and conditional exports cannot be read, " +
  'framework plugins that activate on an installed package stay inactive, and dependency ' +
  'classification degrades, so imports and dependencies can be misreported. Run npm install / ' +
  'pnpm install / yarn / bun install first.';

function missing(where = 'node_modules'): WorkspaceDiagnosticEntry {
  return {
    path: where,
    kind: 'node-modules-missing',
    message: NODE_MODULES_MISSING,
    degrades_analysis: true,
  };
}
const NOT_CONFIGURED: WorkspaceDiagnosticEntry = {
  path: '.',
  kind: 'boundaries-not-configured',
  message: 'No architecture boundaries are configured.',
};

describe('degradedAnalyses (fallow workspace_diagnostics)', () => {
  it('keeps what degrades a pass and leaves out the Rush root, which never has node_modules', () => {
    const malformed: WorkspaceDiagnosticEntry = {
      path: 'projects/lib-b/package.json',
      kind: 'malformed-package-json',
      message: 'package.json could not be parsed; fix the JSON syntax.',
      degrades_analysis: true,
    };
    const degraded = degradedAnalyses(
      { kind: 'combined', workspace_diagnostics: [missing(), NOT_CONFIGURED, malformed] },
      new Map([
        ['web-app', { total_issues: 0, workspace_diagnostics: [missing(), NOT_CONFIGURED] }],
        ['lib-b', { total_issues: 0, workspace_diagnostics: [NOT_CONFIGURED] }],
      ]),
      projects,
    );
    expect(degraded).toEqual([
      {
        project: null,
        kind: 'malformed-package-json',
        path: 'projects/lib-b/package.json',
        message: malformed.message,
      },
      {
        project: 'web-app',
        kind: 'node-modules-missing',
        path: 'projects/web-app/node_modules',
        message: NODE_MODULES_MISSING,
      },
    ]);
  });

  it('reads an audit dead-code section, as an introduced-only run hands it over, once per entry', () => {
    const root = {
      kind: 'audit',
      check: { total_issues: 0, workspace_diagnostics: [missing('projects/lib-c/node_modules')] },
      dupes: null,
      health: null,
    };
    const project = {
      total_issues: 0,
      workspace_diagnostics: [missing(), missing()],
    };
    expect(
      degradedAnalyses(root, new Map([['lib-d', project]]), projects).map(
        (d) => `${d.project ?? 'root'} ${d.path}`,
      ),
    ).toEqual(['root projects/lib-c/node_modules', 'lib-d projects/lib-d/node_modules']);
  });

  it('leaves out node-modules-missing for a project that declares no dependencies, and only that', () => {
    const malformed: WorkspaceDiagnosticEntry = {
      path: 'tsconfig.json',
      kind: 'malformed-tsconfig',
      message: 'Fix the JSONC.',
      degrades_analysis: true,
    };
    const passes = new Map([
      ['web-app', { total_issues: 0, workspace_diagnostics: [missing(), malformed] }],
      ['lib-b', { total_issues: 0, workspace_diagnostics: [missing()] }],
    ]);
    const root = { kind: 'combined' as const, workspace_diagnostics: [] };
    const described = (without: Set<string>): string[] =>
      degradedAnalyses(root, passes, projects, without).map((d) => `${d.project} ${d.kind}`);
    // pnpm creates no node_modules for web-app here: its missing folder is expected.
    expect(described(new Set(['web-app']))).toEqual([
      'lib-b node-modules-missing',
      'web-app malformed-tsconfig',
    ]);
    // Control: when web-app declares dependencies, its missing node_modules is reported.
    expect(described(new Set())).toEqual([
      'lib-b node-modules-missing',
      'web-app malformed-tsconfig',
      'web-app node-modules-missing',
    ]);
  });

  it('leaves out a shallow clone, which degrades only churn and hotspots, and keeps an unknown kind', () => {
    const shallow: WorkspaceDiagnosticEntry = {
      path: '.',
      kind: 'shallow-clone',
      message: 'This is a shallow clone, so churn covers only the fetched history.',
      degrades_analysis: true,
    };
    // A degrading kind this build does not know, as a later fallow could add one.
    const later = { ...shallow, kind: 'some-later-kind' } as unknown as WorkspaceDiagnosticEntry;
    const kinds = degradedAnalyses(
      { kind: 'combined', workspace_diagnostics: [shallow, later] },
      new Map([['web-app', { total_issues: 0, workspace_diagnostics: [shallow] }]]),
      projects,
    ).map((d) => `${d.project ?? 'root'} ${d.kind}`);
    expect(kinds).toEqual(['root some-later-kind']);
  });

  it('buildRollup records them under monorepo.degraded, and leaves the field out when there are none', () => {
    const input: BuildRollupInput = {
      fallowVersion: '3.58.0',
      gitSha: 'a'.repeat(40),
      changedSince: null,
      projectsFilter: null,
      projects,
      rootPass: { kind: 'combined', check: emptyCheck(), workspace_diagnostics: [missing()] },
      projectPasses: new Map([
        ['web-app', { ...emptyCheck(), workspace_diagnostics: [missing()] }],
      ]),
    };
    expect(buildRollup(input).monorepo.degraded).toEqual([
      {
        project: 'web-app',
        kind: 'node-modules-missing',
        path: 'projects/web-app/node_modules',
        message: NODE_MODULES_MISSING,
      },
    ]);
    const clean = buildRollup({
      ...input,
      projectPasses: new Map([
        ['web-app', { ...emptyCheck(), workspace_diagnostics: [NOT_CONFIGURED] }],
      ]),
    });
    expect(clean.monorepo).not.toHaveProperty('degraded');
  });
});
