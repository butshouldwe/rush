/**
 * A deliberately small glob matcher for repo-relative, `/`-separated paths:
 * `*` matches within one segment, `**` matches zero or more whole segments,
 * `?` matches one character other than `/`. Nothing else is special. Kept
 * in-house so the plugin has no runtime dependencies.
 */
export function globToRegExp(glob: string): RegExp {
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
  return new RegExp(`^${parts.join('')}$`);
}

export function compileGlobs(globs: readonly string[]): (path: string) => boolean {
  const patterns = globs.map(globToRegExp);
  return (path) => patterns.some((pattern) => pattern.test(path));
}
