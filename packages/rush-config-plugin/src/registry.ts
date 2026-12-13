import path from 'node:path';
import { ReadContext, liveReads } from './read-context.js';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { assertSchemaPosture, recordSchemaBases } from './schema-posture.js';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { Predicate } from 'effect';
import { pathRuleSchema } from './paths.js';
import { contained, fail, parseJson, readJson, readResourceText } from './json.js';
import {
  ConfigurationError,
  type Domain,
  type Envelope,
  type Project,
  type Registry,
  type VersionContract,
} from './types.js';

const numericVersion = '(?:0|[1-9][0-9]*)';
const prereleaseIdentifier = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][A-Za-z0-9-]*)';
const version = `^${numericVersion}\\.${numericVersion}\\.${numericVersion}(?:-${prereleaseIdentifier}(?:\\.${prereleaseIdentifier})*)?(?:\\+[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*)?(?![\\s\\S])`;
const text = { type: 'string', minLength: 1 };
const contractSchema = {
  type: 'object',
  required: ['schema'],
  additionalProperties: false,
  properties: {
    schema: text,
    fragmentSchema: text,
    resources: { type: 'array', items: text, uniqueItems: true },
    merge: { type: 'object', additionalProperties: { enum: ['replace', 'merge', 'append'] } },
    paths: { type: 'object', additionalProperties: pathRuleSchema },
    projectOwned: { type: 'array', items: text, uniqueItems: true },
    validators: { type: 'array', items: text, uniqueItems: true },
  },
};
const registrySchema = {
  type: 'object',
  required: ['formatVersion', 'domains'],
  additionalProperties: false,
  properties: {
    $schema: text,
    formatVersion: { const: 1 },
    packages: { type: 'object', additionalProperties: { type: 'string', pattern: version } },
    validators: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['module', 'export', 'scope', 'inputs'],
        additionalProperties: false,
        properties: {
          module: { type: 'string', pattern: '^package:.+' },
          export: text,
          scope: { const: 'project' },
          inputs: {
            type: 'object',
            additionalProperties: {
              ...pathRuleSchema,
              required: [...pathRuleSchema.required, 'path'],
              properties: { ...pathRuleSchema.properties, path: text },
            },
          },
        },
      },
    },
    domains: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'projectFile', 'versions'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', pattern: '^[a-z][a-z0-9-]*$' },
          projectFile: text,
          required: { type: 'boolean' },
          format: { enum: ['envelope', 'json', 'jsonc'] },
          resolution: { enum: ['none', 'rig'] },
          versions: {
            type: 'object',
            minProperties: 1,
            patternProperties: { [version]: contractSchema },
            additionalProperties: false,
          },
        },
      },
    },
  },
};
const envelopeSchema = {
  type: 'object',
  required: ['formatVersion', 'domain', 'contractVersion'],
  additionalProperties: false,
  properties: {
    $schema: text,
    formatVersion: { const: 1 },
    domain: text,
    contractVersion: { type: 'string', pattern: version },
    extends: text,
    suppress: { type: 'array', items: text, uniqueItems: true },
    values: { type: 'object' },
  },
};
const meta = new Ajv2020({ allErrors: true, strict: true });
const checkRegistry = meta.compile<Registry>(registrySchema);
const checkEnvelope = meta.compile<Envelope>(envelopeSchema);
const checkRush = meta.compile<{ projects: Project[] }>({
  type: 'object',
  required: ['projects'],
  properties: {
    projects: {
      type: 'array',
      items: {
        type: 'object',
        required: ['packageName', 'projectFolder'],
        properties: { packageName: text, projectFolder: text },
      },
    },
  },
});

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
  const registry = checked(checkRegistry, readJson(file, reads), file);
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

