import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { publishJsonFile } from './jsonFile.js';
import { physicalPath } from './worktreeRegistration.js';

/**
 * Hydration copies an installed checkout's dependency state into a new
 * worktree of the same repository, then lets `rush install` finish the job.
 *
 * It copies only what pnpm and Rush own: `common/temp/node_modules`, each
 * workspace project's `node_modules`, and Rush's install marker. With pnpm's
 * global virtual store those folders hold symlinks into the store and a few
 * thousand small files, so the copy takes seconds whatever the repository
 * depends on.
 *
 * The copy is never the finished install. Several files in it name the
 * folder they were installed in: bin shims (an absolute NODE_PATH), pnpm's
 * workspace state, and the store's registry of projects, which the worktree
 * is not yet in. Rush's marker is therefore re-rooted but kept OLDER than the
 * copied folders, so Rush's own staleness check runs pnpm: a frozen,
 * incremental install that rewrites those files and registers the worktree
 * with the store. `findTemplateReferences` then checks that nothing in the
 * worktree still names the template.
 */

export const MODULES_MANIFEST = '.modules.yaml';
export const INSTALL_FLAG = 'last-install.flag';
export const HOTLINK_STATE = 'rush-hotlink-state.json';
export const COMMITTED_SHRINKWRAP = path.join('common', 'config', 'rush', 'pnpm-lock.yaml');

/** pnpm's hidden hoisting folder, `node_modules/.pnpm/node_modules`, which
 * bin shims put on NODE_PATH. It is not copied before the install: pnpm 10
 * relinks a copied one and races itself (ENOENT on unlink, exit 254). The
 * copied modules manifest drops its entries (dropPrivateHoisting), so the
 * manifest describes what is on disk. pnpm does not rebuild the folder
 * either: on an unchanged lockfile, 10.30.3 and 11.11.0 both leave it out.
 * So restoreHiddenHoist copies the template's after the install when the
 * installed lockfiles match, and the check reinstalls from scratch when they
 * do not and the folder is missing. */
const HIDDEN_HOIST = path.join('.pnpm', 'node_modules');

/** Files at most this large are read when checking for template paths. A
 * bin shim is a few hundred bytes; the workspace state a few hundred KB. */
const MAX_CHECKED_FILE_BYTES = 16 * 1024 * 1024;

export function tempFolderOf(root: string): string {
  return path.join(root, 'common', 'temp');
}

function modulesFolderOf(root: string): string {
  return path.join(tempFolderOf(root), 'node_modules');
}

/** True when `child` is `parent` or below it, compared as given. */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function readJsonObject(file: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${file} is not a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/** Remove `//` and `/* *\/` comments from JSON text, leaving strings alone.
 * Rush's config files allow comments; this is enough to read one key. */
export function stripJsonComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i += 1;
      out += text.slice(start, i);
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function unquoteYamlScalar(raw: string): string | undefined {
  if (raw.startsWith("'")) {
    if (raw.length < 2 || !raw.endsWith("'")) return undefined;
    return raw.slice(1, -1).replaceAll("''", "'");
  }
  if (raw.startsWith('"')) {
    // Escapes are not decoded here, so a path that needs one is refused.
    if (raw.length < 2 || !raw.endsWith('"') || raw.includes('\\')) return undefined;
    return raw.slice(1, -1);
  }
  if (raw.includes(' #')) return undefined;
  return raw;
}

/**
 * The project folders pnpm installed, relative to `common/temp`, from the
 * `packages:` list Rush writes into `common/temp/pnpm-workspace.yaml`. That
 * file is generated from the parsed rush.json, so it is the exact set of
 * importers pnpm linked, with no comments to misread. Undefined when the file
 * is missing or holds anything this reader does not understand.
 */
export function workspaceImporters(tempFolder: string): string[] | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(tempFolder, 'pnpm-workspace.yaml'), 'utf8');
  } catch {
    return undefined;
  }
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages:\s*$/.test(line));
  if (start === -1) return undefined;
  const importers: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const match = /^\s+-\s+(.+?)\s*$/.exec(line);
    if (!match) break;
    const value = unquoteYamlScalar(match[1]!);
    if (value === undefined || value.length === 0) return undefined;
    importers.push(value);
  }
  return importers;
}

