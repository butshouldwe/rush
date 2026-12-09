import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  classifyPnpmGenerator,
  firstLineOfError,
  generateSbom,
  resolvePnpm,
  selectPackageRoots,
  shippedProjectInfos,
  windowsQuote,
  type CommandRunner,
} from './generate.js';
import { compareOrdinal as compareCodePoints } from './identity.js';
import type { CdxBom, DeployScenario, ExtractorMetadata, RushRepo } from './types.js';

/**
 * The fallback ladder state machine (PRD §5.2 / §7), driven with an injected
 * command runner so every rung transition is exercised deterministically —
 * without spawning pnpm or cdxgen.
 */

let tmp: string;
let targetFolder: string;
let trustedToolsDir: string;
let originalPath: string | undefined;
let meta: ExtractorMetadata;

const scenario: DeployScenario = {
  name: 'web',
  configPath: '(test)',
  deploymentProjectNames: ['web-app'],
  includeDevDependencies: false,
};

function repo(): RushRepo {
  return { rushJsonFolder: tmp, pnpmVersion: '11.11.0', projects: [] };
}

type Result = { status: number; stdout: string; stderr: string };
const ok = (stdout: string): Result => ({ status: 0, stdout, stderr: '' });
const fail = (stderr: string): Result => ({ status: 1, stdout: '', stderr });

/** A complete single-document BOM (what rung 1 / rung 3 emit). */
function singleBom(rootName: string, componentNames: string[]): string {
  const bom: CdxBom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: { component: { type: 'application', name: rootName, version: '1.0.0' } },
    components: componentNames.map((name) => ({
      type: 'library',
      name,
      version: '1.0.0',
      purl: `pkg:npm/${name}@1.0.0`,
      'bom-ref': `pkg:npm/${name}@1.0.0`,
    })),
    dependencies: [],
  };
  return JSON.stringify(bom);
}

/** One line of pnpm `sbom --split` NDJSON (what rung 2 emits, per package). */
function splitLine(rootName: string, components: Array<[string, string]> = []): string {
  const bom: CdxBom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: {
      component: {
        type: 'library',
        name: rootName,
        version: '1.0.0',
        purl: `pkg:npm/${rootName}@1.0.0`,
        'bom-ref': `pkg:npm/${rootName}@1.0.0`,
      },
    },
    components: components.map(([name, version]) => ({
      type: 'library',
      name,
      version,
      purl: `pkg:npm/${name}@${version}`,
      'bom-ref': `pkg:npm/${name}@${version}`,
    })),
    dependencies: [
      {
        ref: `pkg:npm/${rootName}@1.0.0`,
        dependsOn: components.map(([name, version]) => `pkg:npm/${name}@${version}`),
      },
    ],
  };
  return JSON.stringify(bom);
}

/** Write a file into the deploy folder and list it in extractor-metadata.json
 * `files`, as Rush's package extractor does for every file it copies. */
function deployFile(
  relativePath: string,
  content: string,
  deploy = targetFolder,
  into = meta,
): void {
  const file = path.join(deploy, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  into.files = [...(into.files ?? []), relativePath];
}

/** Materialize a third-party package where rush deploy puts it: pnpm's virtual
 * store under common/temp (scoped names use `+` in the store folder name). */
function materializeDeployedPackage(
  name: string,
  version: string,
  extra: Record<string, string> = {},
  deploy = targetFolder,
  into = meta,
): string {
  const root = `common/temp/node_modules/.pnpm/${name.replace('/', '+')}@${version}/node_modules/${name}`;
  deployFile(`${root}/package.json`, JSON.stringify({ name, version }), deploy, into);
  for (const [file, content] of Object.entries(extra))
    deployFile(`${root}/${file}`, content, deploy, into);
  return root;
}

function writeTestTool(dir: string, name: string, content: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, process.platform === 'win32' ? `${name}.cmd` : name);
  fs.writeFileSync(file, content);
  if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
  return file;
}

/** Valid rung-2 output: one split per shipped project. */
const rung2Ok = ok([splitLine('web-app'), splitLine('lib-a')].join('\n'));

interface Handlers {
  /** What `<pnpm> --version` prints, per resolved binary. Default 11.11.0. */
  pnpmVersion?: (bin: string) => Result;
  rung1?: () => Result;
  rung2?: () => Result;
  cdxgenVersion?: () => Result;
  cdxgen?: (outFile: string) => Result;
}

/** Dispatch injected results by inspecting the command the ladder would spawn. */
function runner(handlers: Handlers): CommandRunner {
  return (cmd) => {
    const tool = path.basename(cmd.bin).toLowerCase();
    if (tool.startsWith('cdxgen') && cmd.args.includes('--version')) {
      return handlers.cdxgenVersion?.() ?? fail('cdxgen: command not found');
    }
    if (tool.startsWith('cdxgen')) {
      const outFile = cmd.args[cmd.args.indexOf('-o') + 1]!;
      return handlers.cdxgen?.(outFile) ?? fail('cdxgen run not stubbed');
    }
    if (cmd.args.length === 1 && cmd.args[0] === '--version') {
      return handlers.pnpmVersion?.(cmd.bin) ?? ok('11.11.0\n');
    }
    if (cmd.args.includes('--split')) return handlers.rung2?.() ?? fail('rung 2 not stubbed');
    if (cmd.args.includes('--ignore-workspace'))
      return handlers.rung1?.() ?? fail('rung 1 not stubbed');
    return fail(`unexpected command: ${cmd.bin} ${cmd.args.join(' ')}`);
  };
}

