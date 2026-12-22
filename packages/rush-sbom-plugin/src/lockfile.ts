import fs from 'node:fs';
import path from 'node:path';
import { JSON_SCHEMA, loadAll } from 'js-yaml';
import { z } from 'zod';
import { parseJsonc } from './jsonc.js';
import { compareOrdinal } from './order.js';
import type { RushProject, RushRepo } from './types.js';

/** The only `lockfileVersion` the reader accepts. pnpm 10.30.3, 11.11.0 and
 * 12.6.0 all write it (`src/__fixtures__/lockfiles/`). */
export const LOCKFILE_VERSION = '9.0';

const stringMap = z.record(z.string(), z.string());

const importerDependencies = z.record(
  z.string(),
  z.looseObject({ specifier: z.string(), version: z.string() }),
);

const importerSchema = z.looseObject({
  dependencies: importerDependencies.optional(),
  optionalDependencies: importerDependencies.optional(),
  devDependencies: importerDependencies.optional(),
});

const packageSchema = z.looseObject({
  resolution: z.looseObject({
    integrity: z.string().optional(),
    tarball: z.string().optional(),
    type: z.string().optional(),
  }),
  version: z.string().optional(),
});

const snapshotSchema = z.looseObject({
  dependencies: stringMap.optional(),
  optionalDependencies: stringMap.optional(),
});

const lockfileSchema = z.looseObject({
  importers: z.record(z.string(), importerSchema),
  packages: z.record(z.string(), packageSchema).optional(),
  snapshots: z.record(z.string(), snapshotSchema).optional(),
});

export type LockfileImporter = z.infer<typeof importerSchema>;
export type LockfilePackage = z.infer<typeof packageSchema>;
export type LockfileSnapshot = z.infer<typeof snapshotSchema>;

/** The project document of a v9 pnpm lockfile. */
export interface WorkspaceLockfile {
  /** Where it was read from, for messages. */
  file: string;
  importers: Record<string, LockfileImporter>;
  /** Keyed `name@version`: resolution and package metadata. */
  packages: Record<string, LockfilePackage>;
  /** Keyed by dependency path (`name@version` plus any patch and peer
   * suffixes): the resolved dependencies of one instance. */
  snapshots: Record<string, LockfileSnapshot>;
}

function versionRefusal(file: string, declared: unknown, document?: number): string {
  const which = document === undefined ? '' : ` in YAML document ${document}`;
  const shown =
    declared === undefined ? 'no lockfileVersion' : `lockfileVersion ${JSON.stringify(declared)}`;
  return (
    `${file} declares ${shown}${which}, but sbom-rush reads lockfile v9 only ` +
    `(lockfileVersion '${LOCKFILE_VERSION}', as pnpm 10, 11 and 12 write it) - upgrade the ` +
    `repo's pnpm (rush.json "pnpmVersion") and run \`rush update\``
  );
}

/**
 * Parse a pnpm lockfile.
 *
 * The YAML is loaded with js-yaml's JSON schema (no custom tags), aliases are
 * refused (pnpm writes none), and a duplicated mapping key is an error.
 *
 * pnpm 11 and later can write two YAML documents: a boot document recording
 * pnpm itself, then the project lockfile. pnpm's own documentation says to
 * treat the last document as the project lockfile, and both declare the same
 * `lockfileVersion` (pnpm.io/lockfile). pnpm 12.6.0 writes this form when
 * `package.json` pins pnpm through `packageManager`
 * (`src/__fixtures__/lockfiles/pnpm-12.6.0-two-documents`). Every document
 * must declare v9; more than two documents is refused.
 */
