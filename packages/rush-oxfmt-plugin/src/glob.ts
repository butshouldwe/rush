/**
 * A deliberately small glob matcher for repo-relative, `/`-separated paths:
 * `*` matches within one segment, `**` matches zero or more whole segments,
 * `?` matches one character other than `/`. Nothing else is special. Kept
 * in-house so the plugin has no runtime dependencies.
 */
function globBody(glob: string): string {
  const segments = glob.replace(/\\/g, '/').replace(/^\.\//, '').split('/');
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
  return parts.join('');
}

export function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${globBody(glob)}$`);
}

/**
 * One predicate for several globs: a single regular expression with each glob as
 * an alternative, so a path costs one match however many globs there are. No
 * globs match nothing.
 */
export function compileGlobs(globs: readonly string[]): (path: string) => boolean {
  if (globs.length === 0) return () => false;
  const pattern = new RegExp(`^(?:${globs.map(globBody).join('|')})$`);
  return (path) => pattern.test(path);
}
