/**
 * Small, zero-dependency glob compiler for `/`-separated paths and scoped npm
 * package names: `*` matches within one segment, `**` matches zero or more
 * whole segments, and `?` matches one character other than `/`.
 */
function globBody(glob: string): string {
  const segments = glob.replace(/\\/g, '/').replace(/^\.\//, '').split('/');
  const parts: string[] = [];
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === '**') {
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
 * Compile multiple globs into one combined regular expression predicate.
 * An empty list matches nothing.
 */
export function compileGlobs(globs: readonly string[]): (value: string) => boolean {
  if (globs.length === 0) return () => false;
  const pattern = new RegExp(`^(?:${globs.map(globBody).join('|')})$`);
  return (value) => pattern.test(value);
}
