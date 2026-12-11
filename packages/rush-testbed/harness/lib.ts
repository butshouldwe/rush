import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const testbedRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const fixtureRoot = path.join(testbedRoot, 'fixture');
export const tmpDir = path.join(testbedRoot, 'tmp');
export const repoRoot = path.resolve(testbedRoot, '..', '..');
export const rushBin = path.join(testbedRoot, 'node_modules', '.bin', 'rush');

/**
 * The pnpm binary to shell out to. In a Rush repo, pnpm is NOT on PATH — Rush
 * keeps its own copy under common/temp/pnpm-local — so prefer that (matches
 * rush.json's pnpmVersion by construction), and fall back to a PATH `pnpm`
 * for standalone runs. Guards CI and any Rush user who lacks a global pnpm.
 */
export const pnpmBin: string = (() => {
  const local = path.join(repoRoot, 'common', 'temp', 'pnpm-local', 'node_modules', '.bin', 'pnpm');
  return fs.existsSync(local) ? local : 'pnpm';
})();

export interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export function run(
  bin: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
): RunResult {
  const result = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    env: { ...process.env, ...env },
    timeout: 240_000,
  });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export function rush(args: string[], env: Record<string, string> = {}): RunResult {
  return run(rushBin, args, fixtureRoot, env);
}

export function expectOk(result: RunResult, what: string): void {
  if (result.status !== 0) {
    throw new Error(
      `${what} failed (exit ${result.status})\n--- stdout ---\n${result.stdout.slice(-4000)}\n--- stderr ---\n${result.stderr.slice(-4000)}`,
    );
  }
}

/**
 * A packed plugin's path in tmp/. The name carries no version, so the
 * autoinstallers that reference these tarballs need no edit when
 * `rush version --bump` changes a version.
 */
export function pluginTarball(packageName: string): string {
  return path.join(tmpDir, `${packageName.replace('@', '').replace('/', '-')}.tgz`);
}

/** `pnpm pack` a plugin into tmp/, returning the tarball path. */
export function packPlugin(packageDirName: string): string {
  const pkgDir = path.join(repoRoot, 'packages', packageDirName);
  fs.mkdirSync(tmpDir, { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
    name: string;
  };
  const tarball = pluginTarball(pkg.name);
  fs.rmSync(tarball, { force: true });
  const result = run(pnpmBin, ['pack', '--out', tarball], pkgDir);
  expectOk(result, `pnpm pack ${packageDirName}`);
  if (!fs.existsSync(tarball)) throw new Error(`expected tarball missing: ${tarball}`);
  return tarball;
}

/**
 * `rush update-autoinstaller` skips reinstalling when the autoinstaller's
 * package.json hash is unchanged — but our tarballs churn by design (same
 * path+version, fresh bytes each pack), so a skip silently keeps whatever
 * the previous run installed (observed: a stale install missing dist/).
 * Delete the installed state so rush always reinstalls from the tarballs
 * just packed.
 */
export function resetAutoinstaller(): void {
  const autoinstaller = path.join(fixtureRoot, 'common', 'autoinstallers', 'rush-plugins');
  for (const entry of ['node_modules', 'pnpm-lock.yaml', '.rush', 'rush-plugins']) {
    fs.rmSync(path.join(autoinstaller, entry), { recursive: true, force: true });
  }
}

/** The package folders of the four plugins the fixture registers. */
export const pluginFolders = [
  'rush-config-plugin',
  'rush-sbom-plugin',
  'rush-fallow-plugin',
  'rush-worktree-plugin',
] as const;

/** The autoinstaller references every plugin's tarball, so every harness
 * entry point must pack all of them — and reset the installed autoinstaller
 * state — before touching rush. */
export function packAllPlugins(): void {
  for (const folder of pluginFolders) packPlugin(folder);
  resetAutoinstaller();
}

export const fixtureRushJson = path.join(fixtureRoot, 'rush.json');
const fixtureRushJsonFromRepo = 'packages/rush-testbed/fixture/rush.json';
/** The committed fixture rush.json, kept while the harness pins another version. */
const fixtureRushJsonBackup = path.join(tmpDir, 'fixture-rush.json.orig');

/**
 * The rush.json fields a harness run can pin, each with the variable that
 * pins it. The names have no `RUSH_` prefix because Rush refuses to start
 * when it sees a `RUSH_` variable it does not recognize.
 */
const pinVariables = {
  rushVersion: 'TESTBED_RUSH_VERSION',
  pnpmVersion: 'TESTBED_PNPM_VERSION',
} as const;
type PinnedField = keyof typeof pinVariables;
const pinnedFields = Object.keys(pinVariables) as PinnedField[];

function fieldPattern(field: PinnedField): RegExp {
  return new RegExp(`("${field}"\\s*:\\s*")([^"]*)(")`);
}

function versionIn(rushJsonText: string, field: PinnedField): string {
  const version = fieldPattern(field).exec(rushJsonText)?.[2];
  if (!version) throw new Error(`no "${field}" in ${fixtureRushJson}`);
  return version;
}

function withVersion(rushJsonText: string, field: PinnedField, version: string): string {
  return rushJsonText.replace(fieldPattern(field), (_match, open, _old, close) =>
    [open, version, close].join(''),
  );
}

/**
 * The version requested for `field` through its variable, or undefined when
 * the variable is unset or empty: the fixture's own value then applies.
 */
function requestedVersion(field: PinnedField): string | undefined {
  const variable = pinVariables[field];
  const value = process.env[variable]?.trim();
  if (!value) return undefined;
  if (!/^\d+\.\d+\.\d+$/.test(value)) {
    throw new Error(`${variable} must be an exact version such as 5.172.0, got "${value}"`);
  }
  return value;
}

/** The Rush version requested through TESTBED_RUSH_VERSION, if any. */
export function requestedRushVersion(): string | undefined {
  return requestedVersion('rushVersion');
}

/** The pnpm version requested through TESTBED_PNPM_VERSION, if any. */
export function requestedPnpmVersion(): string | undefined {
  return requestedVersion('pnpmVersion');
}

/** The Rush version the fixture runs under in this harness run. */
export function fixtureRushVersion(): string {
  return requestedRushVersion() ?? versionIn(committedFixtureRushJson(), 'rushVersion');
}

/** The pnpm version the fixture installs with in this harness run. */
export function fixturePnpmVersion(): string {
  return requestedPnpmVersion() ?? versionIn(committedFixtureRushJson(), 'pnpmVersion');
}

/** `version` >= `floor`, both plain `x.y.z`. */
export function versionAtLeast(version: string, floor: string): boolean {
  const [a, b] = [version, floor].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) {
    if (a![i]! !== b![i]!) return a![i]! > b![i]!;
  }
  return true;
}