export function parseLockfile(text: string, file: string): WorkspaceLockfile {
  let documents: unknown[];
  try {
    documents = loadAll(text, { filename: file, schema: JSON_SCHEMA, json: false, maxAliases: 0 });
  } catch (err) {
    throw new Error(
      `cannot parse ${file} as YAML: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (documents.length === 0) throw new Error(`${file} is empty`);
  if (documents.length > 2) {
    throw new Error(
      `${file} holds ${documents.length} YAML documents; a pnpm lockfile holds one, or two ` +
        `when pnpm writes its boot document first`,
    );
  }
  for (const [index, document] of documents.entries()) {
    const declared =
      document !== null && typeof document === 'object'
        ? (document as { lockfileVersion?: unknown }).lockfileVersion
        : undefined;
    if (declared !== LOCKFILE_VERSION) {
      throw new Error(versionRefusal(file, declared, documents.length > 1 ? index + 1 : undefined));
    }
  }

  const parsed = lockfileSchema.safeParse(documents.at(-1));
  if (!parsed.success) {
    throw new Error(`${file} is not a pnpm v9 lockfile: ${z.prettifyError(parsed.error)}`);
  }
  return {
    file,
    importers: parsed.data.importers,
    packages: parsed.data.packages ?? {},
    snapshots: parsed.data.snapshots ?? {},
  };
}

/** The subspace a Rush project belongs to when rush.json names none. */
export const DEFAULT_SUBSPACE = 'default';

const subspacesSchema = z.looseObject({
  subspacesEnabled: z.boolean().optional(),
  subspaceNames: z.array(z.string()).optional(),
});

/** Where Rush keeps its subspace configuration. */
function subspacesFile(repo: RushRepo): string {
  return path.join(repo.rushJsonFolder, 'common', 'config', 'rush', 'subspaces.json');
}

const subspacesCache = new WeakMap<RushRepo, ReadonlySet<string> | null>();
const projectsByNameCache = new WeakMap<RushRepo, Map<string, RushProject>>();

/**
 * The repo's Rush subspaces, or undefined when the feature is off: no
 * `common/config/rush/subspaces.json`, or one whose `subspacesEnabled` is not
 * true. Rush always adds the `default` subspace to the declared names.
 */
export function rushSubspaceNames(repo: RushRepo): ReadonlySet<string> | undefined {
  const cached = subspacesCache.get(repo);
  if (cached !== undefined) return cached ?? undefined;
  const file = subspacesFile(repo);
  if (!fs.existsSync(file)) {
    subspacesCache.set(repo, null);
    return undefined;
  }
  let parsed: z.infer<typeof subspacesSchema>;
  try {
    parsed = subspacesSchema.parse(parseJsonc(fs.readFileSync(file, 'utf8')));
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  if (parsed.subspacesEnabled !== true) {
    subspacesCache.set(repo, null);
    return undefined;
  }
  const names = new Set([...(parsed.subspaceNames ?? []), DEFAULT_SUBSPACE]);
  subspacesCache.set(repo, names);
  return names;
}

/**
 * The subspace whose lockfile describes a deployment, or undefined when the
 * repo has no subspaces and Rush keeps one lockfile.
 *
 * As in Rush, a project belongs to the subspace its rush.json entry names in
 * `subspaceName`, or to `default` when it names none, and a name that
 * subspaces.json does not declare is an error. Each subspace is a separate pnpm
 * workspace with its own lockfile, so every shipped project must belong to the
 * same one; projects of another subspace reach a deployment only as injected
 * copies, which are not shipped projects.
 */
export function deploymentSubspace(
  repo: RushRepo,
  mainProject: string,
  shippedProjects: readonly string[],
): string | undefined {
  const subspaces = rushSubspaceNames(repo);
  if (!subspaces) return undefined;
  let projectByName = projectsByNameCache.get(repo);
  if (!projectByName) {
    projectByName = new Map(repo.projects.map((p) => [p.packageName, p]));
    projectsByNameCache.set(repo, projectByName);
  }
  const projectsBySubspace = new Map<string, string[]>();
  for (const name of shippedProjects) {
    const project = projectByName.get(name);
    // A shipped project rush.json does not list is reported when it is bound
    // to its importer; it has no subspace to contribute here.
    if (!project) continue;
    // Rush treats an empty subspaceName as none.
    const subspace = project.subspaceName || DEFAULT_SUBSPACE;
    if (!subspaces.has(subspace)) {
      throw new Error(
        `rush.json puts ${name} in the subspace ${JSON.stringify(subspace)}, which ` +
          `${subspacesFile(repo)} does not declare`,
      );
    }
    let list = projectsBySubspace.get(subspace);
    if (!list) projectsBySubspace.set(subspace, (list = []));
    list.push(name);
  }
  if (projectsBySubspace.size > 1) {
    const listed = [...projectsBySubspace]
      .toSorted(([a], [b]) => compareOrdinal(a, b))
      .map(([subspace, names]) => `${subspace}: ${names.toSorted(compareOrdinal).join(', ')}`)
      .join('; ');
    throw new Error(
      `the deployment of ${mainProject} ships projects from more than one Rush subspace ` +
        `(${listed}); each subspace has its own lockfile, and sbom-rush describes a ` +
        `deployment from one`,
    );
  }
  return projectsBySubspace.keys().next().value ?? DEFAULT_SUBSPACE;
}

/**
 * The pnpm workspace Rush generates and installs into: `common/temp`, or
 * `common/temp/<subspace>` for a subspace. Rush's own rule is
 * `Subspace.getSubspaceTempFolderPath()` in rush-lib.
 */
export function rushWorkspaceRoot(repo: RushRepo, subspace?: string): string {
  const temp = path.join(repo.rushJsonFolder, 'common', 'temp');
  return subspace === undefined ? temp : path.join(temp, subspace);
}

/**
 * Read the lockfile of a Rush workspace (`rushWorkspaceRoot`), which is the
 * installation `rush deploy` copies from: Rush's single workspace, or one
 * subspace's when `subspace` is given ({@link deploymentSubspace}).
 */
export function readWorkspaceLockfile(repo: RushRepo, subspace?: string): WorkspaceLockfile {
  const file = path.join(rushWorkspaceRoot(repo, subspace), 'pnpm-lock.yaml');
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(
      `the ${subspace === undefined ? 'workspace' : `subspace ${JSON.stringify(subspace)}`} ` +
        `lockfile ${file} is missing - run \`rush install\` (or \`rush update\`) first`,
      { cause: err },
    );
  }
  return parseLockfile(text, file);
}