beforeEach(() => {
  originalPath = process.env.PATH;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbom-rush-generate-'));
  // rung 2 prechecks that Rush's generated workspace and its v9 lockfile exist
  fs.mkdirSync(path.join(tmp, 'common', 'temp'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'common', 'temp', 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\n\nimporters: {}\n",
  );
  targetFolder = path.join(tmp, 'deploy');
  trustedToolsDir = path.join(tmp, 'trusted-tools');
  const inertTool = process.platform === 'win32' ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n';
  writeTestTool(trustedToolsDir, 'pnpm', inertTool);
  writeTestTool(trustedToolsDir, 'cdxgen', inertTool);
  process.env.PATH = trustedToolsDir;
  meta = {
    mainProjectName: 'web-app',
    projects: [
      { projectName: 'web-app', path: 'projects/web-app' },
      { projectName: 'lib-a', path: 'projects/lib-a' },
    ],
    files: [],
  };
  deployFile(
    'projects/web-app/package.json',
    JSON.stringify({ name: 'web-app', version: '1.0.0', dependencies: { 'lib-a': 'workspace:*' } }),
  );
  deployFile('projects/lib-a/package.json', JSON.stringify({ name: 'lib-a', version: '1.0.0' }));
});
afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('generateSbom ladder', () => {
  it('records every rung as unavailable when pnpm is blocked and cdxgen is absent', () => {
    const outcome = generateSbom(repo(), scenario, targetFolder, meta, 'pnpm blocked', runner({}));
    expect(outcome.bom).toBeUndefined();
    expect(outcome.rung).toBeUndefined();
    expect(outcome.attempts.map((a) => [a.rung, a.outcome])).toEqual([
      [1, 'unavailable'],
      [2, 'unavailable'],
      [3, 'unavailable'],
    ]);
  });

  it('falls through a non-zero rung 1 to a successful rung 2', () => {
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBe(2);
    expect(outcome.bom?.metadata?.component?.name).toBe('web-app');
    expect(outcome.attempts.find((a) => a.rung === 1)?.outcome).toBe('failed');
    expect(outcome.attempts.find((a) => a.rung === 2)?.outcome).toBe('succeeded');
  });

  it('rejects a workspace dependency version that is not materialized in the deployment', () => {
    // rush deploy ships no lockfile, so the selected deployment's materialized
    // package files are the binding evidence. The app version is deliberately
    // unchanged while the workspace split attests a newer third-party version.
    materializeDeployedPackage('ms', '2.1.3');
    const workspaceSplits = ok(
      [splitLine('web-app', [['ms', '2.1.4']]), splitLine('lib-a')].join('\n'),
    );

    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => workspaceSplits }),
    );

    expect(outcome.bom).toBeUndefined();
    const rung2 = outcome.attempts.find((a) => a.rung === 2);
    expect(rung2?.outcome).toBe('failed');
    expect(rung2?.detail).toMatch(/ms@2\.1\.4.*not materialized.*selected deploy output/s);
  });

  it('rejects rung 2 when it omits a package materialized in the deployment', () => {
    materializeDeployedPackage('left-pad', '1.3.0');

    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => rung2Ok }),
    );

    expect(outcome.bom).toBeUndefined();
    const rung2 = outcome.attempts.find((attempt) => attempt.rung === 2);
    expect(rung2?.outcome).toBe('failed');
    expect(rung2?.detail).toMatch(
      /selected deploy output contains left-pad@1\.3\.0.*not reported/s,
    );
  });

  it('rejects rung 2 when a non-main shipped project has no generator split', () => {
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({
        rung1: () => fail('ERR_PNPM_NO_LOCKFILE'),
        rung2: () => ok(splitLine('web-app')),
      }),
    );

    expect(outcome.bom).toBeUndefined();
    const rung2 = outcome.attempts.find((a) => a.rung === 2);
    expect(rung2?.outcome).toBe('failed');
    expect(rung2?.detail).toMatch(/no SBOM.*shipped project.*lib-a/s);
  });

  it('falls through rung 2 when a shipped split has no root version', () => {
    const versionless = JSON.parse(splitLine('lib-a')) as CdxBom;
    delete versionless.metadata?.component?.version;

    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({
        rung1: () => fail('ERR_PNPM_NO_LOCKFILE'),
        rung2: () => ok([splitLine('web-app'), JSON.stringify(versionless)].join('\n')),
        cdxgenVersion: () => ok('12.7.1'),
        cdxgen: (outFile) => {
          fs.writeFileSync(outFile, singleBom('web-app', ['lib-a']));
          return ok('');
        },
      }),
    );

    expect(outcome.rung).toBe(3);
    expect(outcome.attempts.find((attempt) => attempt.rung === 2)).toMatchObject({
      outcome: 'failed',
    });
    expect(outcome.attempts.find((attempt) => attempt.rung === 2)?.detail).toMatch(
      /version skew.*lib-a.*1\.0\.0.*missing version/s,
    );
  });

  it('does not throw when rung 1 exits 0 with unparseable JSON — records it and continues', () => {
    // Regression guard: an exit-0 rung emitting malformed JSON must be recorded
    // as a failed attempt and let the ladder proceed, not abort the scenario.
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => ok('{ not valid json at all'), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBe(2);
    const rung1 = outcome.attempts.find((a) => a.rung === 1);
    expect(rung1?.outcome).toBe('failed');
    expect(rung1?.detail).toMatch(/unparseable/);
  });

  it('accepts a complete rung 1 and never attempts rung 2', () => {
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => ok(singleBom('web-app', ['lib-a', 'ms'])), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBe(1);
    expect(outcome.attempts).toHaveLength(1);
    expect(outcome.attempts[0]).toMatchObject({ rung: 1, outcome: 'succeeded' });
  });

  it('rejects a rung whose SBOM omits a shipped workspace project (acceptance gate)', () => {
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      // rung 1 BOM is missing lib-a → gate fails → fall through to rung 2
      runner({ rung1: () => ok(singleBom('web-app', ['ms'])), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBe(2);
    const rung1 = outcome.attempts.find((a) => a.rung === 1);
    expect(rung1?.outcome).toBe('failed');
    expect(rung1?.detail).toMatch(/omits shipped workspace projects: lib-a/);
  });

  it('reaches rung 3 (cdxgen) when both pnpm rungs fail', () => {
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({
        rung1: () => fail('no lockfile'),
        rung2: () => fail('pnpm sbom exploded'),
        cdxgenVersion: () => ok('12.7.1'),
        cdxgen: (outFile) => {
          fs.writeFileSync(outFile, singleBom('web-app', ['lib-a', 'ms']));
          return ok('');
        },
      }),
    );
    expect(outcome.rung).toBe(3);
    expect(outcome.attempts.find((a) => a.rung === 3)?.outcome).toBe('succeeded');
    // The temp cdxgen file is cleaned up regardless of outcome.
    expect(fs.readdirSync(targetFolder).some((f) => f.startsWith('.sbom-rush-cdxgen-'))).toBe(
      false,
    );
  });

  it('does not throw when rung 3 writes unparseable output — records and cleans up', () => {
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      'pnpm blocked',
      runner({
        cdxgenVersion: () => ok('12.7.1'),
        cdxgen: (outFile) => {
          fs.writeFileSync(outFile, 'not json');
          return ok('');
        },
      }),
    );
    expect(outcome.bom).toBeUndefined();
    const rung3 = outcome.attempts.find((a) => a.rung === 3);
    expect(rung3?.outcome).toBe('failed');
    expect(rung3?.detail).toMatch(/unparseable/);
    expect(fs.readdirSync(targetFolder).some((f) => f.startsWith('.sbom-rush-cdxgen-'))).toBe(
      false,
    );
  });

  it('does not execute cdxgen found only inside the scanned deploy folder', () => {
    const toolDir = path.join(targetFolder, 'artifact-bin');
    const sentinel = path.join(tmp, 'untrusted-cdxgen-executed');
    const script =
      process.platform === 'win32'
        ? `@echo executed>"${sentinel}"\r\n@echo 12.7.1\r\n`
        : `#!/bin/sh\nprintf executed > '${sentinel}'\nprintf '12.7.1\\n'\n`;
    writeTestTool(toolDir, 'cdxgen', script);
    process.env.PATH = toolDir;

    const outcome = generateSbom(repo(), scenario, targetFolder, meta, 'pnpm blocked');

    expect(fs.existsSync(sentinel)).toBe(false);
    expect(outcome.attempts.find((attempt) => attempt.rung === 3)).toMatchObject({
      outcome: 'unavailable',
      detail: 'no cdxgen on a trusted PATH (current-directory lookup disabled)',
    });
  });

  it.skipIf(process.platform === 'win32')(
    'finds and executes cdxgen from a trusted absolute PATH directory',
    () => {
      const sentinel = path.join(tmp, 'trusted-cdxgen-executed');
      const bom = singleBom('web-app', ['lib-a']);
      writeTestTool(
        trustedToolsDir,
        'cdxgen',
        `#!/bin/sh\n` +
          `if [ "$1" = "--version" ]; then printf '12.7.1\\n'; exit 0; fi\n` +
          `out=''\n` +
          `while [ "$#" -gt 0 ]; do\n` +
          `  if [ "$1" = "-o" ]; then shift; out="$1"; fi\n` +
          `  shift\n` +
          `done\n` +
          `printf '%s' '${bom}' > "$out"\n` +
          `printf executed > '${sentinel}'\n`,
      );
      process.env.PATH = trustedToolsDir;

      const outcome = generateSbom(repo(), scenario, targetFolder, meta, 'pnpm blocked');

      expect(outcome.rung).toBe(3);
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('executed');
    },
  );

  it('refuses an escaping main-project path before spawning pnpm', () => {
    const outside = path.join(tmp, 'outside-project');
    fs.mkdirSync(outside);
    fs.writeFileSync(
      path.join(outside, 'package.json'),
      JSON.stringify({ name: 'web-app', version: '1.0.0' }),
    );
    const escapingMeta: ExtractorMetadata = {
      mainProjectName: 'web-app',
      projects: [{ projectName: 'web-app', path: '../outside-project' }],
    };
    let spawnCount = 0;
    const exec: CommandRunner = () => {
      spawnCount += 1;
      return fail('must not spawn');
    };

    expect(() => generateSbom(repo(), scenario, targetFolder, escapingMeta, null, exec)).toThrow(
      /main project.*projects\[\]\.path.*escapes the deploy folder/s,
    );
    expect(spawnCount).toBe(0);
  });
});

