import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Git, type IndexEntry } from './git.js';
import { compileGlobs } from './glob.js';
import { parseJsonDocument } from './jsonAst.js';
import { jsonFileRefusal, writeResultFile } from './jsonFile.js';
import { OPTIONS_FILE } from './options.js';
import { compareOrdinal } from './order.js';
import { compileManifestRules, lintManifestDocument } from './rules.js';
import { compileSortConfig, formatManifestAst } from './sort.js';
import {
  ExitCode,
  ManifestPluginError,
  type FormatFailure,
  type FormatFileEntry,
  type FormatReport,
  type Io,
  type LintReport,
  type ManifestViolation,
  type PluginOptions,
  type ProcessRunner,
  type RushConfigurationLike,
  type Scope,
  type WorkspaceProject,
} from './types.js';

const LOG_PREFIX = 'rush-manifest-lint-plugin';
const REPORT_LIMIT = 50;

export const defaultRunner: ProcessRunner = (bin, args, { cwd, input }) => {
  const result = spawnSync(bin, args, {
    cwd,
    input,
    shell: false,
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr ?? Buffer.alloc(0),
    error: result.error,
  };
};

export interface BaseRunRequest {
  rushConfiguration: RushConfigurationLike;
  scope: Scope;
  base?: string;
  fetch?: boolean;
  projects?: readonly string[];
  json?: boolean;
  jsonFile?: string;
  options?: PluginOptions;
  optionsFile?: string;
  io: Io;
  exec?: ProcessRunner;
}

export interface FormatRunRequest extends BaseRunRequest {
  check?: boolean;
}

function normalizeRelFolder(folder: string): string {
  return folder.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Build workspace project metadata from `rushConfiguration`.
 * Prefers `rushConfiguration.projects` when already populated; can also read raw
 * `rushConfiguration.rushConfigurationJson.projects` first when avoiding eager Rush project loads,
 * and falls back to `rushConfiguration.projects` when version metadata is needed.
 */
export function loadWorkspaceInventory(rushConfiguration: RushConfigurationLike): {
  byName: Map<string, WorkspaceProject>;
  byManifestPath: Map<string, WorkspaceProject>;
  ordered: WorkspaceProject[];
} {
  const byName = new Map<string, WorkspaceProject>();
  const byManifestPath = new Map<string, WorkspaceProject>();
  const ordered: WorkspaceProject[] = [];

  // Prefer `rushConfigurationJson.projects` first: Rush populates it in the `RushConfiguration`
  // constructor from `rush.json` without triggering `#initializeAndValidateLocalProjects()`,
  // which would otherwise read every workspace `package.json` from the working tree on a 1-file
  // `--staged` run (and crash if an unrelated unstaged `package.json` has WIP syntax errors).
  if (rushConfiguration.rushConfigurationJson?.projects) {
    for (const p of rushConfiguration.rushConfigurationJson.projects) {
      const rel = normalizeRelFolder(p.projectFolder);
      const manifestPath = rel === '' ? 'package.json' : `${rel}/package.json`;
      const entry: WorkspaceProject = {
        packageName: p.packageName,
        projectRelativeFolder: rel,
        manifestPath,
        reviewCategory: p.reviewCategory,
        shouldPublish: p.shouldPublish === true,
      };
      byName.set(entry.packageName, entry);
      byManifestPath.set(manifestPath, entry);
      ordered.push(entry);
    }
  } else if (rushConfiguration.projects) {
    for (const p of rushConfiguration.projects) {
      const rel = normalizeRelFolder(p.projectRelativeFolder);
      const manifestPath = rel === '' ? 'package.json' : `${rel}/package.json`;
      const entry: WorkspaceProject = {
        packageName: p.packageName,
        projectRelativeFolder: rel,
        manifestPath,
        reviewCategory: p.reviewCategory,
        shouldPublish: p.shouldPublish === true,
        version: p.packageJson?.version,
      };
      byName.set(entry.packageName, entry);
      byManifestPath.set(manifestPath, entry);
      ordered.push(entry);
    }
  }

  ordered.sort((a, b) => compareOrdinal(a.manifestPath, b.manifestPath));
  return { byName, byManifestPath, ordered };
}

interface TargetEntry {
  project: WorkspaceProject;
  /** Every staged target carries the authoritative index blob. */
  indexEntry?: IndexEntry;
}

interface ResolvedTargets {
  targets: TargetEntry[];
  inventory: ReturnType<typeof loadWorkspaceInventory> | undefined;
  escalatedReason?: 'rush.json' | 'plugin-options';
  baseRef?: string;
  mergeBase?: string;
}

function isPotentialManifestPath(relPath: string): boolean {
  return relPath === 'package.json' || relPath.endsWith('/package.json');
}

function detectEscalation(
  touchedPaths: ReadonlySet<string>,
  optionsFile: string,
): 'rush.json' | 'plugin-options' | undefined {
  if (touchedPaths.has('rush.json')) return 'rush.json';
  if (touchedPaths.has(optionsFile)) return 'plugin-options';
  return undefined;
}

/**
 * Resolve targeted workspace manifests for `--all`, `--project`, `--staged`, or `--changed`.
 *
 * Fast-exit guarantee: on `--staged` and `--changed`, when neither `rush.json` nor the plugin
 * options file changed AND zero touched paths end in `package.json`, returns `targets: []`
 * immediately without even touching `rushConfiguration.projects`!
 */
function resolveTargets(
  request: BaseRunRequest,
  git: Git,
  options: PluginOptions,
  optionsFile: string,
): ResolvedTargets {
  const excluded = compileGlobs(options.exclude ?? []);
  const { scope, rushConfiguration, io } = request;
  const repoRoot = rushConfiguration.rushJsonFolder;

  if (scope === 'project') {
    const requested = request.projects ?? [];
    if (requested.length === 0) {
      throw new ManifestPluginError(
        '--project requires at least one package name.',
        ExitCode.Usage,
      );
    }
    const inventory = loadWorkspaceInventory(rushConfiguration);
    const seen = new Set<string>();
    const targets: TargetEntry[] = [];
    const unknown: string[] = [];
    for (const pkgName of requested) {
      if (seen.has(pkgName)) continue;
      seen.add(pkgName);
      const found = inventory.byName.get(pkgName);
      if (!found) unknown.push(pkgName);
      else if (!excluded(found.manifestPath)) targets.push({ project: found });
    }
    if (unknown.length > 0) {
      throw new ManifestPluginError(
        `Unknown project(s) for --project: ${unknown.map((n) => `"${n}"`).join(', ')}.`,
        ExitCode.Usage,
      );
    }
    targets.sort((a, b) => compareOrdinal(a.project.manifestPath, b.project.manifestPath));
    return { targets, inventory };
  }

  if (scope === 'all') {
    const inventory = loadWorkspaceInventory(rushConfiguration);
    const targets = inventory.ordered
      .filter((p) => !excluded(p.manifestPath) && isFile(repoRoot, p.manifestPath))
      .map((project) => ({ project }));
    return { targets, inventory };
  }

  if (scope === 'staged') {
    const { entries, touchedPaths } = git.stagedSnapshot();
    const escalatedReason = detectEscalation(touchedPaths, optionsFile);

    if (!escalatedReason) {
      const stagedManifestCandidates = entries.filter(
        (e) => isPotentialManifestPath(e.path) && !excluded(e.path),
      );
      if (stagedManifestCandidates.length === 0) {
        return { targets: [], inventory: undefined };
      }
      const inventory = loadWorkspaceInventory(rushConfiguration);
      const matched = stagedManifestCandidates.filter((e) => inventory.byManifestPath.has(e.path));
      if (matched.length === 0) {
        return { targets: [], inventory };
      }
      const targets: TargetEntry[] = matched.map((entry) => ({
        project: inventory.byManifestPath.get(entry.path)!,
        indexEntry: entry,
      }));
      targets.sort((a, b) => compareOrdinal(a.project.manifestPath, b.project.manifestPath));
      return { targets, inventory };
    }

    // Escalation changes which paths are selected, not where their bytes come from.
    const inventory = loadWorkspaceInventory(rushConfiguration);
    const indexEntries = git.indexEntries(
      inventory.ordered.map((p) => p.manifestPath).filter((file) => !excluded(file)),
    );
    const targets: TargetEntry[] = indexEntries.map((entry) => ({
      project: inventory.byManifestPath.get(entry.path)!,
      indexEntry: entry,
    }));
    targets.sort((a, b) => compareOrdinal(a.project.manifestPath, b.project.manifestPath));
    return { targets, inventory, escalatedReason };
  }

  // scope === 'changed'
  const { base, mergeBase, fetched } = git.mergeBase(
    request.base ?? options.baseRef,
    optionsFile,
    request.fetch === true,
  );
  if (!request.json) {
    if (fetched && fetched.error === undefined) {
      io.out(`${LOG_PREFIX}: fetched ${fetched.branch} from ${fetched.remote}`);
    } else if (fetched) {
      io.err(
        `${LOG_PREFIX}: could not fetch ${fetched.branch} from ${fetched.remote} (${fetched.error}). Checking against local ${base}.`,
      );
    }
  }
  const { entries, touchedPaths } = git.changedSnapshot(mergeBase);
  const escalatedReason = detectEscalation(touchedPaths, optionsFile);
  if (!escalatedReason) {
    const candidates = entries.filter((e) => isPotentialManifestPath(e.path) && !excluded(e.path));
    if (candidates.length === 0) {
      return { targets: [], inventory: undefined, baseRef: base, mergeBase };
    }
    const inventory = loadWorkspaceInventory(rushConfiguration);
    const targets: TargetEntry[] = [];
    for (const entry of candidates) {
      const project = inventory.byManifestPath.get(entry.path);
      if (project && isFile(repoRoot, project.manifestPath)) {
        targets.push({ project });
      }
    }
    targets.sort((a, b) => compareOrdinal(a.project.manifestPath, b.project.manifestPath));
    return { targets, inventory, baseRef: base, mergeBase };
  }

  const inventory = loadWorkspaceInventory(rushConfiguration);
  const targets = inventory.ordered
    .filter((p) => !excluded(p.manifestPath) && isFile(repoRoot, p.manifestPath))
    .map((project) => ({ project }));
  return { targets, inventory, escalatedReason, baseRef: base, mergeBase };
}

function isFile(root: string, relFile: string): boolean {
  try {
    return fs.lstatSync(path.join(root, relFile)).isFile();
  } catch {
    return false;
  }
}

function readTargetSource(repoRoot: string, target: TargetEntry, git: Git): string {
  if (target.indexEntry) {
    return git.readBlob(target.indexEntry.oid).toString('utf8');
  }
  return fs.readFileSync(path.join(repoRoot, target.project.manifestPath), 'utf8');
}

function worktreeMatchesIndex(file: string, raw: string): boolean {
  try {
    return fs.lstatSync(file).isFile() && fs.readFileSync(file).equals(Buffer.from(raw));
  } catch {
    return false;
  }
}

/** Share manifest reads with dependency-version rules, including out-of-scope siblings. */
function stagedManifestReader(git: Git, targets: readonly TargetEntry[]) {
  const entries = new Map(
    targets.map((target) => [target.project.manifestPath, target.indexEntry]),
  );
  const documents = new Map<string, ReturnType<typeof parseJsonDocument> | undefined>();
  return (file: string): ReturnType<typeof parseJsonDocument> | undefined => {
    if (!documents.has(file)) {
      const entry = entries.has(file) ? entries.get(file) : git.indexEntries([file])[0];
      documents.set(
        file,
        entry ? parseJsonDocument(git.readBlob(entry.oid).toString('utf8')) : undefined,
      );
    }
    return documents.get(file);
  };
}

/** Write `content` atomically via temp + rename in the same directory, preserving file mode. */
function writeFileAtomicPreservingMode(absPath: string, content: string): void {
  const dir = path.dirname(absPath);
  let mode = 0o644;
  try {
    mode = fs.statSync(absPath).mode & 0o777;
  } catch {
    // Keep default 0644 if absent.
  }
  const tmpPath = path.join(dir, `.package.json.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, absPath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error on failed write.
    }
    throw error;
  }
}

function preflightJsonFile(jsonFile: string | undefined, io: Io): ExitCode | undefined {
  if (jsonFile === undefined) return undefined;
  const refusal = jsonFileRefusal(jsonFile);
  if (refusal !== undefined) {
    io.err(`${LOG_PREFIX}: ${refusal}`);
    return ExitCode.Usage;
  }
  return undefined;
}

function emitOutput(
  exitCode: ExitCode,
  report: unknown,
  json: boolean,
  jsonFile: string | undefined,
  io: Io,
): ExitCode {
  if (json) {
    io.out(JSON.stringify(report, null, 2));
  }
  if (jsonFile !== undefined) {
    return writeResultFile(jsonFile, exitCode, report, !json, io) as ExitCode;
  }
  return exitCode;
}

/** Run `rush manifest-lint` in-process and return the typed exit code. */
export function runManifestLint(request: BaseRunRequest): ExitCode {
  const { io } = request;
  const json = request.json === true;
  const jsonFile = request.jsonFile;
  const refusalCode = preflightJsonFile(jsonFile, io);
  if (refusalCode !== undefined) return refusalCode;

  try {
    const options = request.options ?? {};
    const optionsFile = request.optionsFile ?? OPTIONS_FILE;
    const exec = request.exec ?? defaultRunner;
    const repoRoot = request.rushConfiguration.rushJsonFolder;
    const git = new Git(exec, repoRoot);

    const resolved = resolveTargets(request, git, options, optionsFile);
    if (resolved.targets.length === 0) {
      const emptyReport: LintReport = {
        command: 'manifest-lint',
        scope: request.scope,
        ...(resolved.escalatedReason ? { escalatedReason: resolved.escalatedReason } : {}),
        ...(resolved.baseRef ? { baseRef: resolved.baseRef } : {}),
        ...(resolved.mergeBase ? { mergeBase: resolved.mergeBase } : {}),
        checkedCount: 0,
        violationCount: 0,
        parseErrorCount: 0,
        violations: [],
      };
      if (!json) {
        io.out(`${LOG_PREFIX}: no workspace package.json files in scope.`);
      }
      return emitOutput(ExitCode.Ok, emptyReport, json, jsonFile, io);
    }

    const inventory = resolved.inventory ?? loadWorkspaceInventory(request.rushConfiguration);
    const compiled = compileManifestRules(options);
    const violations: ManifestViolation[] = [];
    let parseErrorCount = 0;
    const readStaged =
      request.scope === 'staged' ? stagedManifestReader(git, resolved.targets) : undefined;
    const resolveStagedVersion =
      readStaged &&
      ((sibling: WorkspaceProject): string | undefined => {
        const doc = readStaged(sibling.manifestPath);
        const version =
          doc?.ok && doc.root.kind === 'object' ? doc.root.jsValue['version'] : undefined;
        return typeof version === 'string' ? version : undefined;
      });

    for (const target of resolved.targets) {
      const parsed = readStaged
        ? readStaged(target.project.manifestPath)!
        : parseJsonDocument(readTargetSource(repoRoot, target, git));
      // Populate the project's own version from the already-parsed AST when available.
      if (parsed.ok && parsed.root.kind === 'object' && target.project.version === undefined) {
        const ver = parsed.root.jsValue['version'];
        if (typeof ver === 'string') target.project.version = ver;
      }
      const outcome = lintManifestDocument(
        target.project,
        parsed,
        compiled,
        inventory.byName,
        repoRoot,
        resolveStagedVersion,
      );
      if (outcome.hasParseError) parseErrorCount++;
      violations.push(...outcome.violations);
    }

    const report: LintReport = {
      command: 'manifest-lint',
      scope: request.scope,
      ...(resolved.escalatedReason ? { escalatedReason: resolved.escalatedReason } : {}),
      ...(resolved.baseRef ? { baseRef: resolved.baseRef } : {}),
      ...(resolved.mergeBase ? { mergeBase: resolved.mergeBase } : {}),
      checkedCount: resolved.targets.length,
      violationCount: violations.length,
      parseErrorCount,
      violations,
    };

    const exitCode: ExitCode =
      parseErrorCount > 0
        ? ExitCode.ParseError
        : violations.length > 0
          ? ExitCode.Violation
          : ExitCode.Ok;

    if (!json) {
      if (resolved.escalatedReason) {
        io.out(
          `${LOG_PREFIX}: ${resolved.escalatedReason} changed; checking all ${resolved.targets.length} workspace manifest(s).`,
        );
      }
      if (violations.length === 0) {
        io.out(
          `${LOG_PREFIX}: ${resolved.targets.length} workspace manifest(s) checked, 0 violations.`,
        );
      } else {
        io.err(
          `${LOG_PREFIX}: ${violations.length} violation(s) across ${resolved.targets.length} workspace manifest(s):`,
        );
        for (const v of violations.slice(0, REPORT_LIMIT)) {
          const loc = v.line !== undefined ? `:${v.line}:${v.column ?? 1}` : '';
          io.err(`  ${v.manifestPath}${loc} [${v.rule}] ${v.message}`);
        }
        if (violations.length > REPORT_LIMIT) {
          io.err(`  … and ${violations.length - REPORT_LIMIT} more`);
        }
        if (violations.some((v) => v.fixable)) {
          io.err('Run `rush manifest-format` to fix canonical key ordering.');
        }
      }
    }

    return emitOutput(exitCode, report, json, jsonFile, io);
  } catch (error) {
    if (error instanceof ManifestPluginError) {
      io.err(`${LOG_PREFIX}: ${error.message}`);
      const errPayload = { error: error.message };
      return emitOutput(error.exitCode, errPayload, json, jsonFile, io);
    }
    throw error;
  }
}

/** Run `rush manifest-format` in-process and return the typed exit code. */
export function runManifestFormat(request: FormatRunRequest): ExitCode {
  const { io } = request;
  const json = request.json === true;
  const jsonFile = request.jsonFile;
  const checkOnly = request.check === true;
  const refusalCode = preflightJsonFile(jsonFile, io);
  if (refusalCode !== undefined) return refusalCode;

  try {
    const options = request.options ?? {};
    const optionsFile = request.optionsFile ?? OPTIONS_FILE;
    const partiallyStagedPolicy = options.partiallyStaged ?? 'index';
    const exec = request.exec ?? defaultRunner;
    const repoRoot = request.rushConfiguration.rushJsonFolder;
    const git = new Git(exec, repoRoot);

    const resolved = resolveTargets(request, git, options, optionsFile);
    if (resolved.targets.length === 0) {
      const emptyReport: FormatReport = {
        command: 'manifest-format',
        mode: checkOnly ? 'check' : 'write',
        scope: request.scope,
        ...(resolved.escalatedReason ? { escalatedReason: resolved.escalatedReason } : {}),
        ...(resolved.baseRef ? { baseRef: resolved.baseRef } : {}),
        ...(resolved.mergeBase ? { mergeBase: resolved.mergeBase } : {}),
        checkedCount: 0,
        changedCount: 0,
        changedFiles: [],
        failures: [],
      };
      if (!json) {
        io.out(`${LOG_PREFIX}: no workspace package.json files in scope.`);
      }
      return emitOutput(ExitCode.Ok, emptyReport, json, jsonFile, io);
    }

    const sortConfig = compileSortConfig(options.rules?.sortOrder);
    const changedFiles: FormatFileEntry[] = [];
    const failures: FormatFailure[] = [];
    const unstaged =
      request.scope === 'staged'
        ? git.unstagedPaths(resolved.targets.map((target) => target.project.manifestPath))
        : new Set<string>();

    for (const target of resolved.targets) {
      const { project, indexEntry } = target;
      const raw = readTargetSource(repoRoot, target, git);
      const parsed = parseJsonDocument(raw);

      if (!parsed.ok) {
        failures.push({
          packageName: project.packageName,
          manifestPath: project.manifestPath,
          reason: 'json-syntax',
          message: `Invalid JSON in ${project.manifestPath}: ${parsed.message}`,
        });
        continue;
      }
      if (parsed.root.kind !== 'object') {
        failures.push({
          packageName: project.packageName,
          manifestPath: project.manifestPath,
          reason: 'json-syntax',
          message: `${project.manifestPath} root value must be a JSON object.`,
        });
        continue;
      }
      // Never format over duplicate keys: writing would silently drop earlier duplicate entries!
      if (parsed.duplicates.length > 0) {
        const dup = parsed.duplicates[0]!;
        failures.push({
          packageName: project.packageName,
          manifestPath: project.manifestPath,
          reason: 'duplicate-keys',
          message: `${project.manifestPath} contains duplicate JSON key "${dup.key}" at ${dup.pointer} (lines ${dup.firstLine} and ${dup.line}); resolve duplicates before formatting.`,
        });
        continue;
      }

      const formatted = formatManifestAst(parsed.root, sortConfig);
      if (formatted === raw) continue;
      const file = path.join(repoRoot, project.manifestPath);
      const indexOnly =
        indexEntry !== undefined &&
        (unstaged.has(project.manifestPath) || !worktreeMatchesIndex(file, raw));

      if (checkOnly) {
        changedFiles.push({
          packageName: project.packageName,
          manifestPath: project.manifestPath,
          target: indexOnly ? 'index-only' : indexEntry ? 'staged' : 'worktree',
        });
        continue;
      }

      if (indexOnly) {
        if (partiallyStagedPolicy === 'refuse') {
          failures.push({
            packageName: project.packageName,
            manifestPath: project.manifestPath,
            reason: 'partially-staged-refused',
            message: `${project.manifestPath} has unstaged edits (partiallyStaged is "refuse"). Stage or stash unstaged edits first.`,
          });
          continue;
        }
        git.replaceIndexBlob(indexEntry, Buffer.from(formatted, 'utf8'));
        changedFiles.push({
          packageName: project.packageName,
          manifestPath: project.manifestPath,
          target: 'index-only',
        });
      } else {
        writeFileAtomicPreservingMode(file, formatted);
        if (indexEntry) {
          // Stage the formatted index bytes, not a new read of the working-tree file.
          git.replaceIndexBlob(indexEntry, Buffer.from(formatted), { prefixFromCwd: true });
          changedFiles.push({
            packageName: project.packageName,
            manifestPath: project.manifestPath,
            target: 'staged',
          });
        } else {
          changedFiles.push({
            packageName: project.packageName,
            manifestPath: project.manifestPath,
            target: 'worktree',
          });
        }
      }
    }

    const report: FormatReport = {
      command: 'manifest-format',
      mode: checkOnly ? 'check' : 'write',
      scope: request.scope,
      ...(resolved.escalatedReason ? { escalatedReason: resolved.escalatedReason } : {}),
      ...(resolved.baseRef ? { baseRef: resolved.baseRef } : {}),
      ...(resolved.mergeBase ? { mergeBase: resolved.mergeBase } : {}),
      checkedCount: resolved.targets.length,
      changedCount: changedFiles.length,
      changedFiles,
      failures,
    };

    const exitCode: ExitCode =
      failures.length > 0
        ? ExitCode.ParseError
        : checkOnly && changedFiles.length > 0
          ? ExitCode.Violation
          : ExitCode.Ok;

    if (!json) {
      for (const failure of failures) {
        io.err(`${LOG_PREFIX}: ${failure.message}`);
      }
      if (checkOnly) {
        if (changedFiles.length > 0) {
          io.err(
            `${LOG_PREFIX}: ${changedFiles.length} of ${resolved.targets.length} workspace manifest(s) are not canonically formatted:`,
          );
          for (const f of changedFiles.slice(0, REPORT_LIMIT)) {
            io.err(`  ${f.manifestPath}`);
          }
          if (changedFiles.length > REPORT_LIMIT) {
            io.err(`  … and ${changedFiles.length - REPORT_LIMIT} more`);
          }
          io.err('Run `rush manifest-format` to format them.');
        } else if (failures.length === 0) {
          io.out(
            `${LOG_PREFIX}: ${resolved.targets.length} workspace manifest(s) in scope, all formatted.`,
          );
        }
      } else {
        if (changedFiles.length > 0) {
          io.out(
            `${LOG_PREFIX}: formatted ${changedFiles.length} of ${resolved.targets.length} workspace manifest(s):`,
          );
          for (const f of changedFiles.slice(0, REPORT_LIMIT)) {
            io.out(`  ${f.manifestPath}`);
          }
          if (changedFiles.length > REPORT_LIMIT) {
            io.out(`  … and ${changedFiles.length - REPORT_LIMIT} more`);
          }
          if (changedFiles.some((f) => f.target === 'index-only')) {
            io.out(
              `${LOG_PREFIX}: partially staged package.json file(s) were formatted in the index only; their unstaged edits are untouched.`,
            );
          }
        } else if (failures.length === 0) {
          io.out(
            `${LOG_PREFIX}: ${resolved.targets.length} workspace manifest(s) in scope, all formatted.`,
          );
        }
      }
    }

    return emitOutput(exitCode, report, json, jsonFile, io);
  } catch (error) {
    if (error instanceof ManifestPluginError) {
      io.err(`${LOG_PREFIX}: ${error.message}`);
      const errPayload = { error: error.message };
      return emitOutput(error.exitCode, errPayload, json, jsonFile, io);
    }
    throw error;
  }
}