/** What an installed checkout's state allows. */
export interface InstallStateInspection {
  hydratable: boolean;
  /** Why not, when `hydratable` is false. */
  reason?: string;
  /** pnpm's store folder as the manifest names it, and by physical path. */
  storeDir?: { written: string; physical: string };
}

/**
 * Whether a checkout's install state can be copied into another checkout.
 * Every refusal names its cause; none is an error.
 *  - Subspaces: each has its own temp folder and marker, not handled yet.
 *  - Rush hotlinks (`rush link-package`, `rush bridge-package`): their state
 *    names another checkout's files, and the next install deletes them.
 *  - Not pnpm's isolated linker on the global virtual store: without the
 *    store, `node_modules/.pnpm` holds every package's files and the copy
 *    would be a second full install's worth of disk.
 */
export function inspectInstallState(root: string): InstallStateInspection {
  const subspacesFile = path.join(root, 'common', 'config', 'rush', 'subspaces.json');
  if (fs.existsSync(subspacesFile)) {
    let enabled: boolean;
    try {
      enabled = /"subspacesEnabled"\s*:\s*true/.test(
        stripJsonComments(fs.readFileSync(subspacesFile, 'utf8')),
      );
    } catch {
      return { hydratable: false, reason: 'common/config/rush/subspaces.json is unreadable' };
    }
    if (enabled) {
      return {
        hydratable: false,
        reason: 'the repo uses Rush subspaces, which hydration does not handle yet',
      };
    }
  }
  const temp = tempFolderOf(root);
  const hotlinks = path.join(temp, HOTLINK_STATE);
  if (fs.existsSync(hotlinks)) {
    let linked = true;
    try {
      const state = readJsonObject(hotlinks);
      const bySubspace = state.linksBySubspace;
      linked =
        typeof bySubspace !== 'object' ||
        bySubspace === null ||
        Object.values(bySubspace).some((links) => !Array.isArray(links) || links.length > 0);
    } catch {
      // unreadable: assume links
    }
    if (linked) {
      return {
        hydratable: false,
        reason: `it has Rush hotlinks (${HOTLINK_STATE}), whose state names another checkout's files`,
      };
    }
  }
  let manifest: Record<string, unknown>;
  try {
    manifest = readJsonObject(path.join(modulesFolderOf(root), MODULES_MANIFEST));
  } catch {
    return {
      hydratable: false,
      reason: `common/temp/node_modules/${MODULES_MANIFEST} is missing or not the JSON pnpm writes`,
    };
  }
  const linker = manifest.nodeLinker ?? 'isolated';
  if (linker !== 'isolated') {
    return {
      hydratable: false,
      reason: `pnpm's nodeLinker is "${String(linker)}", not "isolated"`,
    };
  }
  const { storeDir, virtualStoreDir } = manifest;
  if (
    typeof storeDir !== 'string' ||
    !path.isAbsolute(storeDir) ||
    typeof virtualStoreDir !== 'string'
  ) {
    return {
      hydratable: false,
      reason: `${MODULES_MANIFEST} names no absolute storeDir and virtualStoreDir`,
    };
  }
  const store = physicalPath(storeDir);
  const virtualStore = physicalPath(path.resolve(modulesFolderOf(root), virtualStoreDir));
  if (!isInside(virtualStore, store)) {
    return {
      hydratable: false,
      reason:
        "pnpm's virtual store is inside node_modules, not in the store: turn on pnpm's global virtual store (enableGlobalVirtualStore)",
    };
  }
  const importers = workspaceImporters(temp);
  if (importers === undefined || importers.length === 0) {
    return { hydratable: false, reason: 'common/temp/pnpm-workspace.yaml lists no projects' };
  }
  try {
    const flag = readJsonObject(path.join(temp, INSTALL_FLAG));
    if (typeof flag.rushJsonFolder !== 'string') throw new Error('no rushJsonFolder');
  } catch {
    return { hydratable: false, reason: `common/temp/${INSTALL_FLAG} is missing or unreadable` };
  }
  return { hydratable: true, storeDir: { written: storeDir, physical: store } };
}

