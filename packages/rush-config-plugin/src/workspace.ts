import fs from 'node:fs';
import path from 'node:path';
import { ReadContext, liveReads } from './read-context.js';
import { readProjects, readRegistry, registryFile, type CompiledValidators } from './registry.js';
import type { Project, Registry } from './types.js';

/**
 * Workspace metadata, read once per invocation: the registry, the projects `rush.json` registers
 * (each checked against its `package.json`) and a cache of compiled schema validators.
 *
 * Resolving one project/domain pair used to re-read all of it, so an operation that resolves
 * every pair (validate, and the affected-consumer pass of preview and apply) did O(P²·D) reads
 * for P projects and D domains. Loading it once makes them O(P·D).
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

/** Reads the workspace through `reads`, which records those reads if it is a recording context. */
export function loadWorkspace(root: string, reads: ReadContext = liveReads): Workspace {
  const registry = readRegistry(root, reads);
  const projects = readProjects(root, reads);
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
  /** `rush.json` and the registry: every answer depends on both. */
  shared: readonly Recorded[];
  /** Each registered project's `package.json`, by package name. */
  manifests: ReadonlyMap<string, Recorded>;
}
const unchanged = ([file, key]: Recorded): boolean => fileState(file).key === key;

/**
 * Workspace metadata for a client's `get` and `explain`, which resolve one project at a time.
 * Reading every `package.json` for each of them made a pass over P projects O(P²). The client
 * keeps one read and reuses it while every file the asked project's answer depends on keeps its
 * status: `rush.json`, the registry and that project's `package.json`, each stat'ed on every
 * call. A change to any of them, a different physical root, or a file that changed within
 * `settledMs` of the read, means a fresh read, as before. Another project's `package.json` does
 * not affect this answer; it is checked by the next fresh read and by every validate and
 * discover, which read the workspace on each call.
 *
 * Documents and schemas are not part of this: every call reads them, as before.
 */
export function workspaceCache(
  now: () => number = () => Date.now(),
): (root: string, project: unknown) => Workspace {
  let snapshot: Snapshot | undefined;
  const current = (kept: Snapshot, root: string, project: unknown): boolean => {
    if (kept.workspace.root !== root || !kept.shared.every(unchanged)) return false;
    const manifest = typeof project === 'string' ? kept.manifests.get(project) : undefined;
    return manifest === undefined || unchanged(manifest);
  };
  return (root, project) => {
    if (snapshot && current(snapshot, root, project)) return snapshot.workspace;
    snapshot = undefined;
    const startedAt = now();
    const workspace = loadWorkspace(root);
    // Recorded after the read: a change after `startedAt` is stamped within `settledMs` of it,
    // so it leaves the read unkept rather than kept with a status newer than its contents.
    let settled = true;
    const record = (file: string): Recorded => {
      const { key, changedMs } = fileState(file);
      if (changedMs > startedAt - settledMs) settled = false;
      return [file, key];
    };
    const shared = [record(path.join(root, 'rush.json')), record(path.join(root, registryFile))];
    const manifests = new Map(
      workspace.projects.map((project): [string, Recorded] => [
        project.packageName,
        record(path.join(root, project.projectFolder, 'package.json')),
      ]),
    );
    if (settled) snapshot = { workspace, shared, manifests };
    return workspace;
  };
}