/** Real pnpm 11.11.0 split output for `__fixtures__/scoped-workspace`. */
const scopedSplitOutput = fs.readFileSync(
  new URL('./__fixtures__/pnpm-11.11.0-scoped-split.ndjson', import.meta.url),
  'utf8',
);

const scopedScenario: DeployScenario = {
  name: 'web',
  configPath: '(test)',
  deploymentProjectNames: ['@example/web-app'],
  includeDevDependencies: false,
};

/** A rush-deploy-shaped folder for the scoped fixture workspace: its shipped
 * projects' real manifests plus the three registry packages in its closure. */
function scopedDeployment(carrierExtras: Record<string, string> = {}): {
  deploy: string;
  scopedMeta: ExtractorMetadata;
} {
  const deploy = path.join(tmp, 'deploy-scoped');
  const scopedMeta: ExtractorMetadata = {
    mainProjectName: '@example/web-app',
    projects: [
      { projectName: '@example/web-app', path: 'projects/web-app' },
      { projectName: '@example/lib-s', path: 'projects/lib-s' },
      { projectName: 'lib-a', path: 'projects/lib-a' },
    ],
    files: [],
  };
  for (const project of ['web-app', 'lib-s', 'lib-a']) {
    const manifest = fs.readFileSync(
      new URL(`./__fixtures__/scoped-workspace/projects/${project}/package.json`, import.meta.url),
      'utf8',
    );
    deployFile(`projects/${project}/package.json`, manifest, deploy, scopedMeta);
  }
  materializeDeployedPackage('@example/registry-dep', '2.0.0', {}, deploy, scopedMeta);
  materializeDeployedPackage('ms', '2.1.3', {}, deploy, scopedMeta);
  materializeDeployedPackage('fixture-carrier', '1.0.0', carrierExtras, deploy, scopedMeta);
  return { deploy, scopedMeta };
}

