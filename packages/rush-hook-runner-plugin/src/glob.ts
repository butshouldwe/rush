/**
 * Dependency-free glob compiler for repo-relative `/`-separated paths.
 * Supports `*` (within segment), `**` (zero or more segments), `?` (single non-`/` char),
 * and single-level `{a,b,c}` alternation within a segment (for example `**\/*.{ts,tsx,json}`).
 */
function segmentToRegex(segment: string): string {
  let out = '';
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === '*') {
      out += '[^/]*';
      i++;
    } else if (ch === '?') {
      out += '[^/]';
      i++;
    } else if (ch === '{') {
      const close = segment.indexOf('}', i + 1);
      const inner = close > i + 1 ? segment.slice(i + 1, close) : undefined;
      if (inner !== undefined && inner.includes(',') && !inner.includes('{')) {
        const choices = inner
          .split(',')
          .map((item) => segmentLiteralOrWildcard(item))
          .join('|');
        out += `(?:${choices})`;
        i = close + 1;
      } else {
        out += '\\{';
        i++;
      }
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i++;
    }
  }
  return out;
}

function segmentLiteralOrWildcard(part: string): string {
  let out = '';
  for (const ch of part) {
    if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return out;
}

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
    parts.push(segmentToRegex(segment));
  });
  return parts.join('');
}

export function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${globBody(glob)}$`);
}

export function compileGlobs(globs: readonly string[]): (path: string) => boolean {
  if (globs.length === 0) return () => false;
  const pattern = new RegExp(`^(?:${globs.map(globBody).join('|')})$`);
  return (filePath) => pattern.test(filePath);
}