/**
 * Whether this run's Rush and pnpm apply the fixture's kleur patch. pnpm 11
 * no longer reads the `pnpm` field of package.json (pnpm 11.11.0
 * dist/pnpm.mjs:148975 warns that the keys were ignored). Rush before 5.178.0
 * writes globalPatchedDependencies only into that field (rush-lib 5.172.0
 * dist/commons.js:19977, 5.177.2 :20345); 5.178.0 writes it to
 * pnpm-workspace.yaml for pnpm 11 and later (rush-lib 5.178.1
 * dist/commons.js:20284-20293, Rush CHANGELOG 5.178.0). So Rush < 5.178.0 with
 * pnpm 11 or later drops the patch silently.
 */
export function fixturePatchApplies(): boolean {
  const pnpmMajor = Number(fixturePnpmVersion().split('.')[0]);
  return pnpmMajor <= 10 || versionAtLeast(fixtureRushVersion(), '5.178.0');
}

function committedFixtureRushJson(): string {
  const result = run('git', ['show', `HEAD:${fixtureRushJsonFromRepo}`], repoRoot);
  expectOk(result, `git show HEAD:${fixtureRushJsonFromRepo}`);
  return result.stdout;
}

/** `rushJsonText` with every requested version written into it. */
function withRequestedVersions(rushJsonText: string): string {
  let text = rushJsonText;
  for (const field of pinnedFields) {
    const requested = requestedVersion(field);
    if (requested !== undefined) text = withVersion(text, field, requested);
  }
  return text;
}

/**
 * True when this run's toolchain differs from the one the fixture commits,
 * that is, when a requested version differs from the committed value.
 */
function toolchainPinned(field?: PinnedField): boolean {
  const committed = committedFixtureRushJson();
  return (field ? [field] : pinnedFields).some((name) => {
    const requested = requestedVersion(name);
    return requested !== undefined && requested !== versionIn(committed, name);
  });
}

/**
 * Pins the fixture's `rushVersion` and `pnpmVersion` to TESTBED_RUSH_VERSION
 * and TESTBED_PNPM_VERSION and returns a function that restores the original
 * file. The fixture's rush binary (the testbed's `@microsoft/rush`
 * devDependency) runs whatever Rush rush.json asks for, and that Rush
 * installs with whatever pnpm it asks for, so the pins select the toolchain
 * under test. A backup in tmp/ lets the next run restore a pin that an
 * interrupted run left behind.
 */
export function pinFixtureVersions(): () => void {
  if (fs.existsSync(fixtureRushJsonBackup)) {
    fs.copyFileSync(fixtureRushJsonBackup, fixtureRushJson);
    fs.rmSync(fixtureRushJsonBackup);
  }
  const original = fs.readFileSync(fixtureRushJson, 'utf8');
  const pinned = withRequestedVersions(original);
  if (pinned === original) return () => {};
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(fixtureRushJsonBackup, original);
  fs.writeFileSync(fixtureRushJson, pinned);
  return () => {
    fs.writeFileSync(fixtureRushJson, original);
    fs.rmSync(fixtureRushJsonBackup, { force: true });
  };
}

/** The one change the harness itself makes to a tracked file during a run:
 * the committed fixture rush.json with only its pinned versions replaced. */
