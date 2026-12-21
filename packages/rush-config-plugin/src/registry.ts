import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import { ReadContext, liveReads } from './read-context.js';
import { isObject } from './input.js';
import { contained, fail, parseJson, pointer, readJson, readResourceText } from './json.js';
import type { CompiledValidators, SchemaInput } from './schema-compiler.js';
import {
  ConfigurationError,
  type Diagnostic,
  type Domain,
  type Envelope,
  type Project,
  type Registry,
  type VersionContract,
} from './types.js';

export type { CompiledValidators };

const numericVersion = '(?:0|[1-9][0-9]*)';
const prereleaseIdentifier = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][A-Za-z0-9-]*)';
const versionPattern = new RegExp(
  `^${numericVersion}\\.${numericVersion}\\.${numericVersion}(?:-${prereleaseIdentifier}(?:\\.${prereleaseIdentifier})*)?(?:\\+[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*)?(?![\\s\\S])`,
);
const domainNamePattern = /^[a-z][a-z0-9-]*$/;
const packageModulePattern = /^package:.+/;
const validBases = new Set(['project', 'repository', 'source']);
const validSymlinks = new Set(['reject', 'within-roots']);
const validFormats = new Set(['envelope', 'json', 'jsonc']);
const validResolutions = new Set(['none', 'rig']);
const validMergeModes = new Set(['replace', 'merge', 'append']);

function pushInvalid(
  errors: Diagnostic[],
  file: string,
  parts: readonly string[],
  message: string,
): void {
  errors.push({ code: 'SCHEMA_INVALID', message, file, pointer: pointer(parts) });
}

function checkObjectShape(
  value: unknown,
  required: readonly string[],
  allowed: readonly string[] | undefined,
  parts: readonly string[],
  errors: Diagnostic[],
  file: string,
): value is Record<string, unknown> {
  if (!isObject(value)) {
    pushInvalid(errors, file, parts, 'must be object');
    return false;
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key))
      pushInvalid(errors, file, parts, `Missing required property ${key}`);
  }
  if (allowed) {
    const set = new Set(allowed);
    for (const key of Object.keys(value)) {
      if (!set.has(key)) pushInvalid(errors, file, parts, `Unknown property ${key}`);
    }
  }
  return true;
}

function checkNonEmptyString(
  value: unknown,
  parts: readonly string[],
  errors: Diagnostic[],
  file: string,
): void {
  if (typeof value !== 'string') pushInvalid(errors, file, parts, 'must be string');
  else if (value.length === 0)
    pushInvalid(errors, file, parts, 'must NOT have fewer than 1 characters');
}

function checkUniqueStrings(
  value: unknown,
  parts: readonly string[],
  errors: Diagnostic[],
  file: string,
): void {
  if (!Array.isArray(value)) {
    pushInvalid(errors, file, parts, 'must be array');
    return;
  }
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== 'string' || item.length === 0) {
      checkNonEmptyString(item, [...parts, String(i)], errors, file);
      continue;
    }
    if (seen.has(item)) pushInvalid(errors, file, parts, 'must NOT have duplicate items');
    seen.add(item);
  }
}

function checkPathRule(
  value: unknown,
  parts: readonly string[],
  errors: Diagnostic[],
  file: string,
  requirePath: boolean,
): void {
  const keys = requirePath
    ? ['base', 'allowedRoots', 'mustExist', 'symlinks', 'path']
    : ['base', 'allowedRoots', 'mustExist', 'symlinks'];
  if (!checkObjectShape(value, keys, keys, parts, errors, file)) return;
  if ('base' in value && (typeof value.base !== 'string' || !validBases.has(value.base)))
    pushInvalid(errors, file, [...parts, 'base'], 'must be equal to one of the allowed values');
  if ('allowedRoots' in value) {
    const rootsAt = [...parts, 'allowedRoots'];
    if (!Array.isArray(value.allowedRoots)) {
      pushInvalid(errors, file, rootsAt, 'must be array');
    } else {
      if (value.allowedRoots.length === 0)
        pushInvalid(errors, file, rootsAt, 'must NOT have fewer than 1 items');
      for (let i = 0; i < value.allowedRoots.length; i++) {
        const rootAt = [...rootsAt, String(i)];
        const item = value.allowedRoots[i];
        if (!checkObjectShape(item, ['base', 'path'], ['base', 'path'], rootAt, errors, file))
          continue;
        if ('base' in item && (typeof item.base !== 'string' || !validBases.has(item.base)))
          pushInvalid(
            errors,
            file,
            [...rootAt, 'base'],
            'must be equal to one of the allowed values',
          );
        if ('path' in item) checkNonEmptyString(item.path, [...rootAt, 'path'], errors, file);
      }
    }
  }
  if ('mustExist' in value && typeof value.mustExist !== 'boolean')
    pushInvalid(errors, file, [...parts, 'mustExist'], 'must be boolean');
  if (
    'symlinks' in value &&
    (typeof value.symlinks !== 'string' || !validSymlinks.has(value.symlinks))
  )
    pushInvalid(errors, file, [...parts, 'symlinks'], 'must be equal to one of the allowed values');
  if (requirePath && 'path' in value)
    checkNonEmptyString(value.path, [...parts, 'path'], errors, file);
}