const scopedRunner = runner({
  rung1: () => fail('ERR_PNPM_NO_LOCKFILE'),
  rung2: () => ok(scopedSplitOutput),
});

/** Manifests that real packages ship inside their own folders: a test-fixture
 * workspace (as resolve@1.22.x does), a doc workspace (as effect@4.x does), and
 * fixture packages under a nested node_modules. None is an installed package. */
const NESTED_MANIFESTS: Record<string, string> = {
  'test/resolver/multirepo/package.json': JSON.stringify({
    name: 'nested-fixture-workspace',
    private: true,
    version: '0.0.0',
  }),
  'ai-docs/package.json': JSON.stringify({ name: 'carrier-docs', version: '0.0.0' }),
  'test/node_modules/inner-fixture/package.json': JSON.stringify({
    name: 'inner-fixture',
    version: '9.9.9',
  }),
  'test/node_modules/@inner/scoped-fixture/package.json': JSON.stringify({
    name: '@inner/scoped-fixture',
    version: '9.9.9',
  }),
};

describe('scoped packages end to end (rung 2)', () => {
  it('produces an SBOM for a scoped deployment with scoped workspace and registry packages', () => {
    const { deploy, scopedMeta } = scopedDeployment();
    const outcome = generateSbom(repo(), scopedScenario, deploy, scopedMeta, null, scopedRunner);

    expect(outcome.attempts.find((a) => a.rung === 2)).toMatchObject({ outcome: 'succeeded' });
    expect(outcome.rung).toBe(2);
    const refs = (outcome.bom?.components ?? []).map((c) => c['bom-ref']).toSorted();
    expect(refs).toEqual([
      'pkg:npm/%40example/lib-s@1.2.0',
      'pkg:npm/%40example/registry-dep@2.0.0',
      'pkg:npm/fixture-carrier@1.0.0',
      'pkg:npm/lib-a@1.0.0',
      'pkg:npm/ms@2.1.3',
    ]);
  });

  it('names a scoped registry package that the deployment shipped but the SBOM omits', () => {
    const { deploy, scopedMeta } = scopedDeployment();
    materializeDeployedPackage('@example/extra', '3.0.0', {}, deploy, scopedMeta);
    const outcome = generateSbom(repo(), scopedScenario, deploy, scopedMeta, null, scopedRunner);

    expect(outcome.rung).toBeUndefined();
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).toMatch(
      /selected deploy output contains @example\/extra@3\.0\.0 that is not reported/,
    );
  });

  it('names a scoped component that the SBOM attests but the deployment did not ship', () => {
    const { deploy, scopedMeta } = scopedDeployment();
    const registryDir = path.join(
      deploy,
      'common/temp/node_modules/.pnpm/@example+registry-dep@2.0.0/node_modules/@example/registry-dep',
    );
    fs.writeFileSync(
      path.join(registryDir, 'package.json'),
      JSON.stringify({ name: '@example/registry-dep', version: '2.0.1' }),
    );
    const outcome = generateSbom(repo(), scopedScenario, deploy, scopedMeta, null, scopedRunner);

    expect(outcome.rung).toBeUndefined();
    const detail = outcome.attempts.find((a) => a.rung === 2)?.detail;
    expect(detail).toMatch(/@example\/registry-dep@2\.0\.0 not materialized/);
    expect(detail).toMatch(/contains @example\/registry-dep@2\.0\.1 that is not reported/);
  });
});