/** Maps paths inside the template to the same place in the worktree. */
export class Rerooter {
  public constructor(
    public readonly from: string,
    public readonly to: string,
  ) {}

  public absolute(target: string): string {
    return isInside(target, this.from)
      ? path.join(this.to, path.relative(this.from, target))
      : target;
  }
}

export interface CopyStats {
  dirs: number;
  files: number;
  links: number;
  /** Links whose text changed: relative links out of the template at another
   * depth, and absolute links into it. */
  rebased: number;
}

/**
 * A link that stays inside the template keeps its text, so it points at the
 * same place inside the worktree. A relative link out of the template (into
 * a store outside the checkout, say) is rewritten to reach the same target
 * from the worktree's depth; an absolute link into the template is moved
 * into the worktree. A link through a symlinked folder inside the template
 * (`common/temp/pnpm-store`, shared by share-store-and-cache) counts as
 * inside: it reaches the worktree's own link to the same store.
 */
function linkText(
  sourceLink: string,
  destLink: string,
  text: string,
  map: Rerooter,
  stats: CopyStats,
): string {
  if (path.isAbsolute(text)) {
    const moved = map.absolute(text);
    if (moved !== text) stats.rebased += 1;
    return moved;
  }
  const target = path.resolve(path.dirname(sourceLink), text);
  if (isInside(target, map.from)) return text;
  const rel = path.relative(path.dirname(destLink), target);
  if (rel !== text) stats.rebased += 1;
  return rel;
}

export type HydrateCopyMode = 'auto' | 'clone' | 'js';

export type CloneRunner = (
  bin: string,
  args: readonly string[],
) => { status: number | null; error?: Error };

export interface CopyInstallOptions {
  /** `auto` (default): kernel `cp -cR` on macOS APFS, `cp --reflink=auto -a` on Linux, falling back
   * to JS `copyTree` when unsupported. `clone`: try kernel/reflink clone first on any platform.
   * `js`: force user-space `copyTree`. */
  mode?: HydrateCopyMode;
  platform?: NodeJS.Platform;
  cloneRunner?: CloneRunner;
}

const defaultCloneRunner: CloneRunner = (bin, args) => {
  const result = spawnSync(bin, [...args], { stdio: 'ignore' });
  return { status: result.status, ...(result.error ? { error: result.error } : {}) };
};

let stagingSequence = 0;

function classifyDirent(parent: string, entry: fs.Dirent): 'symlink' | 'dir' | 'file' | 'other' {
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isDirectory()) return 'dir';
  if (entry.isFile()) return 'file';
  if (entry.isBlockDevice() || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket()) {
    return 'other';
  }
  // Rare filesystems report UV_DIRENT_UNKNOWN; resolve with one lstat.
  const st = fs.lstatSync(path.join(parent, entry.name));
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isDirectory()) return 'dir';
  if (st.isFile()) return 'file';
  return 'other';
}

/**
 * After `cp -cR` / `cp --reflink=auto -a` cloned a directory tree inside the kernel, walk only
 * directory entries via `readdirSync(..., { withFileTypes: true })` (1 `getdents` per directory,
 * zero `lstatSync` or `copyFileSync` calls) to record `CopyStats` and rewrite any symlink whose
 * target crosses the template boundary at a different relative depth or via an absolute path.
 */