function isHarnessVersionPin(porcelainLine: string): boolean {
  if (porcelainLine !== ` M ${fixtureRushJsonFromRepo}`) return false;
  const committed = committedFixtureRushJson();
  const expected = withRequestedVersions(committed);
  if (expected === committed) return false;
  return fs.readFileSync(fixtureRushJson, 'utf8') === expected;
}

const fixtureFromRepo = 'packages/rush-testbed/fixture';

/** The standard scripts Rush keeps in the fixture's common/scripts. */
const fixtureStandardScripts = [
  'install-run.js',
  'install-run-rush.js',
  'install-run-rushx.js',
  'install-run-rush-pnpm.js',
].map((name) => `${fixtureFromRepo}/common/scripts/${name}`);

/**
 * The files `rush update` writes from what the installing toolchain resolved.
 * The committed copies are what the fixture's own Rush and pnpm write.
 */
const fixtureInstallOutputs = [
  'common/config/rush/pnpm-lock.yaml',
  'common/config/rush/repo-state.json',
].map((file) => `${fixtureFromRepo}/${file}`);

function restoreCommitted(files: string[]): void {
  for (const file of files) {
    const committed = run('git', ['show', `HEAD:${file}`], repoRoot);
    expectOk(committed, `git show HEAD:${file}`);
    const onDisk = path.join(repoRoot, file);
    if (fs.readFileSync(onDisk, 'utf8') !== committed.stdout) {
      fs.writeFileSync(onDisk, committed.stdout);
    }
  }
}

/**
 * Runs `rush update` in the fixture, then puts back what a pinned toolchain
 * rewrote:
 *
 * - Under a TESTBED_RUSH_VERSION pin, `rush update` rewrites the fixture's
 *   common/scripts/install-run*.js with the copies its own Rush version
 *   ships. Nothing launches Rush through those scripts (`rush()` uses the
 *   testbed's own rush binary), and fallow's rollup reads the same files at
 *   every Rush version.
 * - Under either pin, another Rush or pnpm can write a different lockfile
 *   (pnpm 10 records a patch in another shape; Rush before 5.178.0 drops
 *   pnpm 11's patches). The run keeps its own lockfile in common/temp, which
 *   is what the plugins read; the committed copy is put back, and the plants
 *   suite asserts what each toolchain resolved.
 *
 * Without a pin nothing is put back, so any change still fails the
 * no-mutation checks.
 */
export function rushUpdate(): RunResult {
  const result = rush(['update']);
  if (toolchainPinned('rushVersion')) restoreCommitted(fixtureStandardScripts);
  if (toolchainPinned()) restoreCommitted(fixtureInstallOutputs);
  return result;
}

/**
 * §0 no-mutation rule: integration runs must leave the repo clean.
 * Returns the porcelain lines for the testbed subtree (gitignored files
 * excluded by definition). The harness's own version pins are not a
 * mutation by a tool under test, and the global teardown restores them.
 */
export function gitStatusTestbed(): string[] {
  const result = run('git', ['status', '--porcelain', '--', 'packages/rush-testbed'], repoRoot);
  expectOk(result, 'git status');
  return result.stdout
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .filter((line) => !isHarnessVersionPin(line));
}

/** What a golden records in place of the SBOM tool's own version. */
export const sbomToolVersionPlaceholder = '<rush-sbom-plugin package.json version>';

/**
 * Strip volatile fields so SBOMs can be compared against goldens. The tool
 * entry for rush-sbom-plugin itself becomes a placeholder only when its version
 * equals the version in the plugin's package.json, so a version bump needs no
 * golden edit, while a BOM that records the wrong version still fails.
 */
export function normalizeBom(bom: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(bom);
  delete clone.serialNumber;
  const metadata = clone.metadata as Record<string, unknown> | undefined;
  if (metadata) {
    delete metadata.timestamp;
    if (Array.isArray(metadata.properties)) {
      metadata.properties = (metadata.properties as Array<{ name: string; value: string }>).map(
        (p) => (p.name === 'sbom-rush:git-sha' ? { ...p, value: '<sha>' } : p),
      );
    }
    const tools = metadata.tools as { components?: unknown } | undefined;
    if (tools && Array.isArray(tools.components)) {
      const sbomPlugin = JSON.parse(
        fs.readFileSync(
          path.join(repoRoot, 'packages', 'rush-sbom-plugin', 'package.json'),
          'utf8',
        ),
      ) as { name: string; version: string };
      tools.components = (tools.components as Array<{ name?: string; version?: string }>).map(
        (c) =>
          c.name === sbomPlugin.name && c.version === sbomPlugin.version
            ? { ...c, version: sbomToolVersionPlaceholder }
            : c,
      );
    }
  }
  return clone;
}

export function normalizeManifest(manifest: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(manifest);
  delete clone.generatedAt;
  delete clone.gitSha;
  for (const scenario of Object.values(
    clone.scenarios as Record<string, Record<string, unknown>>,
  )) {
    delete scenario.sha256;
  }
  return clone;
}

export function readJson<T = Record<string, unknown>>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}
