import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { CdxBom, DeployScenario, ExtractorMetadata, RushRepo, RungAttempt } from './types.js';
import { rushPnpmBin, rushWorkspaceRoot, workspaceLockfileRefusal } from './rushRepo.js';
import { mergeSplitBoms, missingShippedProjects, type WorkspaceProjectInfo } from './merge.js';
import { assertDeployContained } from './scenarios.js';
import { compareOrdinal, packageKey, packageNameOf } from './identity.js';

const MAX_BUFFER = 64 * 1024 * 1024;

export interface GenerateOutcome {
  bom?: CdxBom;
  rung?: number;
  method?: string;
  attempts: RungAttempt[];
}

interface Cmd {
  bin: string;
  args: string[];
  cwd: string;
}

/**
 * Quote a single value for cmd.exe (used only on the Windows shell-mode spawn
 * path in {@link run}). cmd.exe's own command-line parser treats shell
 * metacharacters (&, |, <, >, ^, spaces) as literal while inside a balanced
 * double-quoted string, so wrapping every argument in quotes both survives
 * paths containing spaces and neutralizes injection via those
 * metacharacters. Embedded double quotes are doubled, per cmd.exe's own
 * quoting convention (documented under `cmd /?`).
 */
export function windowsQuote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function run(cmd: Cmd): { status: number; stdout: string; stderr: string } {
  // Windows: pnpm/cdxgen resolve to .cmd shims which Node refuses to spawn
  // without a shell (EINVAL since the CVE-2024-27980 hardening). Node's
  // shell-mode spawn on Windows joins bin+args into one command line with a
  // plain space join and does NOT quote each argument itself, so every
  // argument reaching cmd.exe must be pre-quoted here. Guarantee: args are
  // quoted (windowsQuote), and the config-derived names that flow into them
  // (mainProjectName / projectName) are additionally constrained at the
  // schema boundary (scenarios.ts's extractorMetadataSchema). Caveat:
  // cmd.exe expands %VAR% (and !VAR! under delayed expansion) even inside a
  // balanced double-quoted string, so windowsQuote does NOT neutralize
  // env-var expansion — quoting alone is not a complete defense for a value
  // like targetFolder, which is not schema-constrained. Safety on
  // targetFolder instead rests on it being an operator-supplied local path
  // (not attacker-controlled input); config-derived names get the added
  // schema constraint on top. POSIX spawns (shell:false) are untouched:
  // bin/args pass through exactly as given.
  const useShell = process.platform === 'win32';
  const bin = useShell ? windowsQuote(cmd.bin) : cmd.bin;
  const args = useShell ? cmd.args.map(windowsQuote) : cmd.args;
  const result = spawnSync(bin, args, {
    cwd: cmd.cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    env: process.env,
    shell: useShell,
  });
  if (result.error) {
    return { status: 127, stdout: '', stderr: String(result.error.message) };
  }
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Injectable command runner (defaults to {@link run}); ladder tests drive the
 * state machine deterministically by substituting rung outputs. */
export type CommandRunner = (cmd: { bin: string; args: string[]; cwd: string }) => {
  status: number;
  stdout: string;
  stderr: string;
};

export function firstLineOfError(stderr: string, stdout: string): string {
  const text = (stderr || stdout).trim();
  const errLine = text.split('\n').find((l) => /err/i.test(l)) ?? text.split('\n')[0] ?? '';
  return errLine.trim().slice(0, 300);
}

/** Resolve an executable to an absolute path from trusted PATH directories
 * only: empty/relative PATH entries and any directory inside the scanned
 * deploy folder are excluded. Returns undefined when nothing is found. */
function resolveTrustedTool(name: string, deployRoot: string): string | undefined {
  const resolvedDeployRoot = path.resolve(deployRoot);
  const realDeployRoot = fs.existsSync(resolvedDeployRoot)
    ? fs.realpathSync(resolvedDeployRoot)
    : resolvedDeployRoot;
  const isInsideDeploy = (candidate: string): boolean =>
    candidate === resolvedDeployRoot ||
    candidate.startsWith(`${resolvedDeployRoot}${path.sep}`) ||
    candidate === realDeployRoot ||
    candidate.startsWith(`${realDeployRoot}${path.sep}`);
  const names =
    process.platform === 'win32' ? [`${name}.cmd`, `${name}.exe`, `${name}.bat`, name] : [name];

  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    const dir = path.resolve(entry);
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      continue;
    }
    if (isInsideDeploy(dir) || isInsideDeploy(realDir)) continue;

    for (const executable of names) {
      const candidate = path.join(dir, executable);
      try {
        const realCandidate = fs.realpathSync(candidate);
        if (!fs.statSync(realCandidate).isFile() || isInsideDeploy(realCandidate)) continue;
        return candidate;
      } catch {
        // Missing or unreadable PATH candidate — try the next extension/directory.
      }
    }
  }
  return undefined;
}