function inspectAndRebaseClonedTree(
  sourceRoot: string,
  destRoot: string,
  map: Rerooter,
  stats: CopyStats,
): void {
  stats.dirs += 1;
  const stack: Array<[string, string]> = [[sourceRoot, destRoot]];
  while (stack.length > 0) {
    const [fromDir, toDir] = stack.pop()!;
    for (const entry of fs.readdirSync(toDir, { withFileTypes: true })) {
      const kind = classifyDirent(toDir, entry);
      if (kind === 'dir') {
        stats.dirs += 1;
        stack.push([path.join(fromDir, entry.name), path.join(toDir, entry.name)]);
      } else if (kind === 'file') {
        stats.files += 1;
      } else if (kind === 'symlink') {
        const fromLink = path.join(fromDir, entry.name);
        const toLink = path.join(toDir, entry.name);
        const currentText = fs.readlinkSync(toLink);
        const desiredText = linkText(fromLink, toLink, currentText, map, stats);
        if (desiredText !== currentText) {
          fs.unlinkSync(toLink);
          fs.symlinkSync(desiredText, toLink);
        }
        stats.links += 1;
      }
    }
  }
}

export function cloneCommandFor(
  platform: NodeJS.Platform,
  source: string,
  staged: string,
): { bin: string; args: string[] } | undefined {
  if (platform === 'darwin') {
    return { bin: '/bin/cp', args: ['-cR', source, staged] };
  }
  if (platform === 'linux') {
    return { bin: 'cp', args: ['--reflink=auto', '-a', source, staged] };
  }
  return undefined;
}

function tryCloneDirectory(
  source: string,
  dest: string,
  skip: string | undefined,
  map: Rerooter,
  stats: CopyStats,
  created: string[] | undefined,
  platform: NodeJS.Platform,
  runner: CloneRunner,
): boolean {
  const command = cloneCommandFor(
    platform,
    source,
    `${dest}.rush-hydrate-${process.pid}-${++stagingSequence}`,
  );
  if (!command) return false;
  const staged = command.args[command.args.length - 1]!;
  // Refuse a pre-existing destination before spending a clone.
  if (fs.lstatSync(dest, { throwIfNoEntry: false }) !== undefined) {
    fs.mkdirSync(dest);
  }
  let cloned = false;
  try {
    const res = runner(command.bin, command.args);
    if (res.error || res.status !== 0) {
      fs.rmSync(staged, { recursive: true, force: true });
      return false;
    }
    cloned = true;
    if (skip !== undefined && isInside(skip, source) && skip !== source) {
      fs.rmSync(path.join(staged, path.relative(source, skip)), { recursive: true, force: true });
    }
    inspectAndRebaseClonedTree(source, staged, map, stats);
    if (fs.lstatSync(dest, { throwIfNoEntry: false }) !== undefined) {
      fs.mkdirSync(dest);
    }
    fs.renameSync(staged, dest);
    created?.push(dest);
    return true;
  } catch (err) {
    if (cloned) {
      fs.rmSync(staged, { recursive: true, force: true });
    }
    throw err;
  }
}

