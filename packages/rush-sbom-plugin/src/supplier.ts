import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { UsageError } from './errors.js';
import { parseJsonc } from './jsonc.js';
import type { CdxComponent } from './types.js';

/**
 * Each component's supplier, the NTIA minimum element neither the lockfile
 * nor the deploy metadata records. NTIA (2021) defines the supplier name as
 * "the name of an entity that creates, defines, and identifies components",
 * and its data fields "apply to each component". So every component gets
 * one, from the first of:
 *
 * 1. `config`: a name the repo configures for the package (exact name or
 *    `@scope/*`), or the repo's name for its own workspace projects;
 * 2. `author`: the deployed package.json `author`, read as npm reads it;
 * 3. `repository`: the owner of the package.json `repository` on a known git
 *    host, the maintaining organization CISA's 2025 draft minimum elements
 *    point to when the package names no supplier.
 *
 * A component none of these names gets no supplier and is marked
 * {@link SUPPLIER_SOURCE_PROPERTY} `unknown`, so a reader sees the gap rather
 * than an empty field. Every component records which source named it.
 */
export const SUPPLIER_SOURCE_PROPERTY = 'sbom-rush:supplier-source';

export type SupplierSource = 'config' | 'author' | 'repository' | 'unknown';

/** The repo's supplier settings, from `common/config/rush-plugins/rush-sbom-plugin.json`. */
export interface SupplierConfig {
  /** The supplier of every shipped workspace project. */
  workspaceSupplier?: string;
  /** Suppliers by package name: an exact name, or `@scope/*` for a whole scope. */
  suppliers?: Readonly<Record<string, string>>;
}

/** The CycloneDX `organizationalEntity` this module writes. */
export interface Supplier {
  name: string;
  url?: string[];
}

/** The plugin options file, where Rush keeps every plugin's options. */
export const SUPPLIER_CONFIG_FILE = 'common/config/rush-plugins/rush-sbom-plugin.json';

const PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const SCOPE_PATTERN = /^@[a-z0-9-~][a-z0-9-._~]*\/\*$/;

const nonEmpty = z.string().trim().min(1);
const configSchema = z.strictObject({
  $schema: z.string().optional(),
  workspaceSupplier: nonEmpty.optional(),
  suppliers: z.record(z.string(), nonEmpty).optional(),
});

/**
 * Read the supplier settings, or undefined when the repo has none. A file
 * that is not valid JSON (comments allowed) or does not match the settings
 * is a usage error naming the file.
 */