function checkContract(
  value: unknown,
  parts: readonly string[],
  errors: Diagnostic[],
  file: string,
): void {
  const allowed = [
    'schema',
    'fragmentSchema',
    'resources',
    'merge',
    'paths',
    'projectOwned',
    'validators',
  ];
  if (!checkObjectShape(value, ['schema'], allowed, parts, errors, file)) return;
  if ('schema' in value) checkNonEmptyString(value.schema, [...parts, 'schema'], errors, file);
  if ('fragmentSchema' in value)
    checkNonEmptyString(value.fragmentSchema, [...parts, 'fragmentSchema'], errors, file);
  if ('resources' in value)
    checkUniqueStrings(value.resources, [...parts, 'resources'], errors, file);
  if ('merge' in value) {
    const mergeAt = [...parts, 'merge'];
    if (!isObject(value.merge)) pushInvalid(errors, file, mergeAt, 'must be object');
    else {
      for (const [k, mode] of Object.entries(value.merge)) {
        if (typeof mode !== 'string' || !validMergeModes.has(mode))
          pushInvalid(errors, file, [...mergeAt, k], 'must be equal to one of the allowed values');
      }
    }
  }
  if ('paths' in value) {
    const pathsAt = [...parts, 'paths'];
    if (!isObject(value.paths)) pushInvalid(errors, file, pathsAt, 'must be object');
    else {
      for (const [k, rule] of Object.entries(value.paths))
        checkPathRule(rule, [...pathsAt, k], errors, file, false);
    }
  }
  if ('projectOwned' in value)
    checkUniqueStrings(value.projectOwned, [...parts, 'projectOwned'], errors, file);
  if ('validators' in value)
    checkUniqueStrings(value.validators, [...parts, 'validators'], errors, file);
}