function copyTree(
  source: string,
  dest: string,
  skip: string | undefined,
  map: Rerooter,
  stats: CopyStats,
  created?: string[],
): void {
  if (source === skip) return;
  const rootStat = fs.lstatSync(source);
  if (rootStat.isSymbolicLink()) {
    fs.symlinkSync(linkText(source, dest, fs.readlinkSync(source), map, stats), dest);
    stats.links += 1;
    created?.push(dest);
    return;
  }
  if (rootStat.isFile()) {
    fs.copyFileSync(source, dest, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
    stats.files += 1;
    created?.push(dest);
    return;
  }
  if (!rootStat.isDirectory()) return;

  fs.mkdirSync(dest);
  stats.dirs += 1;
  created?.push(dest);

  const stack: Array<[string, string]> = [[source, dest]];
  while (stack.length > 0) {
    const [fromDir, toDir] = stack.pop()!;
    for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
      const from = path.join(fromDir, entry.name);
      if (from === skip) continue;
      const to = path.join(toDir, entry.name);
      const kind = classifyDirent(fromDir, entry);
      if (kind === 'symlink') {
        fs.symlinkSync(linkText(from, to, fs.readlinkSync(from), map, stats), to);
        stats.links += 1;
      } else if (kind === 'dir') {
        fs.mkdirSync(to);
        stats.dirs += 1;
        stack.push([from, to]);
      } else if (kind === 'file') {
        // A copy-on-write clone where the file system has one (APFS clonefile,
        // btrfs and XFS reflinks), an ordinary copy elsewhere.
        fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
        stats.files += 1;
      }
    }
  }
}

/** Drops the hidden-hoisting entries from `hoistedDependencies`, whose links
 * were not copied: pnpm links only the hoisted names its manifest lacks, so
 * a manifest that still lists them leaves the hidden folder empty. Returns
 * true when an entry was dropped. */
export function dropPrivateHoisting(manifest: Record<string, unknown>): boolean {
  const hoisted = manifest.hoistedDependencies;
  if (hoisted === null || typeof hoisted !== 'object' || Array.isArray(hoisted)) return false;
  let changed = false;
  const kept: Record<string, Record<string, unknown>> = {};
  for (const [depPath, aliases] of Object.entries(hoisted as Record<string, unknown>)) {
    if (aliases === null || typeof aliases !== 'object' || Array.isArray(aliases)) {
      kept[depPath] = aliases as Record<string, unknown>;
      continue;
    }
    const publicOnly = Object.fromEntries(
      Object.entries(aliases).filter(([, kind]) => kind !== 'private'),
    );
    if (Object.keys(publicOnly).length !== Object.keys(aliases).length) changed = true;
    if (Object.keys(publicOnly).length > 0) kept[depPath] = publicOnly;
  }
  if (changed) manifest.hoistedDependencies = kept;
  return changed;
}

/** Re-roots the store paths in pnpm's modules manifest and drops its hidden
 * hoisting entries. Returns true when the file changed. */
export function rewriteModulesManifest(
  fromModules: string,
  toModules: string,
  map: Rerooter,
): boolean {
  const file = path.join(toModules, MODULES_MANIFEST);
  const manifest = readJsonObject(file);
  let changed = dropPrivateHoisting(manifest);
  if (typeof manifest.storeDir === 'string' && path.isAbsolute(manifest.storeDir)) {
    const moved = map.absolute(manifest.storeDir);
    if (moved !== manifest.storeDir) {
      manifest.storeDir = moved;
      changed = true;
    }
  }
  if (typeof manifest.virtualStoreDir === 'string') {
    const next = path.isAbsolute(manifest.virtualStoreDir)
      ? map.absolute(manifest.virtualStoreDir)
      : path.relative(toModules, map.absolute(path.resolve(fromModules, manifest.virtualStoreDir)));
    if (next !== manifest.virtualStoreDir) {
      manifest.virtualStoreDir = next;
      changed = true;
    }
  }
  if (changed) fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return changed;
}

/** Writes the template's install marker into the worktree with its folders
 * re-rooted, dated `mtime`. */
