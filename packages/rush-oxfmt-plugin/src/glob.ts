/**
 * A deliberately small glob matcher for repo-relative, `/`-separated paths:
 * `*` matches within one segment, `**` matches zero or more whole segments,
 * `?` matches one character other than `/`. Nothing else is special. Kept
 * in-house so the plugin has no runtime dependencies.
 */
export function globToRegExp(glob: string): RegExp {
  const segments = normalizeGlob(glob).split('/');
  const parts: string[] = [];
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === '**') {
      // `**/x` may match zero leading segments; `x/**` also matches `x` itself.
      if (last) parts.push(index === 0 ? '.*' : '(?:/.*)?');
      else parts.push(index === 0 ? '(?:[^/]+/)*' : '/(?:[^/]+/)*');
      return;
    }
    if (index > 0 && segments[index - 1] !== '**') parts.push('/');
    for (const ch of segment) {
      if (ch === '*') parts.push('[^/]*');
      else if (ch === '?') parts.push('[^/]');
      else parts.push(ch.replace(/[.+^${}()|[\]\\]/g, '\\$&'));
    }
  });
  return new RegExp(`^${parts.join('')}$`);
}

function normalizeGlob(glob: string): string {
  return glob.replace(/\\/g, '/').replace(/^\.\//, '');
}

interface GlobMatcher {
  readonly prefix: string;
  readonly suffix: string;
  readonly pattern: RegExp;
}

/**
 * The literal text before a glob's first wildcard and after its last one. Every
 * path the glob matches starts with the first and ends with the second, so a
 * path that does not is rejected before its regular expression runs. A `/`
 * next to a `**` can be optional (`x/**` matches `x`), so it is left out.
 */
function globMatcher(glob: string): GlobMatcher {
  const normal = normalizeGlob(glob);
  const first = normal.search(/[*?]/);
  const last = Math.max(normal.lastIndexOf('*'), normal.lastIndexOf('?'));
  const prefix = first === -1 ? normal : normal.slice(0, first);
  const suffix = last === -1 ? normal : normal.slice(last + 1);
  return {
    prefix: prefix.endsWith('/') ? prefix.slice(0, -1) : prefix,
    suffix: suffix.startsWith('/') ? suffix.slice(1) : suffix,
    pattern: globToRegExp(glob),
  };
}

/**
 * One predicate for several globs. Each glob's regular expression decides; its
 * literal start and end only skip the ones a path cannot match, which is most
 * of them for most paths, so the cost of a glob a path does not touch stays a
 * pair of string comparisons.
 */
export function compileGlobs(globs: readonly string[]): (path: string) => boolean {
  const matchers = globs.map(globMatcher);
  return (path) => {
    for (const { prefix, suffix, pattern } of matchers) {
      if (path.startsWith(prefix) && path.endsWith(suffix) && pattern.test(path)) return true;
    }
    return false;
  };
}