function validateRegistryJson(input: unknown, file: string): Registry {
  const errors: Diagnostic[] = [];
  const allowed = ['$schema', 'formatVersion', 'packages', 'validators', 'domains'];
  if (checkObjectShape(input, ['formatVersion', 'domains'], allowed, [], errors, file)) {
    if ('$schema' in input) checkNonEmptyString(input.$schema, ['$schema'], errors, file);
    if ('formatVersion' in input && input.formatVersion !== 1)
      pushInvalid(errors, file, ['formatVersion'], 'must be equal to constant');
    if ('packages' in input) {
      if (!isObject(input.packages)) pushInvalid(errors, file, ['packages'], 'must be object');
      else {
        for (const [pkg, ver] of Object.entries(input.packages)) {
          if (typeof ver !== 'string' || !versionPattern.test(ver))
            pushInvalid(errors, file, ['packages', pkg], 'must match pattern');
        }
      }
    }
    if ('validators' in input) {
      if (!isObject(input.validators)) pushInvalid(errors, file, ['validators'], 'must be object');
      else {
        for (const [id, raw] of Object.entries(input.validators)) {
          const at = ['validators', id];
          const keys = ['module', 'export', 'scope', 'inputs'];
          if (!checkObjectShape(raw, keys, keys, at, errors, file)) continue;
          if (
            'module' in raw &&
            (typeof raw.module !== 'string' || !packageModulePattern.test(raw.module))
          )
            pushInvalid(errors, file, [...at, 'module'], 'must match pattern');
          if ('export' in raw) checkNonEmptyString(raw.export, [...at, 'export'], errors, file);
          if ('scope' in raw && raw.scope !== 'project')
            pushInvalid(errors, file, [...at, 'scope'], 'must be equal to constant');
          if ('inputs' in raw) {
            const inputsAt = [...at, 'inputs'];
            if (!isObject(raw.inputs)) pushInvalid(errors, file, inputsAt, 'must be object');
            else {
              for (const [name, rule] of Object.entries(raw.inputs))
                checkPathRule(rule, [...inputsAt, name], errors, file, true);
            }
          }
        }
      }
    }
    if ('domains' in input) {
      if (!Array.isArray(input.domains)) pushInvalid(errors, file, ['domains'], 'must be array');
      else {
        for (let i = 0; i < input.domains.length; i++) {
          const at = ['domains', String(i)];
          const domain = input.domains[i];
          const domainAllowed = [
            'name',
            'projectFile',
            'required',
            'format',
            'resolution',
            'versions',
          ];
          if (
            !checkObjectShape(
              domain,
              ['name', 'projectFile', 'versions'],
              domainAllowed,
              at,
              errors,
              file,
            )
          )
            continue;
          if (
            'name' in domain &&
            (typeof domain.name !== 'string' || !domainNamePattern.test(domain.name))
          )
            pushInvalid(errors, file, [...at, 'name'], 'must match pattern');
          if ('projectFile' in domain)
            checkNonEmptyString(domain.projectFile, [...at, 'projectFile'], errors, file);
          if ('required' in domain && typeof domain.required !== 'boolean')
            pushInvalid(errors, file, [...at, 'required'], 'must be boolean');
          if (
            'format' in domain &&
            (typeof domain.format !== 'string' || !validFormats.has(domain.format))
          )
            pushInvalid(
              errors,
              file,
              [...at, 'format'],
              'must be equal to one of the allowed values',
            );
          if (
            'resolution' in domain &&
            (typeof domain.resolution !== 'string' || !validResolutions.has(domain.resolution))
          )
            pushInvalid(
              errors,
              file,
              [...at, 'resolution'],
              'must be equal to one of the allowed values',
            );
          if ('versions' in domain) {
            const versionsAt = [...at, 'versions'];
            if (!isObject(domain.versions)) pushInvalid(errors, file, versionsAt, 'must be object');
            else {
              const entries = Object.entries(domain.versions);
              if (entries.length === 0)
                pushInvalid(errors, file, versionsAt, 'must NOT have fewer than 1 properties');
              for (const [ver, contract] of entries) {
                if (!versionPattern.test(ver)) {
                  pushInvalid(errors, file, versionsAt, `Unknown property ${ver}`);
                  continue;
                }
                checkContract(contract, [...versionsAt, ver], errors, file);
              }
            }
          }
        }
      }
    }
  }
  if (errors.length) throw new ConfigurationError(errors);
  return input as unknown as Registry;
}

function validateEnvelopeJson(input: unknown, file: string): Envelope {
  const errors: Diagnostic[] = [];
  const allowed = [
    '$schema',
    'formatVersion',
    'domain',
    'contractVersion',
    'extends',
    'suppress',
    'values',
  ];
  if (
    checkObjectShape(
      input,
      ['formatVersion', 'domain', 'contractVersion'],
      allowed,
      [],
      errors,
      file,
    )
  ) {
    if ('$schema' in input) checkNonEmptyString(input.$schema, ['$schema'], errors, file);
    if ('formatVersion' in input && input.formatVersion !== 1)
      pushInvalid(errors, file, ['formatVersion'], 'must be equal to constant');
    if ('domain' in input) checkNonEmptyString(input.domain, ['domain'], errors, file);
    if (
      'contractVersion' in input &&
      (typeof input.contractVersion !== 'string' || !versionPattern.test(input.contractVersion))
    )
      pushInvalid(errors, file, ['contractVersion'], 'must match pattern');
    if ('extends' in input) checkNonEmptyString(input.extends, ['extends'], errors, file);
    if ('suppress' in input) checkUniqueStrings(input.suppress, ['suppress'], errors, file);
    if ('values' in input && !isObject(input.values))
      pushInvalid(errors, file, ['values'], 'must be object');
  }
  if (errors.length) throw new ConfigurationError(errors);
  return input as unknown as Envelope;
}