/** Reads Rush's registered metadata without installing or shipping another Rush engine. */
export function readProjects(root: string, reads: ReadContext = liveReads): Project[] {
  const file = contained(root, 'rush.json', reads);
  const { projects } = checked(checkRush, readJson(file, reads), file);
  const names = new Set<string>();
  const folders = new Set<string>();
  for (const project of projects) {
    if (names.has(project.packageName))
      fail('DUPLICATE_PROJECT', `Duplicate project ${project.packageName}`, file);
    names.add(project.packageName);
    const folder = contained(root, project.projectFolder, reads);
    if (folders.has(folder)) fail('DUPLICATE_PROJECT', 'Project folders must be unique', file);
    folders.add(folder);
    const pkg = readJson(contained(folder, 'package.json', reads), reads);
    if (!Predicate.isObject(pkg) || pkg.name !== project.packageName)
      fail('PROJECT_NAME_MISMATCH', `Package name does not match ${project.packageName}`, file);
  }
  return projects;
}
export function envelope(file: string, reads: ReadContext = liveReads): Envelope {
  return checked(checkEnvelope, readJson(file, reads), file);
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
  if (!Predicate.isObject(values) || Array.isArray(values))
    return fail('NATIVE_NOT_OBJECT', `A ${domain.name} file must hold a JSON object`, file);
  return {
    formatVersion: 1,
    domain: domain.name,
    contractVersion: Object.keys(domain.versions)[0]!,
    values: values as Record<string, unknown>,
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
  if (!Predicate.isObject(pkg) || pkg.name !== name)
    return fail(
      'PACKAGE_IDENTITY_MISMATCH',
      `Installed package must identify itself as ${name}`,
      pkgFile,
    );
  if (!Predicate.isObject(pkg) || pkg.version !== registry.packages[name])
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
export interface CompiledValidators {
  effective: ValidateFunction;
  fragment?: ValidateFunction;
}
interface SchemaInput {
  file: string;
  data: unknown;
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
  if (!Predicate.isObject(data)) fail('SCHEMA_INVALID', 'Schema resource must be an object');
  return { file, data };
}
function parseSchema({ file, source }: SchemaSource): SchemaInput {
  const data = parseJson(source, file);
  if (!Predicate.isObject(data) && typeof data !== 'boolean')
    return fail('SCHEMA_INVALID', 'Expected a JSON Schema', file);
  return { file, data };
}
/**
 * Every schema file is read through `reads` on every call so observations do not depend on
 * the cache. Only a miss needs to parse and compile the schemas for this invocation.
 */
export function validators(
  root: string,
  registry: Registry,
  contract: VersionContract,
  reads: ReadContext = liveReads,
  cache?: Map<string, CompiledValidators>,
): CompiledValidators {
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
  const compiled = compileValidators(
    resources.map(parseResource),
    parseSchema(effective),
    fragment && parseSchema(fragment),
  );
  cache?.set(key, compiled);
  return compiled;
}
function compileValidators(
  resources: readonly SchemaInput[],
  effective: SchemaInput,
  fragment: SchemaInput | undefined,
): CompiledValidators {
  const ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    strictRequired: false,
    allowUnionTypes: true,
    validateFormats: false,
    ownProperties: true,
  });
  const bases = new WeakMap<object, string>();
  for (const { file, data } of resources) {
    const uri = pathToFileURL(file).href;
    recordSchemaBases(data, uri, bases);
    ajv.addSchema(data as object, uri);
  }
  function compile({ file, data }: SchemaInput): ValidateFunction {
    try {
      const uri = pathToFileURL(file).href;
      recordSchemaBases(data, uri, bases);
      if (!ajv.getSchema(uri)) ajv.addSchema(data as object | boolean, uri);
      const compiled = ajv.getSchema(uri);
      if (!compiled || '$async' in compiled)
        return fail('SCHEMA_INVALID', 'Structural schemas must compile synchronously', file);
      assertSchemaPosture(data, uri, ajv, bases, file);
      return compiled;
    } catch (error) {
      if (error instanceof ConfigurationError) throw error;
      return fail(
        'SCHEMA_INVALID',
        error instanceof Error ? error.message : 'Invalid schema',
        file,
      );
    }
  }
  return {
    effective: compile(effective),
    ...(fragment ? { fragment: compile(fragment) } : {}),
  };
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
