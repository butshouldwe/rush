import { ReadContext, liveReads } from './read-context.js';
import { readProjects, readRegistry, type CompiledValidators } from './registry.js';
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