/**
 * Read the shipped projects' manifests FROM THE DEPLOY FOLDER (what actually
 * shipped, not what the repo currently says) to learn versions and
 * workspace-internal dependency edges. Edge sources mirror what rush deploy's
 * PackageExtractor actually traverses: dependencies + peerDependencies +
 * optionalDependencies, plus devDependencies when the scenario includes them.
 */
export function shippedProjectInfos(
  targetFolder: string,
  meta: ExtractorMetadata,
  includeDevDependencies = false,
): WorkspaceProjectInfo[] {
  const shippedNames = new Set(meta.projects.map((p) => p.projectName));
  return meta.projects.map((project) => {
    const entry = `projects[].path for ${JSON.stringify(project.projectName)}`;
    assertDeployContained(targetFolder, project.path, entry);
    const pkgPath = assertDeployContained(
      targetFolder,
      path.join(project.path, 'package.json'),
      `package.json joined from ${entry}`,
    );
    let pkg: {
      name?: unknown;
      version?: unknown;
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as typeof pkg;
    } catch (err) {
      throw new Error(
        `cannot read ${pkgPath} from the deploy output (was it excluded by ` +
          `deploy.json's patternsToExclude?): ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (pkg.name !== project.projectName) {
      throw new Error(
        `deployed manifest ${pkgPath} identifies ${JSON.stringify(pkg.name)} instead of ` +
          `${JSON.stringify(project.projectName)} from extractor-metadata.json`,
      );
    }
    if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
      throw new Error(
        `deployed manifest ${pkgPath} for ${project.projectName} has no valid version; ` +
          `the selected deployment cannot be bound to a workspace SBOM`,
      );
    }
    const declared = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...(includeDevDependencies ? Object.keys(pkg.devDependencies ?? {}) : []),
    ];
    return {
      name: project.projectName,
      version: pkg.version,
      workspaceDependencies: [...new Set(declared)].filter((d) => shippedNames.has(d)),
    };
  });
}

function parseNdjson(stdout: string): CdxBom[] {
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l) as CdxBom);
}

/** POSIX-normalized, relative, without a trailing slash. */
function metadataPath(value: string): string {
  return path.posix.normalize(value.replaceAll('\\', '/')).replace(/\/+$/, '');
}

/**
 * The package root a `package.json` path names, or undefined: a manifest
 * directly inside `node_modules/<name>/` or `node_modules/@<scope>/<name>/`.
 */
function packageRootOf(file: string): string | undefined {
  const segments = metadataPath(file).split('/');
  if (segments.length < 3 || segments.at(-1) !== 'package.json') return undefined;
  const name = segments.at(-2)!;
  const parent = segments.at(-3)!;
  if (name.startsWith('.') || name.startsWith('@')) return undefined;
  const unscoped = parent === 'node_modules';
  const scoped = parent.startsWith('@') && segments.at(-4) === 'node_modules';
  return unscoped || scoped ? segments.slice(0, -1).join('/') : undefined;
}

/** True when `rest` is one or more `node_modules/<name>` or
 * `node_modules/@<scope>/<name>` hops. */
function isNodeModulesChain(rest: readonly string[]): boolean {
  if (rest.length === 0) return false;
  for (let i = 0; i < rest.length;) {
    if (rest[i] !== 'node_modules') return false;
    const hop = rest[i + 1]?.startsWith('@') ? 3 : 2;
    if (i + hop > rest.length) return false;
    i += hop;
  }
  return true;
}

/**
 * Keep the candidate package roots that are installed packages, dropping only
 * manifests that are another package's content.
 *
 * A candidate inside a container (another candidate, or a shipped project's
 * folder) is dropped only when the path from the container to it is not a
 * chain of `node_modules/<name>` hops and does not pass through pnpm's `.pnpm`
 * store. That drops the test-fixture and documentation manifests packages
 * publish (the extractor copies a package folder whole apart from its
 * top-level `node_modules`), and keeps bundled dependencies, a project's own
 * `node_modules`, and everything in the virtual store.
 *
 * The filter errs towards keeping a root. A root kept by mistake makes the
 * SBOM look incomplete and rejects the rung, which is visible; a root dropped
 * by mistake could let an SBOM that omits a shipped package pass. For the same
 * reason a project at the deploy folder's own root (`.`) is not a container.
 */
export function selectPackageRoots(
  candidates: Iterable<string>,
  projectPaths: Iterable<string>,
): string[] {
  const roots = new Set(candidates);
  const containers = new Set(roots);
  for (const projectPath of projectPaths) {
    const normalized = metadataPath(projectPath);
    if (normalized !== '.' && normalized !== '') containers.add(normalized);
  }
  const isContent = (root: string): boolean => {
    const segments = root.split('/');
    for (let i = segments.length - 1; i > 0; i--) {
      if (!containers.has(segments.slice(0, i).join('/'))) continue;
      const rest = segments.slice(i);
      if (!rest.includes('.pnpm') && !isNodeModulesChain(rest)) return true;
    }
    return false;
  };
  return [...roots].filter((root) => !isContent(root)).toSorted(compareOrdinal);
}

/**
 * Every `package.json` in the deploy folder, relative and slash-separated.
 * Entry types come from the directory listing, which describes each entry
 * itself (lstat semantics), with an explicit lstat when the listing cannot
 * say. Symbolic links are never followed, so a link can neither pull content
 * from outside the deployment into the inventory nor loop the walk.
 */
function deployedManifestFiles(targetFolder: string): string[] {
  const found: string[] = [];
  const pending = [''];
  while (pending.length > 0) {
    const relative = pending.pop()!;
    const absolute = relative === '' ? targetFolder : path.join(targetFolder, relative);
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
      const known = entry.isSymbolicLink() || entry.isDirectory() || entry.isFile();
      const stats = known ? entry : fs.lstatSync(path.join(absolute, entry.name));
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) pending.push(child);
      else if (stats.isFile() && entry.name === 'package.json') found.push(child);
    }
  }
  return found;
}

export interface DeployedPackageRoots {
  /** Installed package roots, relative to the deploy folder, ordinal order. */
  roots: string[];
  /** Roots found on disk that extractor-metadata.json `files` does not list. */
  diskOnly: string[];
  /** Roots listed in `files` that the walk did not find as real folders. */
  filesOnly: string[];
}

/**
 * The installed package roots in a deploy folder: the union of the roots in
 * extractor-metadata.json `files` (every file the extractor wrote) and the
 * roots found by walking the folder, filtered by {@link selectPackageRoots}.
 * Neither source is trusted alone: a root on disk that `files` omits is still
 * shipped, and a root in `files` that is missing on disk fails when its
 * manifest is read.
 */
export function deployedPackageRoots(
  targetFolder: string,
  meta: ExtractorMetadata,
): DeployedPackageRoots {
  if (!meta.files) {
    throw new Error(
      'extractor-metadata.json has no "files" list, so the deployed packages cannot be ' +
        'identified - re-run `rush deploy` (Rush 5.166.0 and later write the list)',
    );
  }
  const rootsOf = (files: Iterable<string>): Set<string> => {
    const roots = new Set<string>();
    for (const file of files) {
      const root = packageRootOf(file);
      if (root !== undefined) roots.add(root);
    }
    return roots;
  };
  const fromFiles = rootsOf(meta.files);
  const fromDisk = rootsOf(deployedManifestFiles(targetFolder));
  const roots = selectPackageRoots(
    new Set([...fromFiles, ...fromDisk]),
    meta.projects.map((project) => project.path),
  );
  return {
    roots,
    diskOnly: roots.filter((root) => !fromFiles.has(root)),
    filesOnly: roots.filter((root) => !fromDisk.has(root)),
  };
}

/** The first five roots, then a count of the rest. */
function listRoots(roots: readonly string[]): string {
  return roots.slice(0, 5).join(', ') + (roots.length > 5 ? ` and ${roots.length - 5} more` : '');
}

/** One clause for the attempt detail when the two root sources disagree. */
function rootSourceNote({ diskOnly, filesOnly }: DeployedPackageRoots): string {
  const clauses = [
    ...(diskOnly.length > 0
      ? [
          `${diskOnly.length} package root(s) on disk are missing from extractor-metadata.json ` +
            `files and were inventoried: ${listRoots(diskOnly)}`,
        ]
      : []),
    ...(filesOnly.length > 0
      ? [
          `${filesOnly.length} package root(s) listed in extractor-metadata.json files are not ` +
            `real folders on disk: ${listRoots(filesOnly)}`,
        ]
      : []),
  ];
  return clauses.length > 0 ? ` [inventory: ${clauses.join('; ')}]` : '';
}

/**
 * Build the package inventory that the selected deploy output can actually
 * evidence: the shipped workspace projects (already bound to their deployed
 * manifests by {@link shippedProjectInfos}) plus the `name@version` of every
 * installed package root ({@link deployedPackageRoots}). Each root manifest is
 * read through the same lexical and realpath containment as project paths, so
 * a root that resolves outside the deployment fails the rung instead of
 * binding an attestation to it.
 */
function deployedPackageInventory(
  targetFolder: string,
  roots: readonly string[],
  shippedProjects: WorkspaceProjectInfo[],
): Set<string> {
  const inventory = new Set(
    shippedProjects.map((project) => packageKey(project.name, project.version)),
  );
  for (const root of roots) {
    const relativeManifest = `${root}/package.json`;
    const manifest = assertDeployContained(
      targetFolder,
      relativeManifest,
      `extractor-metadata.json files entry ${JSON.stringify(relativeManifest)}`,
    );
    let pkg: { name?: unknown; version?: unknown };
    try {
      pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')) as typeof pkg;
    } catch (err) {
      throw new Error(
        `cannot read deployed package manifest ${manifest}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (typeof pkg.name === 'string' && typeof pkg.version === 'string') {
      inventory.add(packageKey(pkg.name, pkg.version));
    }
  }
  return inventory;
}

/**
 * Require the SBOM's `name@version` set to equal the deployment's. Returns a
 * note for the attempt detail when the root sources disagree; throws, with
 * that note, when the sets differ.
 */
function verifyDeployedDependencyInventory(
  bom: CdxBom,
  targetFolder: string,
  meta: ExtractorMetadata,
  shippedProjects: WorkspaceProjectInfo[],
): string {
  // The deploy output can prove the complete name@version set, but without a
  // bound lockfile it cannot prove package bytes or registry dependency-edge
  // equivalence. README.md documents this deliberately narrow guarantee.
  const packageRoots = deployedPackageRoots(targetFolder, meta);
  const note = rootSourceNote(packageRoots);
  let deployed: Set<string>;
  try {
    deployed = deployedPackageInventory(targetFolder, packageRoots.roots, shippedProjects);
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}${note}`, { cause: err });
  }
  const attested = new Set<string>();
  const unverifiable = new Set<string>();

  for (const component of [bom.metadata?.component, ...(bom.components ?? [])]) {
    if (!component) continue;
    const name = packageNameOf(component);
    const version = component.version;
    if (typeof version !== 'string') {
      unverifiable.add(`${name}@${version ?? '<missing version>'}`);
      continue;
    }
    const key = packageKey(name, version);
    attested.add(key);
    if (!deployed.has(key)) unverifiable.add(key);
  }

  const unreported = [...deployed].filter((key) => !attested.has(key));
  const problems: string[] = [];
  if (unverifiable.size > 0)
    problems.push(
      `workspace dependency inventory is not bound to the selected deploy output: ` +
        `${[...unverifiable].toSorted(compareOrdinal).join(', ')} not materialized at the ` +
        `attested version in the selected deploy output`,
    );
  if (unreported.length > 0)
    problems.push(
      `selected deploy output contains ${unreported.toSorted(compareOrdinal).join(', ')} ` +
        `that is not reported by the workspace SBOM`,
    );
  if (problems.length > 0) throw new Error(problems.join('; ') + note);
  return note;
}

/** How a pnpm version fares as the SBOM generator, from measured behaviour. */
export type GeneratorVerdict = 'supported' | 'unproven' | 'unsupported';

/**
 * Classify a pnpm version as the `pnpm sbom --lockfile-only --split` generator.
 *
 * - Below 11: no `pnpm sbom` command (10.30.3 answers `Command "sbom" not found`).
 * - 11.0 to 11.7: no `--split` (11.7.0 answers `Unknown option: 'split'`; the
 *   option arrived in 11.8).
 * - 11.8 and later 11.x: supported (the testbed runs 11.11.0).
 * - 12 and later: unproven. 12.6.0 exits 0 and writes nothing for
 *   `--split --filter <project>...`, so a run on it ends in the zero-document
 *   failure, not an SBOM. Used only when no supported pnpm is found, so a
 *   fixed 12.x works without a plugin release.
 */
export function classifyPnpmGenerator(version: string): {
  verdict: GeneratorVerdict;
  reason: string;
} {
  const match = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) {
    return {
      verdict: 'unsupported',
      reason: `version unknown (--version printed ${JSON.stringify(version)})`,
    };
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] !== undefined;
  if (major < 11) {
    return { verdict: 'unsupported', reason: `pnpm ${version} has no \`sbom\` command` };
  }
  if (major === 11 && (minor < 8 || (minor === 8 && patch === 0 && prerelease))) {
    return {
      verdict: 'unsupported',
      reason: `pnpm ${version} has no \`--split\` for \`pnpm sbom\` (added in 11.8)`,
    };
  }
  if (major === 11) return { verdict: 'supported', reason: '' };
  return {
    verdict: 'unproven',
    reason: `pnpm ${version} is not known to emit \`sbom --split\` documents (12.6.0 emits none)`,
  };
}

/** The last line of `pnpm --version` output that looks like a version. */
function reportedVersion(stdout: string): string {
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.findLast((line) => /^\d+\.\d+\.\d+/.test(line)) ?? lines.at(-1) ?? '';
}

export interface ResolvedPnpm {
  /** The pnpm to spawn, when one can generate the SBOM. */
  bin?: string;
  /** The version that pnpm reported for itself. */
  version?: string;
  /** Appended to attempt details: which pnpm ran when it is not Rush's own,
   * or why none could. */
  note: string;
}

const PNPM_REMEDIATION =
  'sbom-rush reads the v9 workspace lockfile through `pnpm sbom --split`, which needs ' +
  'pnpm 11.8 or a later 11.x; the repo itself can stay on its own pnpm. Put such a pnpm on ' +
  'PATH (for example `npm install --global pnpm@11`) and re-run';

/**
 * Which pnpm generates the SBOM. The gate is the version of the pnpm that
 * would run, not rush.json's `pnpmVersion`: the lockfile it reads is the same
 * v9 format under pnpm 10, 11 and 12, so a repo installed with pnpm 10 is
 * served by a pnpm 11.8+ generator.
 *
 * Candidates are Rush's own copy (common/temp/pnpm-local), then the first
 * trusted PATH pnpm; each reports its version from Rush's workspace folder.
 * The first supported candidate wins, and an unproven one (pnpm 12) is used
 * only when no supported one exists. On Windows the local bin is a .cmd shim;
 * the shell-mode spawn in {@link run} handles it.
 */
export function resolvePnpm(
  repo: RushRepo,
  targetFolder: string,
  exec: CommandRunner = run,
): ResolvedPnpm {
  const localBase = rushPnpmBin(repo);
  const local = (
    process.platform === 'win32' ? [`${localBase}.CMD`, `${localBase}.cmd`, localBase] : [localBase]
  ).find((candidate) => fs.existsSync(candidate));
  const trusted = resolveTrustedTool('pnpm', targetFolder);
  const candidates = [
    ...(local ? [{ bin: local, label: "Rush's pnpm (common/temp/pnpm-local)" }] : []),
    ...(trusted && trusted !== local ? [{ bin: trusted, label: `PATH pnpm (${trusted})` }] : []),
  ];
  if (candidates.length === 0) {
    return {
      note:
        "no pnpm found: Rush's copy at common/temp/pnpm-local is missing (run `rush install`) " +
        'and no trusted PATH pnpm exists',
    };
  }

  const workspace = rushWorkspaceRoot(repo);
  const cwd = fs.existsSync(workspace) ? workspace : repo.rushJsonFolder;
  const probed = candidates.map(({ bin, label }) => {
    const result = exec({ bin, args: ['--version'], cwd });
    const version = result.status === 0 ? reportedVersion(result.stdout) : '';
    const { verdict, reason } = classifyPnpmGenerator(version);
    return { bin, label, version, verdict, reason };
  });
  const pick =
    probed.find((candidate) => candidate.verdict === 'supported') ??
    probed.find((candidate) => candidate.verdict === 'unproven');
  if (!pick) {
    const found = probed.map((c) => `${c.label} is ${c.version || 'unknown'}: ${c.reason}`);
    return { note: `no pnpm here can generate the SBOM: ${found.join('; ')}. ${PNPM_REMEDIATION}` };
  }
  const notes = [
    ...(pick.bin === local ? [] : [`using PATH pnpm ${pick.version} (${pick.bin})`]),
    ...(pick.verdict === 'unproven' ? [pick.reason] : []),
  ];
  return {
    bin: pick.bin,
    version: pick.version,
    note: notes.length > 0 ? ` [${notes.join('; ')}]` : '',
  };
}

/**
 * The §2 fallback ladder. Each rung's trigger to advance is a concrete
 * observed failure, and every attempt is recorded for the receipt.
 *
 * Rung 1 — `pnpm sbom` inside the deploy folder. Verified failing on pnpm
 *   11.11.0 (rush deploy ships no lockfile), kept first because it is the
 *   cheapest and would become correct the day pnpm can read the store there.
 * Rung 2 — lockfile-mode at Rush's generated workspace root, filtered to the
 *   deployed project's closure, split per package, merged, workspace edges
 *   restored from the shipped manifests.
 * Rung 3 — cdxgen against the deploy folder, when a cdxgen binary is on PATH.
 *
 * Every rung must pass the same acceptance gate: all projects listed in
 * extractor-metadata.json appear in the SBOM.
 */
export function generateSbom(
  repo: RushRepo,
  scenario: DeployScenario,
  targetFolder: string,
  meta: ExtractorMetadata,
  pnpmLadderBlocked: string | null,
  exec: CommandRunner = run,
): GenerateOutcome {
  const attempts: RungAttempt[] = [];
  const mainProject = meta.mainProjectName;
  const mainPath = meta.projects.find((p) => p.projectName === mainProject)?.path;
  const mainProjectFolder =
    mainPath === undefined
      ? undefined
      : assertDeployContained(
          targetFolder,
          mainPath,
          `main project ${JSON.stringify(mainProject)} projects[].path`,
        );
  const projects = shippedProjectInfos(targetFolder, meta, scenario.includeDevDependencies);
  const shippedNames = meta.projects.map((p) => p.projectName);
  const prodFlags = scenario.includeDevDependencies ? [] : ['--prod'];
  const {
    bin: pnpm,
    version: pnpmVersion,
    note: pnpmNote,
  }: ResolvedPnpm = pnpmLadderBlocked ? { note: '' } : resolvePnpm(repo, targetFolder, exec);

  const accept = (
    bom: CdxBom,
    rung: 1 | 2 | 3,
    method: string,
    note = '',
  ): GenerateOutcome | undefined => {
    const missing = missingShippedProjects(bom, mainProject, shippedNames);
    if (missing.length > 0) {
      attempts.push({
        rung,
        method,
        outcome: 'failed',
        detail: `SBOM omits shipped workspace projects: ${missing.join(', ')}${note}`,
      });
      return undefined;
    }
    attempts.push({ rung, method, outcome: 'succeeded', detail: `acceptance gate passed${note}` });
    return { bom, rung, method, attempts };
  };

  // Rung 1
  if (pnpmLadderBlocked) {
    attempts.push({
      rung: 1,
      method: 'pnpm-sbom-deploy-folder',
      outcome: 'unavailable',
      detail: pnpmLadderBlocked,
    });
  } else if (!pnpm) {
    attempts.push({
      rung: 1,
      method: 'pnpm-sbom-deploy-folder',
      outcome: 'unavailable',
      detail: pnpmNote,
    });
  } else if (!mainPath) {
    attempts.push({
      rung: 1,
      method: 'pnpm-sbom-deploy-folder',
      outcome: 'failed',
      detail: `extractor-metadata.json lists no path for ${mainProject}`,
    });
  } else {
    // --ignore-workspace: the deploy folder is a standalone artifact; without
    // it pnpm walks up from the deploy folder and can adopt an unrelated
    // enclosing workspace (observed when a Rush repo is nested in one).
    const result = exec({
      bin: pnpm,
      args: [
        'sbom',
        '--sbom-format',
        'cyclonedx',
        '--sbom-spec-version',
        '1.6',
        '--ignore-workspace',
        ...prodFlags,
      ],
      cwd: mainProjectFolder!,
    });
    if (result.status === 0 && result.stdout.trim().startsWith('{')) {
      try {
        const bom = JSON.parse(result.stdout) as CdxBom;
        const outcome = accept(bom, 1, 'pnpm-sbom-deploy-folder', pnpmNote);
        if (outcome) return outcome;
      } catch (err) {
        attempts.push({
          rung: 1,
          method: 'pnpm-sbom-deploy-folder',
          outcome: 'failed',
          detail: `unparseable pnpm sbom output: ${err instanceof Error ? err.message : String(err)}${pnpmNote}`,
        });
      }
    } else {
      attempts.push({
        rung: 1,
        method: 'pnpm-sbom-deploy-folder',
        outcome: 'failed',
        detail: firstLineOfError(result.stderr, result.stdout) + pnpmNote,
      });
    }
  }

  // Rung 2
  const lockfileRefusal =
    !pnpmLadderBlocked && pnpm && fs.existsSync(rushWorkspaceRoot(repo))
      ? workspaceLockfileRefusal(repo)
      : null;
  if (pnpmLadderBlocked) {
    attempts.push({
      rung: 2,
      method: 'pnpm-sbom-workspace-split-merge',
      outcome: 'unavailable',
      detail: pnpmLadderBlocked,
    });
  } else if (!pnpm) {
    attempts.push({
      rung: 2,
      method: 'pnpm-sbom-workspace-split-merge',
      outcome: 'unavailable',
      detail: pnpmNote,
    });
  } else if (!fs.existsSync(rushWorkspaceRoot(repo))) {
    attempts.push({
      rung: 2,
      method: 'pnpm-sbom-workspace-split-merge',
      outcome: 'unavailable',
      detail:
        'the generated workspace at common/temp does not exist — run `rush install` ' +
        '(or `rush update`) first so lockfile-mode pnpm sbom has a workspace to read',
    });
  } else if (lockfileRefusal) {
    attempts.push({
      rung: 2,
      method: 'pnpm-sbom-workspace-split-merge',
      outcome: 'unavailable',
      detail: lockfileRefusal,
    });
  } else {
    const result = exec({
      bin: pnpm,
      args: [
        'sbom',
        '--sbom-format',
        'cyclonedx',
        '--sbom-spec-version',
        '1.6',
        '--lockfile-only',
        ...prodFlags,
        '--filter',
        `${mainProject}...`,
        '--split',
      ],
      cwd: rushWorkspaceRoot(repo),
    });
    if (result.status === 0) {
      try {
        const splits = parseNdjson(result.stdout);
        if (splits.length === 0) {
          const hint =
            classifyPnpmGenerator(pnpmVersion ?? '').verdict === 'unproven'
              ? PNPM_REMEDIATION
              : `check that ${mainProject} is a project of Rush's workspace (run \`rush install\`)`;
          throw new Error(
            `pnpm ${pnpmVersion ?? '(version unknown)'} exited 0 but emitted no SBOM documents ` +
              `for \`pnpm sbom --lockfile-only --filter ${mainProject}... --split\`; ${hint}`,
          );
        }
        const merged = mergeSplitBoms(splits, mainProject, projects);
        const inventoryNote = verifyDeployedDependencyInventory(
          merged,
          targetFolder,
          meta,
          projects,
        );
        const outcome = accept(
          merged,
          2,
          'pnpm-sbom-workspace-split-merge',
          inventoryNote + pnpmNote,
        );
        if (outcome) return outcome;
      } catch (err) {
        attempts.push({
          rung: 2,
          method: 'pnpm-sbom-workspace-split-merge',
          outcome: 'failed',
          detail: (err instanceof Error ? err.message : String(err)) + pnpmNote,
        });
      }
    } else {
      attempts.push({
        rung: 2,
        method: 'pnpm-sbom-workspace-split-merge',
        outcome: 'failed',
        detail: firstLineOfError(result.stderr, result.stdout) + pnpmNote,
      });
    }
  }

  // Rung 3
  const cdxgen = resolveTrustedTool('cdxgen', targetFolder);
  if (!cdxgen) {
    attempts.push({
      rung: 3,
      method: 'cdxgen-deploy-folder',
      outcome: 'unavailable',
      detail: 'no cdxgen on a trusted PATH (current-directory lookup disabled)',
    });
  } else {
    const cdxgenCheck = exec({ bin: cdxgen, args: ['--version'], cwd: targetFolder });
    if (cdxgenCheck.status !== 0) {
      attempts.push({
        rung: 3,
        method: 'cdxgen-deploy-folder',
        outcome: 'unavailable',
        detail: 'no cdxgen on a trusted PATH (current-directory lookup disabled)',
      });
    } else {
      const outFile = path.join(
        targetFolder,
        `.sbom-rush-cdxgen-${randomBytes(6).toString('hex')}.json`,
      );
      const result = exec({
        bin: cdxgen,
        args: ['-t', 'js', '--spec-version', '1.6', '-o', outFile, '.'],
        cwd: targetFolder,
      });
      try {
        if (result.status === 0 && fs.existsSync(outFile)) {
          const bom = JSON.parse(fs.readFileSync(outFile, 'utf8')) as CdxBom;
          const outcome = accept(bom, 3, 'cdxgen-deploy-folder');
          if (outcome) return outcome;
        } else {
          attempts.push({
            rung: 3,
            method: 'cdxgen-deploy-folder',
            outcome: 'failed',
            detail: firstLineOfError(result.stderr, result.stdout),
          });
        }
      } catch (err) {
        attempts.push({
          rung: 3,
          method: 'cdxgen-deploy-folder',
          outcome: 'failed',
          detail: `unparseable cdxgen output: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        fs.rmSync(outFile, { force: true });
      }
    }
  }

  return { attempts };
}