function writeInstallFlag(
  fromTemp: string,
  toTemp: string,
  map: Rerooter,
  mtime: Date,
  created: string[],
): void {
  const flag = readJsonObject(path.join(fromTemp, INSTALL_FLAG));
  const folder = flag.rushJsonFolder;
  if (typeof folder !== 'string' || physicalPath(folder) !== map.from) {
    throw new Error(`the template's ${INSTALL_FLAG} names ${String(folder)}, not the template`);
  }
  flag.rushJsonFolder = map.to;
  if (
    typeof flag.storePath === 'string' &&
    flag.storePath !== '' &&
    path.isAbsolute(flag.storePath)
  ) {
    flag.storePath = map.absolute(flag.storePath);
  }
  const file = path.join(toTemp, INSTALL_FLAG);
  // Even a brief appearance with a fresh mtime could let Rush skip pnpm.
  try {
    publishJsonFile(file, `${JSON.stringify(flag, null, 2)}\n`, mtime);
  } catch (error) {
    // link reports the temporary as path; keep reporting the conflicting marker.
    const err = error as NodeJS.ErrnoException;
    if (err?.code === 'EEXIST' && err.syscall === 'link') err.path = file;
    throw error;
  }
  created.push(file);
}

/** The folders a copy creates in the worktree, so a failed copy can be
 * undone. */
export interface CopiedState {
  stats: CopyStats;
  /** Absolute paths created in the worktree. */
  created: string[];
  /** The template's project folders, relative to common/temp. */
  importers: string[];
}

/**
 * Copies the template's install state into the worktree. Both are physical
 * paths of checkouts of the same repository; the worktree has no install
 * state yet (the caller checked). Throws on any failure, after removing what
 * it created. The marker is written last and dated `startedAt` minus two
 * seconds: older than every folder the copy made, so Rush runs pnpm.
 */
export function copyInstallState(
  template: string,
  worktree: string,
  startedAt: number,
  options: CopyInstallOptions = {},
): CopiedState {
  const map = new Rerooter(template, worktree);
  const stats: CopyStats = { dirs: 0, files: 0, links: 0, rebased: 0 };
  const created: string[] = [];
  const fromTemp = tempFolderOf(template);
  const toTemp = tempFolderOf(worktree);
  const importers = workspaceImporters(fromTemp);
  if (importers === undefined) throw new Error('the template lists no projects');
  const mode = options.mode ?? 'auto';
  const platform = options.platform ?? process.platform;
  const runner = options.cloneRunner ?? defaultCloneRunner;
  // On macOS APFS (`darwin`), `/bin/cp -cR` clones an entire directory tree in one kernel
  // `clonefile` operation; on Linux, `cp --reflink=auto -a` uses CoW reflinks where supported.
  // Remember if the filesystem rejects kernel cloning once so we do not retry 350+ spawns.
  let canClone = mode !== 'js' && (platform === 'darwin' || platform === 'linux');
  const copyRoot = (source: string, dest: string, skip: string | undefined): void => {
    const st = fs.lstatSync(source);
    if (canClone && st.isDirectory()) {
      if (tryCloneDirectory(source, dest, skip, map, stats, created, platform, runner)) {
        return;
      }
      canClone = false;
    }
    copyTree(source, dest, skip, map, stats, created);
  };
  try {
    fs.mkdirSync(toTemp, { recursive: true });
    const fromModules = path.join(fromTemp, 'node_modules');
    const toModules = path.join(toTemp, 'node_modules');
    copyRoot(fromModules, toModules, path.join(fromModules, HIDDEN_HOIST));
    for (const importer of importers) {
      const project = path.resolve(fromTemp, importer);
      // A listed folder outside the template is not a project to copy.
      if (!isInside(project, template) || project === template) continue;
      const source = path.join(project, 'node_modules');
      if (fs.lstatSync(source, { throwIfNoEntry: false }) === undefined) continue;
      const destProject = map.absolute(project);
      // The project is not in the worktree's commit.
      if (!fs.existsSync(path.join(destProject, 'package.json'))) continue;
      const dest = path.join(destProject, 'node_modules');
      if (fs.lstatSync(dest, { throwIfNoEntry: false }) !== undefined) {
        throw new Error(`${dest} already exists`);
      }
      copyRoot(source, dest, undefined);
    }
    rewriteModulesManifest(fromModules, toModules, map);
    writeInstallFlag(fromTemp, toTemp, map, new Date(startedAt - 2000), created);
  } catch (err) {
    removeInstallState(created);
    throw err;
  }
  return { stats, created, importers };
}