function validateRushJson(input: unknown, file: string): { projects: Project[] } {
  const errors: Diagnostic[] = [];
  if (checkObjectShape(input, ['projects'], undefined, [], errors, file) && 'projects' in input) {
    if (!Array.isArray(input.projects)) pushInvalid(errors, file, ['projects'], 'must be array');
    else {
      for (let i = 0; i < input.projects.length; i++) {
        const at = ['projects', String(i)];
        const item = input.projects[i];
        if (!checkObjectShape(item, ['packageName', 'projectFolder'], undefined, at, errors, file))
          continue;
        if ('packageName' in item)
          checkNonEmptyString(item.packageName, [...at, 'packageName'], errors, file);
        if ('projectFolder' in item)
          checkNonEmptyString(item.projectFolder, [...at, 'projectFolder'], errors, file);
      }
    }
  }
  if (errors.length) throw new ConfigurationError(errors);
  return input as unknown as { projects: Project[] };
}

export const registryFile = 'common/config/rush-plugins/rush-config-plugin.json';

export function checked<T>(validator: ValidateFunction<T>, input: unknown, file: string): T {
  if (validator(input)) return input;
  throw new ConfigurationError(
    (validator.errors ?? []).map((error) => {
      let message = error.message ?? 'Schema validation failed';
      if (typeof error.params.missingProperty === 'string')
        message = `Missing required property ${error.params.missingProperty}`;
      if (typeof error.params.additionalProperty === 'string')
        message = `Unknown property ${error.params.additionalProperty}`;
      return { code: 'SCHEMA_INVALID', message, file, pointer: error.instancePath };
    }),
  );
}

