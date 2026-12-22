import fs from 'node:fs';
import path from 'node:path';
import { ReadContext, liveReads } from './read-context.js';
import { contained } from './json.js';
import {
  readProjects,
  readRegistry,
  registryFile,
  verifyProjectManifest,
  type CompiledValidators,
} from './registry.js';
import type { Project, Registry } from './types.js';

/**
 * Workspace metadata, read once per invocation: the registry, the projects `rush.json` registers
 * and a cache of compiled schema validators.
 *
 * Resolving one project/domain pair used to re-read all of it, so an operation that resolves
 * every pair (validate, and the affected-consumer pass of preview and apply) did O(P²·D) reads
 * for P projects and D domains. Loading it once makes them O(P·D), while single-project reads
 * (`get`, `explain`, and project-scoped `validate`) verify only the selected project's
 * `package.json` on demand instead of reading all P manifests upfront.
 *
 * The snapshot is read before any candidate is staged, so candidates never stand in for
 * workspace metadata. None could validly do so: the envelope schema admits none of the
 * properties that `rush.json`, a `package.json` or the registry require.
 */
export interface Workspace {
  /** The repository's physical root. */
  readonly root: string;
  readonly registry: Registry;
  readonly projects: readonly Project[];
  /** Registered projects by exact package name. */
  readonly byName: ReadonlyMap<string, Project>;
  /** Compiled validators keyed by the path and content of every schema they compile. */
  readonly validators: Map<string, CompiledValidators>;
}

/**
 * Reads the workspace through `reads`, which records those reads if it is a recording context.
 * When `onlyProjects` is supplied, only those projects have their `package.json` files read.
 */
export function loadWorkspace(
  root: string,
  reads: ReadContext = liveReads,
  onlyProjects?: ReadonlySet<string>,
): Workspace {
  const registry = readRegistry(root, reads);
  const projects = readProjects(root, reads, onlyProjects ? { only: onlyProjects } : undefined);
  return {
    root,
    registry,
    projects,
    byName: new Map(projects.map((project) => [project.packageName, project])),
    validators: new Map(),
  };
}

/**
 * How long before a read a file must have last changed for its status to stand for its
 * contents. A file system stamps changes at some granularity (a second or two on some), so two
 * writes of the same size within one tick can leave a file's status unchanged. A file that
 * changed this close to a read is never taken to be unchanged afterwards.
 */
export const settledMs = 2000;

interface FileState {
  /** Device, inode, mode, size and both change times, or why the file has none. */
  key: string;
  /** When the file last changed: never for a missing file, always for one that cannot be read. */
  changedMs: number;
}
function fileState(file: string): FileState {
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return { key: 'missing', changedMs: -Infinity };
    return {
      key: [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'),
      changedMs: Math.max(stat.mtimeMs, stat.ctimeMs),
    };
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown';
    return { key: `unreadable:${code}`, changedMs: Infinity };
  }
}

type Recorded = readonly [file: string, key: string];
interface Snapshot {
  workspace: Workspace;
  rushJsonFile: string;
  /** `rush.json` and the registry: every answer depends on both. */
  shared: readonly Recorded[];
  /** Verified projects' `package.json` state, populated lazily per queried project. */
  manifests: Map<string, Recorded>;
}
const unchanged = ([file, key]: Recorded): boolean => fileState(file).key === key;

/**
 * Workspace metadata for a client's `get` and `explain`, which resolve one project at a time.
 * Reads `rush.json` and the registry once, and verifies each queried project's `package.json`
 * lazily on demand, keeping both while their filesystem statuses remain unchanged and settled.
 * A single-project `get` therefore reads only that project's `package.json`, while a pass over
 * all P projects still reads each `package.json` at most once.
 *
 * Documents and schemas are not part of this: every call reads them, as before.
 */
export function workspaceCache(
  now: () => number = () => Date.now(),
): (root: string, project: unknown) => Workspace {
  let snapshot: Snapshot | undefined;
  const sharedCurrent = (kept: Snapshot, root: string): boolean =>
    kept.workspace.root === root && kept.shared.every(unchanged);

  return (root, project) => {
    let active = snapshot && sharedCurrent(snapshot, root) ? snapshot : undefined;
    let workspace: Workspace;
    let rushJsonFile: string;
    if (active) {
      workspace = active.workspace;
      rushJsonFile = active.rushJsonFile;
    } else {
      snapshot = undefined;
      const startedAt = now();
      workspace = loadWorkspace(root, liveReads, new Set());
      rushJsonFile = contained(root, 'rush.json');
      let settled = true;
      const record = (file: string): Recorded => {
        const { key, changedMs } = fileState(file);
        if (changedMs > startedAt - settledMs) settled = false;
        return [file, key];
      };
      const shared = [record(path.join(root, 'rush.json')), record(path.join(root, registryFile))];
      if (settled) {
        active = { workspace, rushJsonFile, shared, manifests: new Map() };
        snapshot = active;
      }
    }
    if (typeof project === 'string') {
      const entry = workspace.byName.get(project);
      if (entry) {
        const keptManifest = active?.manifests.get(project);
        if (!keptManifest || !unchanged(keptManifest)) {
          const manifestStartedAt = now();
          verifyProjectManifest(root, entry, rushJsonFile);
          if (active) {
            const manifestFile = path.join(root, entry.projectFolder, 'package.json');
            const { key, changedMs } = fileState(manifestFile);
            if (changedMs <= manifestStartedAt - settledMs) {
              active.manifests.set(project, [manifestFile, key]);
            } else {
              active.manifests.delete(project);
            }
          }
        }
      }
    }
    return workspace;
  };
}