describe('deploy inventory: package roots from extractor-metadata.json (rung 2)', () => {
  const carrierSplits = ok(
    [splitLine('web-app', [['fixture-carrier', '1.0.0']]), splitLine('lib-a')].join('\n'),
  );

  it('ignores package.json files nested inside a deployed third-party package', () => {
    materializeDeployedPackage('fixture-carrier', '1.0.0', NESTED_MANIFESTS);
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => carrierSplits }),
    );

    expect(outcome.attempts.find((a) => a.rung === 2)).toMatchObject({ outcome: 'succeeded' });
    const names = (outcome.bom?.components ?? []).map((c) => c.name);
    expect(names).toEqual(['fixture-carrier', 'lib-a']);
  });

  it('ignores package.json files nested inside a shipped workspace project', () => {
    deployFile(
      'projects/lib-a/test/fixtures/node_modules/workspace-fixture/package.json',
      JSON.stringify({ name: 'workspace-fixture', version: '0.0.0' }),
    );
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBe(2);
  });

  it('ignores nested manifests inside scoped deployments too', () => {
    const { deploy, scopedMeta } = scopedDeployment(NESTED_MANIFESTS);
    const outcome = generateSbom(repo(), scopedScenario, deploy, scopedMeta, null, scopedRunner);
    expect(outcome.rung).toBe(2);
  });

  /** A package written to the deploy folder but not listed in `files`. */
  function writeUnlistedPackage(name: string, version: string): void {
    const dir = path.join(
      targetFolder,
      `common/temp/node_modules/.pnpm/${name}@${version}/node_modules/${name}`,
    );
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  }

  it('inventories a package root on disk that files omits, and rejects an SBOM without it', () => {
    writeUnlistedPackage('stray', '1.0.0');
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBeUndefined();
    const detail = outcome.attempts.find((a) => a.rung === 2)?.detail;
    expect(detail).toMatch(/selected deploy output contains stray@1\.0\.0 that is not reported/);
    expect(detail).toMatch(
      /1 package root\(s\) on disk are missing from extractor-metadata\.json files and were inventoried: common\/temp\/node_modules\/\.pnpm\/stray@1\.0\.0\/node_modules\/stray/,
    );
  });

  it('accepts a disk-only root that the SBOM reports, and notes that the sources differ', () => {
    writeUnlistedPackage('stray', '1.0.0');
    const splits = ok([splitLine('web-app', [['stray', '1.0.0']]), splitLine('lib-a')].join('\n'));
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => splits }),
    );
    expect(outcome.rung).toBe(2);
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).toMatch(
      /^acceptance gate passed \[inventory: 1 package root\(s\) on disk are missing/,
    );
  });

  const BUNDLED: Record<string, string> = {
    'node_modules/bundled/package.json': JSON.stringify({ name: 'bundled', version: '1.0.0' }),
    'node_modules/@bundle/scoped/package.json': JSON.stringify({
      name: '@bundle/scoped',
      version: '1.0.0',
    }),
    'node_modules/bundled/node_modules/deeper/package.json': JSON.stringify({
      name: 'deeper',
      version: '1.0.0',
    }),
  };

  it('inventories bundled dependencies listed in files, so an SBOM without them is rejected', () => {
    materializeDeployedPackage('fixture-carrier', '1.0.0', BUNDLED);
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => carrierSplits }),
    );
    expect(outcome.rung).toBeUndefined();
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).toMatch(
      /selected deploy output contains @bundle\/scoped@1\.0\.0, bundled@1\.0\.0, deeper@1\.0\.0 that is not reported/,
    );
  });

  it('accepts bundled dependencies that the SBOM reports', () => {
    materializeDeployedPackage('fixture-carrier', '1.0.0', BUNDLED);
    const splits = ok(
      [
        splitLine('web-app', [
          ['fixture-carrier', '1.0.0'],
          ['bundled', '1.0.0'],
          ['@bundle/scoped', '1.0.0'],
          ['deeper', '1.0.0'],
        ]),
        splitLine('lib-a'),
      ].join('\n'),
    );
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => splits }),
    );
    expect(outcome.rung).toBe(2);
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).not.toMatch(/\[inventory:/);
  });

  it("inventories a package in a shipped project's own node_modules", () => {
    deployFile(
      'projects/web-app/node_modules/project-local/package.json',
      JSON.stringify({ name: 'project-local', version: '1.0.0' }),
    );
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBeUndefined();
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).toMatch(
      /contains project-local@1\.0\.0 that is not reported/,
    );
  });

  it('does not follow symbolic links while walking the deploy folder', () => {
    const outside = path.join(tmp, 'outside-linked');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(
      path.join(outside, 'package.json'),
      JSON.stringify({ name: 'linked-outside', version: '1.0.0' }),
    );
    const projectModules = path.join(targetFolder, 'projects/web-app/node_modules');
    fs.mkdirSync(projectModules, { recursive: true });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    // Followed, the first would be inventoried and then refused as escaping the
    // deployment; the second would loop the walk.
    fs.symlinkSync(outside, path.join(projectModules, 'linked-outside'), linkType);
    fs.symlinkSync(targetFolder, path.join(projectModules, 'loop'), linkType);

    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBe(2);
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).not.toMatch(/\[inventory:/);
  });

  it('fails naming the file when a listed package root is missing from the deploy folder', () => {
    meta.files = [
      ...(meta.files ?? []),
      'common/temp/node_modules/.pnpm/gone@1.0.0/node_modules/gone/package.json',
    ];
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBeUndefined();
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).toMatch(
      /cannot read deployed package manifest .*gone.*package\.json/s,
    );
  });

  it('fails when extractor-metadata.json lists no files', () => {
    delete meta.files;
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBeUndefined();
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).toMatch(
      /extractor-metadata\.json has no "files" list.*rush deploy/s,
    );
  });

  it('refuses a listed package root that resolves outside the deploy folder', () => {
    const outside = path.join(tmp, 'outside-pkg');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(
      path.join(outside, 'package.json'),
      JSON.stringify({ name: 'evil', version: '1.0.0' }),
    );
    const storeDir = path.join(
      targetFolder,
      'common/temp/node_modules/.pnpm/evil@1.0.0/node_modules',
    );
    fs.mkdirSync(storeDir, { recursive: true });
    fs.symlinkSync(
      outside,
      path.join(storeDir, 'evil'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    meta.files = [
      ...(meta.files ?? []),
      'common/temp/node_modules/.pnpm/evil@1.0.0/node_modules/evil/package.json',
    ];

    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung1: () => fail('ERR_PNPM_NO_LOCKFILE'), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBeUndefined();
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).toMatch(/escapes the deploy folder/);
  });
});