/** Deletes copied install state. Best effort: what cannot be deleted is left
 * for `rush install`, which recycles common/temp/node_modules itself when the
 * marker is gone. */
export function removeInstallState(paths: readonly string[]): void {
  for (const target of paths.toReversed()) {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // see above
    }
  }
}

/** The install state a worktree has: what hydration would overwrite. */
export function existingInstallState(worktree: string): string | undefined {
  for (const rel of ['node_modules', INSTALL_FLAG]) {
    const target = path.join(tempFolderOf(worktree), rel);
    if (fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
      return path.join('common', 'temp', rel);
    }
  }
  return undefined;
}

/** The worktree's pnpm store, by physical path, once the template's manifest
 * is copied: the same folder when the manifest names one outside the
 * template (a global store), else the worktree's folder at the same place,
 * which is the same store only when share-store-and-cache linked it. */
export function worktreeStoreFor(
  template: string,
  worktree: string,
  writtenStoreDir: string,
): string {
  return physicalPath(new Rerooter(template, worktree).absolute(writtenStoreDir));
}

export interface TemplateReferences {
  count: number;
  /** Up to five files, relative to the worktree. */
  sample: string[];
  checked: number;
}

function hasEntries(folder: string): boolean {
  try {
    return fs.readdirSync(folder).length > 0;
  } catch {
    return false;
  }
}

function filesIn(folder: string): string[] {
  try {
    return fs.readdirSync(folder).map((name) => path.join(folder, name));
  } catch {
    return [];
  }
}

/** Names in a node_modules folder, scoped packages as `@scope/name`, sorted;
 * `.bin` left out. */
function packageNames(folder: string): string[] {
  const names: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return names;
  }
  for (const entry of entries) {
    if (entry.name === '.bin') continue;
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      for (const child of fs.readdirSync(path.join(folder, entry.name))) {
        names.push(`${entry.name}/${child}`);
      }
    } else {
      names.push(entry.name);
    }
  }
  return names.toSorted();
}

function sameBytes(a: string, b: string): boolean {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

/** Points the shims in `binFolder` at the worktree. They name their checkout
 * only through absolute paths, NODE_PATH among them. */
function reRootShims(binFolder: string, template: string, worktree: string): number {
  const from = `${template}${path.sep}`;
  const to = `${worktree}${path.sep}`;
  let rewritten = 0;
  for (const file of filesIn(binFolder)) {
    const st = fs.lstatSync(file);
    if (!st.isFile()) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes(from)) continue;
    fs.writeFileSync(file, text.replaceAll(from, to), { mode: st.mode });
    rewritten += 1;
  }
  return rewritten;
}

export interface HiddenHoisting {
  /** `restored`: copied from the template · `present`: pnpm linked the same
   * names · `lockfile-differs`: pnpm's hoisting stands · `none`: the template
   * hoists nothing. */
  action: 'restored' | 'present' | 'lockfile-differs' | 'none';
  links?: number;
}

/**
 * After the install, the worktree's hidden hoisting folder must hold what
 * the template's does whenever both installed the same lockfile. When pnpm
 * skipped hoisting and left it out (or short), copies the template's, with
 * its links re-pointed and its shims naming the worktree, and puts the
 * template's hoisting record back into the worktree's modules manifest. pnpm
 * is no longer running, so nothing races the copy. On another lockfile the
 * folder is pnpm's own: the copied manifest listed none of it, so pnpm
 * linked it in full.
 */