/**
 * The dependency path a lockfile reference names, following pnpm's own rule
 * (`refToRelative` in pnpm's dependency-path package): a reference is either
 * a full `name@version...` path (an `npm:` alias, or any scoped path) or a
 * bare version that takes the dependency's own name. Returns undefined for a
 * `link:` reference, which names a workspace folder instead.
 */
export function dependencyPathOf(reference: string, name: string): string | undefined {
  if (reference.startsWith('link:')) return undefined;
  if (reference.startsWith('@')) return reference;
  const at = reference.indexOf('@');
  if (at === -1) return `${name}@${reference}`;
  const colon = reference.indexOf(':');
  const bracket = reference.indexOf('(');
  if ((colon === -1 || at < colon) && (bracket === -1 || at < bracket)) return reference;
  return `${name}@${reference}`;
}

/**
 * Strip the patch and peer suffixes from a dependency path, leaving the
 * `name@version` key of its `packages` entry. pnpm writes the suffixes as
 * trailing parenthesised groups, patch first: `a@1.0.0(patch_hash=…)(react@18.3.1)`.
 */
export function packageKeyOf(dependencyPath: string): string {
  if (!dependencyPath.endsWith(')')) return dependencyPath;
  let open = 1;
  for (let index = dependencyPath.length - 2; index >= 0; index--) {
    const char = dependencyPath[index];
    if (char === '(') open--;
    else if (char === ')') open++;
    else if (open === 0) return dependencyPath.slice(0, index + 1);
  }
  return dependencyPath;
}

/**
 * The pnpm patch hash of a dependency path, or undefined when the package is
 * installed unpatched. pnpm writes it as the first parenthesised group after
 * `name@version`: `mri@1.2.0(patch_hash=…)`, `a@1.0.0(patch_hash=…)(react@18.3.1)`.
 */
export function patchHashOf(dependencyPath: string): string | undefined {
  const suffix = dependencyPath.slice(packageKeyOf(dependencyPath).length);
  return /^\(patch_hash=([^()]+)\)/.exec(suffix)?.[1];
}

/** Split a `name@version` package key. */
export function splitPackageKey(key: string): { name: string; version: string } | undefined {
  const at = key.indexOf('@', 1);
  if (at <= 0 || at === key.length - 1) return undefined;
  return { name: key.slice(0, at), version: key.slice(at + 1) };
}