describe("selectPackageRoots: only another package's content is dropped", () => {
  const store = 'common/temp/node_modules/.pnpm';
  const VIRTUAL_STORE = [
    `${store}/ms@2.1.3/node_modules/ms`,
    `${store}/@s+a@1.0.0/node_modules/@s/a`,
    `${store}/a@1.0.0/node_modules/a/node_modules/bundled`,
    `${store}/a@1.0.0/node_modules/a/node_modules/@b/scoped`,
    `${store}/node_modules/hoisted`,
  ];

  it.each([[['common']], [['.']], [['']], [['common', '.']]])(
    'a project at %j drops nothing in the virtual store',
    (projectPaths) => {
      expect(selectPackageRoots(VIRTUAL_STORE, projectPaths)).toEqual(
        VIRTUAL_STORE.toSorted(compareCodePoints),
      );
    },
  );

  it('still drops a fixture inside a store package when a project sits at common', () => {
    const resolveRoot = `${store}/resolve@1.22.12/node_modules/resolve`;
    const fixture = `${resolveRoot}/test/resolver/multirepo/node_modules/fixture`;
    expect(selectPackageRoots([resolveRoot, fixture], ['common'])).toEqual([resolveRoot]);
  });

  it.each([
    ['bundled dependency', 'node_modules/b', true],
    ['scoped bundled dependency', 'node_modules/@s/b', true],
    ['chain of bundled dependencies', 'node_modules/b/node_modules/@s/c/node_modules/d', true],
    ['path through the virtual store', 'x/node_modules/.pnpm/y@1/node_modules/y', true],
    ['test fixture', 'test/node_modules/fixture', false],
    ['scoped test fixture', 'test/fixtures/node_modules/@s/fixture', false],
    ['fixture under a bundled dependency', 'node_modules/b/test/node_modules/fixture', false],
  ])('a %s inside a package root is kept: %s -> %s', (_label, rest, kept) => {
    const container = `${store}/carrier@1.0.0/node_modules/carrier`;
    const candidate = `${container}/${rest}`;
    expect(selectPackageRoots([container, candidate], []).includes(candidate)).toBe(kept);
  });

  it("keeps a project's own node_modules and drops its fixtures", () => {
    const own = 'projects/app/node_modules/x';
    const fixture = 'projects/app/test/node_modules/y';
    expect(selectPackageRoots([own, fixture], ['projects/app'])).toEqual([own]);
  });
});