export function readRegistry(root: string, reads: ReadContext = liveReads): Registry {
  // A repository that registers no domain still has the built-in ones, so absence is an empty
  // registry. The read is observed either way: creating the file later changes the result.
  if (!reads.exists(path.join(root, registryFile))) return { formatVersion: 1, domains: [] };
  const file = contained(root, registryFile, reads);
  const registry = validateRegistryJson(readJson(file, reads), file);
  const names = new Set<string>();
  for (const domain of registry.domains) {
    if (names.has(domain.name)) fail('DUPLICATE_DOMAIN', `Duplicate domain ${domain.name}`, file);
    names.add(domain.name);
    for (const contract of Object.values(domain.versions)) {
      for (const id of contract.validators ?? []) {
        if (!registry.validators || !Object.hasOwn(registry.validators, id))
          fail('VALIDATOR_NOT_ADMITTED', `Validator ${id} is not explicitly admitted`, file);
      }
    }
    const rel = path.normalize(domain.projectFile);
    if (path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`))
      fail('PATH_ESCAPE', 'Domain file must be project-relative', file);
    checkNative(domain, file);
  }
  return registry;
}

export interface ReadProjectsOptions {
  /**
   * When omitted, every registered project's folder and `package.json` are resolved and checked
   * upfront. When provided, only projects whose `packageName` is in `only` have their folders
   * resolved and `package.json` files read.
   */
  readonly only?: ReadonlySet<string>;
}

/** Verifies one registered project's physical folder containment and `package.json` identity. */
export function verifyProjectManifest(
  root: string,
  project: Project,
  rushJsonFile: string,
  reads: ReadContext = liveReads,
): string {
  const folder = contained(root, project.projectFolder, reads);
  const pkg = readJson(contained(folder, 'package.json', reads), reads);
  if (!isObject(pkg) || pkg.name !== project.packageName)
    fail(
      'PROJECT_NAME_MISMATCH',
      `Package name does not match ${project.packageName}`,
      rushJsonFile,
    );
  return folder;
}

/** Reads Rush's registered metadata without installing or shipping another Rush engine. */
export function readProjects(
  root: string,
  reads: ReadContext = liveReads,
  options?: ReadProjectsOptions,
): Project[] {
  const file = contained(root, 'rush.json', reads);
  const { projects } = validateRushJson(readJson(file, reads), file);
  const names = new Set<string>();
  const lexicalFolders = new Set<string>();
  const physicalFolders = new Set<string>();
  const only = options?.only;
  for (const project of projects) {
    if (names.has(project.packageName))
      fail('DUPLICATE_PROJECT', `Duplicate project ${project.packageName}`, file);
    names.add(project.packageName);
    const resolved = path.resolve(root, project.projectFolder);
    const relative = path.relative(root, resolved);
    if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative))
      fail('PATH_ESCAPE', 'Resource leaves its permitted root', resolved);
    if (lexicalFolders.has(resolved))
      fail('DUPLICATE_PROJECT', 'Project folders must be unique', file);
    lexicalFolders.add(resolved);
    if (only !== undefined && !only.has(project.packageName)) continue;
    const folder = verifyProjectManifest(root, project, file, reads);
    if (physicalFolders.has(folder))
      fail('DUPLICATE_PROJECT', 'Project folders must be unique', file);
    physicalFolders.add(folder);
  }
  return projects;
}

export function envelope(file: string, reads: ReadContext = liveReads): Envelope {
  return validateEnvelopeJson(readJson(file, reads), file);
}

/** Whether a domain governs a tool's own file, read as it stands, rather than an envelope. */
export function isNative(domain: Domain): boolean {
  return (domain.format ?? 'envelope') !== 'envelope';
}

/**
 * Whether a project without its own document reads its rig profile's copy. An envelope always
 * does; a tool's own file only when the domain says the tool does, because a tool that never
 * reads the rig would otherwise be judged by a file it ignores.
 */
export function followsRig(domain: Domain): boolean {
  return !isNative(domain) || domain.resolution === 'rig';
}

/** The fields a native domain cannot use: each needs an inheritance chain or a version choice. */
const inheritanceOnly = ['fragmentSchema', 'merge', 'projectOwned'] as const;

function checkNative(domain: Domain, file: string): void {
  const reject = (message: string): never =>
    fail('NATIVE_DOMAIN_INVALID', `Domain ${domain.name}: ${message}`, file);
  if (!isNative(domain)) {
    if (domain.resolution !== undefined)
      reject('resolution applies only to a json or jsonc domain; an envelope follows the rig');
    return;
  }
  const versions = Object.values(domain.versions);
  if (versions.length !== 1)
    reject(
      'a json or jsonc domain registers exactly one version, because its file names none to choose between them',
    );
  for (const field of inheritanceOnly)
    if (versions[0]?.[field] !== undefined)
      reject(`${field} needs inheritance, which a json or jsonc file does not have`);
}

/**
 * A domain document as composition reads it. An envelope is checked as one. A native file is
 * parsed as its format says, and becomes the values of a document with the domain's only
 * version and no parent, suppressions or extends, so it composes as a single source.
 */
export function readDocument(
  domain: Domain,
  file: string,
  reads: ReadContext = liveReads,
): Envelope {
  if (!isNative(domain)) return envelope(file, reads);
  const values = parseJson(readResourceText(file, reads), file, domain.format === 'json');
  if (!isObject(values))
    return fail('NATIVE_NOT_OBJECT', `A ${domain.name} file must hold a JSON object`, file);
  return {
    formatVersion: 1,
    domain: domain.name,
    contractVersion: Object.keys(domain.versions)[0]!,
    values,
  };
}

export interface Resource {
  file: string;
  boundary: string;
}
export function packageReferenceName(ref: string): string | undefined {
  if (!ref.startsWith('package:')) return undefined;
  const parts = ref.slice('package:'.length).split('/');
  return parts[0]?.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}
export function resource(
  root: string,
  registry: Registry,
  ref: string,
  base = root,
  boundary = root,
  reads: ReadContext = liveReads,
): Resource {
  if (/^https?:/iu.test(ref) || path.isAbsolute(ref))
    return fail(
      'RESOURCE_REF_INVALID',
      'Use a local relative resource or an admitted package: reference',
    );
  if (!ref.startsWith('package:'))
    return {
      file: contained(boundary, path.relative(boundary, path.resolve(base, ref)), reads),
      boundary,
    };
  const specifier = ref.slice('package:'.length);
  const name = packageReferenceName(ref);
  if (!name || !registry.packages?.[name])
    return fail('PACKAGE_NOT_ADMITTED', `Package ${name ?? ''} is not pinned in registration`);
  // The package is looked up directly under the autoinstaller's node_modules and
  // nowhere else: no Node resolution, so ancestor node_modules folders, NODE_PATH
  // and global folders are never consulted.
  const modulesRoot = path.join(root, 'common/autoinstallers/rush-plugins/node_modules');
  const packageDir = path.join(modulesRoot, ...name.split('/'));
  const pkgFile = path.join(packageDir, 'package.json');
  const unavailable = () =>
    fail(
      'PACKAGE_UNAVAILABLE',
      `Admitted package ${name} must export package.json and be installed in the rush-plugins autoinstaller`,
    );
  reads.observePath(pkgFile);
  try {
    if (!reads.exists(pkgFile)) return unavailable();
  } catch {
    return unavailable();
  }
  const pkg = readJson(pkgFile, reads);
  if (!isObject(pkg) || pkg.name !== name)
    return fail(
      'PACKAGE_IDENTITY_MISMATCH',
      `Installed package must identify itself as ${name}`,
      pkgFile,
    );
  if (pkg.version !== registry.packages[name])
    return fail(
      'PACKAGE_VERSION_MISMATCH',
      `Installed package ${name} does not match its admitted version`,
      pkgFile,
    );
  const packageRoot = reads.realpath(path.dirname(pkgFile));
  const subpath = specifier.slice(name.length + 1);
  if (!subpath) return fail('RESOURCE_REF_INVALID', 'Package resource must name a data file');
  return { file: contained(packageRoot, subpath, reads), boundary: packageRoot };
}

interface SchemaSource {
  file: string;
  source: string;
  sha256: string;
}
function schemaSource(
  root: string,
  registry: Registry,
  ref: string,
  reads: ReadContext,
): SchemaSource {
  const file = resource(root, registry, ref, root, root, reads).file;
  const source = readResourceText(file, reads);
  return { file, source, sha256: createHash('sha256').update(source).digest('hex') };
}
function parseResource({ file, source }: SchemaSource): SchemaInput {
  const data = parseJson(source, file);
  if (!isObject(data)) fail('SCHEMA_INVALID', 'Schema resource must be an object');
  return { file, data };
}
function parseSchema({ file, source }: SchemaSource): SchemaInput {
  const data = parseJson(source, file);
  if (!isObject(data) && typeof data !== 'boolean')
    return fail('SCHEMA_INVALID', 'Expected a JSON Schema', file);
  return { file, data };
}

let compilerPromise: Promise<typeof import('./schema-compiler.js')> | undefined;
const loadCompiler = () => (compilerPromise ??= import('./schema-compiler.js'));

/**
 * Every schema file is read through `reads` on every call so observations do not depend on
 * the cache. Only a miss needs to parse and compile the schemas (and load Ajv) for this invocation.
 */
export async function validators(
  root: string,
  registry: Registry,
  contract: VersionContract,
  reads: ReadContext = liveReads,
  cache?: Map<string, CompiledValidators>,
): Promise<CompiledValidators> {
  const read = (ref: string) => schemaSource(root, registry, ref, reads);
  const resources: SchemaSource[] = [];
  let effective: SchemaSource | undefined;
  let fragment: SchemaSource | undefined;
  try {
    for (const ref of contract.resources ?? []) resources.push(read(ref));
    effective = read(contract.schema);
    if (contract.fragmentSchema) fragment = read(contract.fragmentSchema);
  } catch (error) {
    // A later read failure must not mask an earlier parse or shape error. Check only the
    // sources already read, in contract order, without rereading or compiling them.
    for (const input of resources) parseResource(input);
    if (effective) parseSchema(effective);
    throw error;
  }
  // File paths are part of the key: schemas are registered under their file URL.
  const key = JSON.stringify(
    [...resources, effective, fragment].map((input) => input && [input.file, input.sha256]),
  );
  const cached = cache?.get(key);
  if (cached) return cached;
  const parsedResources = resources.map(parseResource);
  const parsedEffective = parseSchema(effective);
  const parsedFragment = fragment && parseSchema(fragment);
  const { compileValidators } = await loadCompiler();
  const compiled = compileValidators(parsedResources, parsedEffective, parsedFragment);
  cache?.set(key, compiled);
  return compiled;
}

export function domainNamed(registry: Registry, name: string): Domain {
  if (name.startsWith('rush:'))
    throw new ConfigurationError([
      {
        code: 'BUILT_IN_DOMAIN',
        message: `${name} is a built-in domain: Rush's own loaders check it, and it has no resolved value or authored document here`,
        nextAction: `Validate it with validate --domain ${name}`,
      },
    ]);
  const domain = registry.domains.find((d) => d.name === name);
  if (!domain)
    return fail('UNKNOWN_DOMAIN', `Unknown domain ${name}; use discover to list exact names`);
  return domain;
}
