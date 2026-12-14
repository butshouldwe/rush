/**
 * One definition of package identity, used by every comparison in sbom-rush.
 *
 * CycloneDX splits a scoped npm name into `group` (`@scope`) and `name`
 * (`pkg`); npm manifests, Rush and `extractor-metadata.json` use the full name
 * (`@scope/pkg`). Comparing `component.name` against a manifest name therefore
 * misses every scoped package. Everything that compares package names goes
 * through {@link packageNameOf}.
 */

/** The full npm package name of a CycloneDX component: `group/name`, or `name`. */
export function packageNameOf(component: { name: string; group?: unknown }): string {
  return typeof component.group === 'string' && component.group.length > 0
    ? `${component.group}/${component.name}`
    : component.name;
}

/**
 * Split a full npm name into CycloneDX `group` + `name`. Same rule as pnpm's
 * own CycloneDX serializer: a leading `@scope/` becomes the group.
 */
export function splitPackageName(fullName: string): { group?: string; name: string } {
  if (fullName.startsWith('@')) {
    const slash = fullName.indexOf('/');
    if (slash > 0) return { group: fullName.slice(0, slash), name: fullName.slice(slash + 1) };
  }
  return { name: fullName };
}

/**
 * The npm purl for a package version. The purl spec percent-encodes the npm
 * scope's `@` (`pkg:npm/%40scope/pkg@1.0.0`); npm names are otherwise
 * URL-safe. Versions are written as pnpm writes them, so workspace refs built
 * here are byte-equal to the refs in pnpm's own SBOM output.
 */
export function npmPurl(fullName: string, version: string): string {
  const encodedName = fullName.startsWith('@') ? `%40${fullName.slice(1)}` : fullName;
  return `pkg:npm/${encodedName}@${version}`;
}

/**
 * The version the registry and the lockfile record for a manifest's
 * `version`. npm's normalize-package-data cleans it with semver's `clean`,
 * which drops surrounding whitespace and any leading `=` or `v`: a package
 * whose tarball manifest says `v30.4.4` is published, locked and stored as
 * 30.4.4. A deployed package root is read the same way.
 */
export function registryVersionOf(manifestVersion: string): string {
  return manifestVersion.trim().replace(/^[=v]+/, '');
}

/** `name@version`, the inventory key compared between an SBOM and a deployment. */
export function packageKey(fullName: string, version: string): string {
  return `${fullName}@${version}`;
}