describe('generator gate: the pnpm that runs, not the pnpm in rush.json', () => {
  const localPnpm = (): string =>
    path.join(tmp, 'common', 'temp', 'pnpm-local', 'node_modules', '.bin', 'pnpm');
  const installLocalPnpm = (): void => {
    fs.mkdirSync(path.dirname(localPnpm()), { recursive: true });
    fs.writeFileSync(localPnpm(), '#!/bin/sh\n');
  };

  it('generates for a pnpm-10 Rush repo when the generator pnpm supports --split', () => {
    const pnpm10Repo: RushRepo = { ...repo(), pnpmVersion: '10.30.3' };
    const outcome = generateSbom(
      pnpm10Repo,
      scenario,
      targetFolder,
      meta,
      null,
      runner({ pnpmVersion: () => ok('11.11.0\n'), rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBe(2);
  });

  it.each([
    ['11.7.0', /pnpm 11\.7\.0.*no `--split`.*11\.8/s],
    ['10.30.3', /pnpm 10\.30\.3.*no `sbom` command.*11\.8/s],
  ])('refuses generator pnpm %s before spawning a pnpm rung', (version, message) => {
    const spawned: string[][] = [];
    const exec: CommandRunner = (cmd) => {
      spawned.push(cmd.args);
      return runner({ pnpmVersion: () => ok(`${version}\n`), rung2: () => rung2Ok })(cmd);
    };
    const outcome = generateSbom(repo(), scenario, targetFolder, meta, null, exec);

    for (const rung of [1, 2]) {
      expect(outcome.attempts.find((a) => a.rung === rung)).toMatchObject({
        outcome: 'unavailable',
      });
      expect(outcome.attempts.find((a) => a.rung === rung)?.detail).toMatch(message);
    }
    expect(spawned.filter((args) => args[0] === 'sbom')).toEqual([]);
  });

  it('prefers a PATH pnpm with --split over a Rush-local pnpm without it', () => {
    installLocalPnpm();
    const used: string[] = [];
    const exec: CommandRunner = (cmd) => {
      if (cmd.args[0] === 'sbom') used.push(cmd.bin);
      return runner({
        pnpmVersion: (bin) => ok(bin === localPnpm() ? '10.30.3\n' : '11.11.0\n'),
        rung2: () => rung2Ok,
      })(cmd);
    };
    const outcome = generateSbom(repo(), scenario, targetFolder, meta, null, exec);
    expect(outcome.rung).toBe(2);
    expect(used.at(-1)).toBe(path.join(trustedToolsDir, 'pnpm'));
  });

  it('prefers a measured-good 11.x generator over an unproven 12.x one', () => {
    installLocalPnpm();
    const used: string[] = [];
    const exec: CommandRunner = (cmd) => {
      if (cmd.args[0] === 'sbom') used.push(cmd.bin);
      return runner({
        pnpmVersion: (bin) => ok(bin === localPnpm() ? '12.6.0\n' : '11.11.0\n'),
        rung2: () => rung2Ok,
      })(cmd);
    };
    expect(generateSbom(repo(), scenario, targetFolder, meta, null, exec).rung).toBe(2);
    expect(used.at(-1)).toBe(path.join(trustedToolsDir, 'pnpm'));
  });

  it('fails loudly, naming the pnpm version, when --split exits 0 with zero documents', () => {
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      // pnpm 12.6.0's measured behaviour for `sbom --split --filter <p>...`.
      runner({ pnpmVersion: () => ok('12.6.0\n'), rung2: () => ok('') }),
    );
    expect(outcome.bom).toBeUndefined();
    const rung2 = outcome.attempts.find((a) => a.rung === 2);
    expect(rung2?.outcome).toBe('failed');
    expect(rung2?.detail).toMatch(/pnpm 12\.6\.0 exited 0 but emitted no SBOM documents/);
    expect(rung2?.detail).toMatch(/web-app\.\.\./);
  });

  it('treats a zero-document result from a supported pnpm as a failure too', () => {
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung2: () => ok('\n') }),
    );
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).toMatch(
      /pnpm 11\.11\.0 exited 0 but emitted no SBOM documents/,
    );
  });

  it('refuses rung 2 for a lockfile format other than v9, naming it', () => {
    fs.writeFileSync(
      path.join(tmp, 'common', 'temp', 'pnpm-lock.yaml'),
      "lockfileVersion: '6.0'\n\nimporters: {}\n",
    );
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung2: () => rung2Ok }),
    );
    expect(outcome.attempts.find((a) => a.rung === 2)).toMatchObject({ outcome: 'unavailable' });
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).toMatch(/lockfileVersion 6\.0.*v9/s);
  });

  it('accepts a two-document lockfile whose documents both declare v9', () => {
    fs.writeFileSync(
      path.join(tmp, 'common', 'temp', 'pnpm-lock.yaml'),
      "---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    packageManagerDependencies: {}\n\n---\nlockfileVersion: '9.0'\n\nimporters: {}\n",
    );
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ rung2: () => rung2Ok }),
    );
    expect(outcome.rung).toBe(2);
  });

  it('reports a generator whose --version output is not a version', () => {
    const outcome = generateSbom(
      repo(),
      scenario,
      targetFolder,
      meta,
      null,
      runner({ pnpmVersion: () => ok('not a version\n'), rung2: () => rung2Ok }),
    );
    expect(outcome.attempts.find((a) => a.rung === 2)).toMatchObject({ outcome: 'unavailable' });
    expect(outcome.attempts.find((a) => a.rung === 2)?.detail).toMatch(/version unknown/);
  });
});