export function readSupplierConfig(rushJsonFolder: string): SupplierConfig | undefined {
  const file = path.join(rushJsonFolder, ...SUPPLIER_CONFIG_FILE.split('/'));
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new UsageError(
      `cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let raw: unknown;
  try {
    raw = parseJsonc(text);
  } catch (err) {
    throw new UsageError(`${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new UsageError(`${file}: ${z.prettifyError(parsed.error)}`);
  const { workspaceSupplier, suppliers } = parsed.data;
  for (const key of Object.keys(suppliers ?? {})) {
    if (!PACKAGE_NAME.test(key) && !SCOPE_PATTERN.test(key)) {
      throw new UsageError(
        `${file}: suppliers key ${JSON.stringify(key)} is neither a package name nor a whole ` +
          'scope (`@scope/*`); no other pattern is read',
      );
    }
  }
  return {
    ...(workspaceSupplier === undefined ? {} : { workspaceSupplier }),
    ...(suppliers === undefined ? {} : { suppliers }),
  };
}

/**
 * The name in a package.json person field, as npm reads it
 * (normalize-package-data's `parsePerson`): an object's `name`, or the text
 * of a string before its `<email>` or `(url)`.
 */
export function personName(person: unknown): string | undefined {
  if (typeof person === 'string') {
    const name = /^[^(<]+/.exec(person)?.[0].trim();
    return name ? name : undefined;
  }
  if (typeof person === 'object' && person !== null && !Array.isArray(person)) {
    const name = (person as { name?: unknown }).name;
    return typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined;
  }
  return undefined;
}

/** Git hosts whose repository paths start with the owner, by shortcut. */
const GIT_HOSTS: Record<string, string> = {
  github: 'github.com',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
  sourcehut: 'git.sr.ht',
};

/** A repository owner as a supplier, with its page on the host. */
function owned(domain: string, owner: string | undefined): Supplier | undefined {
  return owner && /^~?[\w.-]+$/.test(owner)
    ? { name: owner, url: [`https://${domain}/${owner}`] }
    : undefined;
}

/**
 * The owner of a package.json `repository` on a known git host, as
 * hosted-git-info (which npm uses) reads it: the `owner/repo` GitHub
 * shorthand, a `github:`, `gitlab:`, `bitbucket:` or `sourcehut:` shortcut,
 * or a URL on github.com, gitlab.com, bitbucket.org or git.sr.ht (scp-style
 * `git@host:owner/repo` included, and a leading `www.` dropped from the host
 * as hosted-git-info drops it). The owner is the first path segment.
 * Anything else, a gist or a self-hosted server, names no owner.
 */
export function repositoryOwner(repository: unknown): Supplier | undefined {
  const value =
    typeof repository === 'string'
      ? repository
      : typeof repository === 'object' && repository !== null
        ? (repository as { url?: unknown }).url
        : undefined;
  if (typeof value !== 'string') return undefined;
  const spec = value.trim();

  if (/^[^\s:@./#][^\s:@/#]*\/[^\s:@/#]+(?:#.*)?$/.test(spec) && !spec.endsWith('/')) {
    return owned('github.com', spec.split('/')[0]);
  }
  const shortcut = /^(github|gitlab|bitbucket|sourcehut):([^/\s]+)\//.exec(spec);
  if (shortcut) return owned(GIT_HOSTS[shortcut[1]!]!, shortcut[2]);
  const hosted =
    /^(?:[a-z][\w+.-]*:\/\/)?(?:[^@/\s]+@)?(?:www\.)?(github\.com|gitlab\.com|bitbucket\.org|git\.sr\.ht)[:/]([^/\s]+)\//i.exec(
      spec,
    );
  return hosted ? owned(hosted[1]!.toLowerCase(), hosted[2]) : undefined;
}

/** The configured supplier of a package: its exact name first, then its scope. */
function configuredSupplier(config: SupplierConfig | undefined, name: string): string | undefined {
  const suppliers = config?.suppliers;
  if (!suppliers) return undefined;
  if (Object.hasOwn(suppliers, name)) return suppliers[name];
  const scope = name.startsWith('@') ? `${name.split('/')[0]}/*` : undefined;
  return scope !== undefined && Object.hasOwn(suppliers, scope) ? suppliers[scope] : undefined;
}

export interface SupplierSubject {
  /** The package name, `@scope/name` for a scoped package. */
  name: string;
  /** The deployed package.json. */
  manifest: { author?: unknown; repository?: unknown };
  /** True for a shipped workspace project. */
  workspaceProject: boolean;
}

/** The supplier of one component, and which source named it. */
export function supplierOf(
  subject: SupplierSubject,
  config: SupplierConfig | undefined,
): { supplier?: Supplier; source: SupplierSource } {
  const configured =
    configuredSupplier(config, subject.name) ??
    (subject.workspaceProject ? config?.workspaceSupplier : undefined);
  if (configured !== undefined) return { supplier: { name: configured }, source: 'config' };
  const author = personName(subject.manifest.author);
  if (author !== undefined) return { supplier: { name: author }, source: 'author' };
  const owner = repositoryOwner(subject.manifest.repository);
  if (owner !== undefined) return { supplier: owner, source: 'repository' };
  return { source: 'unknown' };
}

/** The component with its supplier and {@link SUPPLIER_SOURCE_PROPERTY}. */
export function withSupplier(
  component: CdxComponent,
  { supplier, source }: ReturnType<typeof supplierOf>,
): CdxComponent {
  return {
    ...component,
    ...(supplier ? { supplier } : {}),
    properties: [
      ...(component.properties ?? []).filter((p) => p.name !== SUPPLIER_SOURCE_PROPERTY),
      { name: SUPPLIER_SOURCE_PROPERTY, value: source },
    ],
  };
}
