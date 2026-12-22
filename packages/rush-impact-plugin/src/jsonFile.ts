import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_NAME } from './options.js';
import type { GithubOutputValues, ImpactReport, Io, ResultEnvelope } from './types.js';

function statEntry(target: string, stat: (p: string) => fs.Stats): fs.Stats | undefined {
  try {
    return stat(target);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/**
 * Pre-flight refusal for `--json-file`: the parent folder must exist, and the
 * target path itself must NOT exist (non-clobbering family contract).
 */
export function jsonFileRefusal(file: string): string | undefined {
  const folder = path.dirname(file);
  try {
    if (statEntry(folder, fs.statSync)?.isDirectory() !== true) {
      return `--json-file ${file}: the folder ${folder} does not exist`;
    }
    if (statEntry(file, fs.lstatSync) !== undefined) {
      return `--json-file ${file} already exists; pass a path that does not exist (the file is never overwritten)`;
    }
  } catch (error) {
    return `--json-file ${file}: ${error instanceof Error ? error.message : String(error)}`;
  }
  return undefined;
}

/**
 * Atomic non-clobbering publish: writes to an exclusive sibling `.tmp`, flushes
 * to disk, and `link`s into place so an existing target is never overwritten.
 */
export function publishJsonFile(file: string, text: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let fd: number | undefined = fs.openSync(temporary, 'wx', 0o666);
  let published = false;
  let primary: unknown;
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    const opened = fd;
    fd = undefined;
    fs.closeSync(opened);
    fs.linkSync(temporary, file);
    published = true;
  } catch (error) {
    primary = error;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Keep primary write error.
      }
    }
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
      if (!published && primary === undefined && !missing) primary = error;
    }
  }
  if (primary !== undefined) throw primary;
}

export function writeResultFile(
  file: string,
  exitCode: number,
  data: ImpactReport | null,
  errorText: string | undefined,
  announce: boolean,
  io: Io,
): number {
  const envelope: ResultEnvelope = {
    status: exitCode === 0 ? 'success' : 'failure',
    exitCode,
    data,
    ...(errorText === undefined ? {} : { error: errorText }),
  };
  try {
    publishJsonFile(file, `${JSON.stringify(envelope, null, 2)}\n`);
  } catch (error) {
    io.err(
      `${PLUGIN_NAME}: could not write --json-file ${file}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return exitCode === 0 ? 1 : exitCode;
  }
  if (announce) io.out(`Result: ${file}`);
  return exitCode;
}

/**
 * Pre-flight refusal for `--github-output`: GitHub Actions pre-creates `$GITHUB_OUTPUT`
 * as an empty or populated regular file and steps append `key=value` lines to it.
 * We accept a regular file or a new file inside an existing folder, and refuse
 * folders, symlinks, and special files.
 */
export function githubOutputRefusal(file: string): string | undefined {
  const folder = path.dirname(file);
  try {
    if (statEntry(folder, fs.statSync)?.isDirectory() !== true) {
      return `--github-output ${file}: the folder ${folder} does not exist`;
    }
    const existing = statEntry(file, fs.lstatSync);
    if (existing !== undefined) {
      if (existing.isSymbolicLink()) {
        return `--github-output ${file}: refusing to follow a symbolic link`;
      }
      if (!existing.isFile()) {
        return `--github-output ${file}: path exists and is not a regular file`;
      }
    }
  } catch (error) {
    return `--github-output ${file}: ${error instanceof Error ? error.message : String(error)}`;
  }
  return undefined;
}

/** Build deterministic single-line JSON values for GitHub Actions `$GITHUB_OUTPUT`. */
export function buildGithubOutputs(report: ImpactReport): GithubOutputValues {
  const matrix = JSON.stringify({
    include: report.impactedProjects.map((project) => ({
      packageName: project.packageName,
      projectFolder: project.projectFolder,
      direct: project.direct,
    })),
  });
  const base: GithubOutputValues = {
    projects: JSON.stringify(report.packageNames),
    project_folders: JSON.stringify(report.projectFolders),
    project_count: String(report.packageNames.length),
    has_impact: report.packageNames.length > 0 ? 'true' : 'false',
    root_triggered: report.rootTriggered ? 'true' : 'false',
    matrix,
  };
  if (report.deployScenarios === undefined) return base;
  const scenarioNames = report.deployScenarios.map((scenario) => scenario.name);
  const deployMatrix = JSON.stringify({
    include: report.deployScenarios.map((scenario) => ({
      scenario: scenario.name,
      configRelativePath: scenario.configRelativePath,
      deploymentProjectNames: scenario.deploymentProjectNames,
    })),
  });
  return {
    ...base,
    deploy_scenarios: JSON.stringify(scenarioNames),
    deploy_matrix: deployMatrix,
    has_deploy_impact: scenarioNames.length > 0 ? 'true' : 'false',
  };
}

export function formatGithubOutputs(report: ImpactReport): string {
  const values = buildGithubOutputs(report);
  const lines: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (/[\r\n]/.test(value)) {
      throw new Error(`GitHub output "${key}" contains a newline`);
    }
    lines.push(`${key}=${value}`);
  }
  return `${lines.join('\n')}\n`;
}

export function appendGithubOutput(file: string, report: ImpactReport): void {
  const existing = statEntry(file, fs.lstatSync);
  if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`${file} is not a regular file`);
  }
  const text = formatGithubOutputs(report);
  const constants = fs.constants;
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_APPEND |
    ('O_NOFOLLOW' in constants ? constants.O_NOFOLLOW : 0);
  const fd = fs.openSync(file, flags, 0o666);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