export function restoreHiddenHoist(template: string, worktree: string): HiddenHoisting {
  const fromModules = path.join(tempFolderOf(template), 'node_modules');
  const toModules = path.join(tempFolderOf(worktree), 'node_modules');
  const from = path.join(fromModules, HIDDEN_HOIST);
  const to = path.join(toModules, HIDDEN_HOIST);
  const want = packageNames(from);
  if (want.length === 0) return { action: 'none' };
  const installed = path.join('.pnpm', 'lock.yaml');
  if (!sameBytes(path.join(fromModules, installed), path.join(toModules, installed))) {
    return { action: 'lockfile-differs' };
  }
  const have = packageNames(to);
  if (have.length === want.length && have.every((name, i) => name === want[i])) {
    return { action: 'present' };
  }
  fs.rmSync(to, { recursive: true, force: true });
  const stats: CopyStats = { dirs: 0, files: 0, links: 0, rebased: 0 };
  const map = new Rerooter(template, worktree);
  if (
    (process.platform === 'darwin' || process.platform === 'linux') &&
    fs.lstatSync(from, { throwIfNoEntry: false })?.isDirectory()
  ) {
    if (
      !tryCloneDirectory(
        from,
        to,
        undefined,
        map,
        stats,
        undefined,
        process.platform,
        defaultCloneRunner,
      )
    ) {
      copyTree(from, to, undefined, map, stats);
    }
  } else {
    copyTree(from, to, undefined, map, stats);
  }
  reRootShims(path.join(to, '.bin'), template, worktree);
  const manifestFile = path.join(toModules, MODULES_MANIFEST);
  const manifest = readJsonObject(manifestFile);
  const record = readJsonObject(path.join(fromModules, MODULES_MANIFEST)).hoistedDependencies;
  if (record !== undefined) {
    manifest.hoistedDependencies = record;
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return { action: 'restored', links: stats.links };
}

/**
 * Files in the worktree that still name the template, among those pnpm and
 * Rush write absolute paths into: bin shims, pnpm's modules manifest and
 * workspace state, and the pnpm-sync state of workspace packages pnpm
 * copies instead of linking. Links need no check: the copy rewrites every
 * link that left the template. A hidden hoisting folder the template has
 * and the worktree lacks counts as one more finding.
 */
export function findTemplateReferences(worktree: string, template: string): TemplateReferences {
  const needle = `${template}${path.sep}`;
  const temp = tempFolderOf(worktree);
  const modules = path.join(temp, 'node_modules');
  const candidates = [
    path.join(modules, MODULES_MANIFEST),
    ...filesIn(modules).filter((file) =>
      /^\.pnpm-workspace-state.*\.json$/.test(path.basename(file)),
    ),
    ...filesIn(path.join(modules, '.bin')),
    ...filesIn(path.join(modules, HIDDEN_HOIST, '.bin')),
  ];
  // Rush rewrites the worktree's list during the install; the template's
  // stands in when it has not.
  for (const importer of workspaceImporters(temp) ??
    workspaceImporters(tempFolderOf(template)) ??
    []) {
    const project = path.resolve(temp, importer);
    if (!isInside(project, worktree)) continue;
    candidates.push(path.join(project, 'node_modules', '.pnpm-sync.json'));
    candidates.push(...filesIn(path.join(project, 'node_modules', '.bin')));
  }
  const found: string[] = [];
  // The hidden hoisting folder was not copied, so pnpm must have linked it:
  // without it, bin shims put a folder that does not exist on NODE_PATH.
  if (hasEntries(path.join(tempFolderOf(template), 'node_modules', HIDDEN_HOIST))) {
    const hidden = path.join(modules, HIDDEN_HOIST);
    if (!hasEntries(hidden)) found.push(`${path.relative(worktree, hidden)} (missing)`);
  }
  let checked = 0;
  for (const file of candidates) {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (st === undefined || !st.isFile() || st.size > MAX_CHECKED_FILE_BYTES) continue;
    checked += 1;
    if (fs.readFileSync(file, 'latin1').includes(needle)) found.push(path.relative(worktree, file));
  }
  return { count: found.length, sample: found.slice(0, 5), checked };
}