describe('shippedProjectInfos (audit S5)', () => {
  it('unions dependencies, peerDependencies, and optionalDependencies for workspace edges', () => {
    const dir = path.join(tmp, 'deploy-edges');
    for (const [name, pkg] of Object.entries({
      'web-app': {
        name: 'web-app',
        version: '1.0.0',
        dependencies: { 'lib-a': 'workspace:*' },
        peerDependencies: { 'lib-b': 'workspace:*' },
        optionalDependencies: { 'lib-c': 'workspace:*' },
        devDependencies: { 'lib-d': 'workspace:*' },
      },
      'lib-a': { name: 'lib-a', version: '1.0.0' },
      'lib-b': { name: 'lib-b', version: '1.0.0' },
      'lib-c': { name: 'lib-c', version: '1.0.0' },
      'lib-d': { name: 'lib-d', version: '1.0.0' },
    })) {
      fs.mkdirSync(path.join(dir, name), { recursive: true });
      fs.writeFileSync(path.join(dir, name, 'package.json'), JSON.stringify(pkg));
    }
    const edgeMeta = {
      mainProjectName: 'web-app',
      projects: ['web-app', 'lib-a', 'lib-b', 'lib-c', 'lib-d'].map((n) => ({
        projectName: n,
        path: n,
      })),
    };
    const prod = shippedProjectInfos(dir, edgeMeta, false);
    expect(prod.find((p) => p.name === 'web-app')?.workspaceDependencies.toSorted()).toEqual([
      'lib-a',
      'lib-b',
      'lib-c',
    ]);
    const withDev = shippedProjectInfos(dir, edgeMeta, true);
    expect(withDev.find((p) => p.name === 'web-app')?.workspaceDependencies.toSorted()).toEqual([
      'lib-a',
      'lib-b',
      'lib-c',
      'lib-d',
    ]);
  });

  it('explains a missing package.json instead of a raw ENOENT', () => {
    const dir = path.join(tmp, 'deploy-missing');
    fs.mkdirSync(dir, { recursive: true });
    expect(() =>
      shippedProjectInfos(dir, {
        mainProjectName: 'x',
        projects: [{ projectName: 'x', path: 'x' }],
      }),
    ).toThrow(/cannot read .*package\.json.*patternsToExclude/s);
  });

  it('refuses a deployed workspace manifest without a verifiable version', () => {
    const dir = path.join(tmp, 'deploy-versionless');
    fs.mkdirSync(path.join(dir, 'web-app'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'web-app', 'package.json'),
      JSON.stringify({ name: 'web-app' }),
    );

    expect(() =>
      shippedProjectInfos(dir, {
        mainProjectName: 'web-app',
        projects: [{ projectName: 'web-app', path: 'web-app' }],
      }),
    ).toThrow(/deployed manifest.*web-app.*valid version/s);
  });
});

describe('resolvePnpm (audit S7)', () => {
  it('prefers the rush-local pnpm silently when it supports --split', () => {
    const local = path.join(tmp, 'common', 'temp', 'pnpm-local', 'node_modules', '.bin');
    fs.mkdirSync(local, { recursive: true });
    fs.writeFileSync(path.join(local, 'pnpm'), '#!/bin/sh\n');
    const resolved = resolvePnpm(repo(), targetFolder, runner({}));
    expect(resolved.bin).toBe(path.join(local, 'pnpm'));
    expect(resolved.version).toBe('11.11.0');
    expect(resolved.note).toBe('');
  });

  it('falls back to PATH pnpm with a visible note', () => {
    const resolved = resolvePnpm(repo(), targetFolder, runner({}));
    expect(resolved.bin).toBe(path.join(trustedToolsDir, 'pnpm'));
    expect(resolved.note).toMatch(/using PATH pnpm 11\.11\.0/);
  });

  it('does not fall back to a pnpm supplied by the deploy folder', () => {
    const toolDir = path.join(targetFolder, 'artifact-bin');
    writeTestTool(toolDir, 'pnpm', process.platform === 'win32' ? '@exit /b 0\r\n' : '#!/bin/sh\n');
    process.env.PATH = toolDir;
    const resolved = resolvePnpm(repo(), targetFolder, runner({}));
    expect(resolved.bin).toBeUndefined();
    expect(resolved.note).toMatch(/no pnpm found.*common\/temp\/pnpm-local.*trusted PATH/s);
  });

  it('reads the real binary version with the default runner', () => {
    writeTestTool(
      trustedToolsDir,
      'pnpm',
      process.platform === 'win32' ? '@echo 11.8.0\r\n' : "#!/bin/sh\nprintf '11.8.0\\n'\n",
    );
    const resolved = resolvePnpm(repo(), targetFolder);
    expect(resolved.version).toBe('11.8.0');
    expect(resolved.bin).toBe(path.join(trustedToolsDir, 'pnpm'));
  });
});

describe('classifyPnpmGenerator', () => {
  it.each([
    ['9.15.9', 'unsupported'],
    ['10.30.3', 'unsupported'],
    ['11.0.0', 'unsupported'],
    ['11.7.0', 'unsupported'],
    ['11.8.0', 'supported'],
    ['11.11.0', 'supported'],
    ['11.8.0-rc.1', 'unsupported'],
    ['12.0.0', 'unproven'],
    ['12.6.0', 'unproven'],
  ])('%s is %s', (version, verdict) => {
    expect(classifyPnpmGenerator(version).verdict).toBe(verdict);
  });
});

describe('windowsQuote (audit S3 — Windows shell-mode spawn quoting)', () => {
  it('wraps a plain flag in quotes, content unchanged', () => {
    expect(windowsQuote('--filter')).toBe('"--filter"');
  });

  it('quotes a path containing spaces', () => {
    expect(windowsQuote('C:\\Users\\John Doe\\repo')).toBe('"C:\\Users\\John Doe\\repo"');
  });

  it('escapes embedded double quotes by doubling them', () => {
    expect(windowsQuote('say "hi"')).toBe('"say ""hi"""');
  });

  it('neutralizes cmd.exe metacharacters by keeping them inside the quoted region', () => {
    expect(windowsQuote('a&b|c')).toBe('"a&b|c"');
  });
});

describe('firstLineOfError', () => {
  it('picks the first error-looking line and truncates', () => {
    expect(firstLineOfError('warning: x\nERR_PNPM_NO_LOCKFILE broke\nmore', '')).toBe(
      'ERR_PNPM_NO_LOCKFILE broke',
    );
    expect(firstLineOfError('', 'plain output only')).toBe('plain output only');
  });
});
