import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Creates a fresh directory under the OS temp folder and returns its physical path.
 *
 * The temp folder is often reached through a link (on macOS `/var` is `/private/var`), and code
 * that resolves paths reports the physical spelling. Building expectations from the same spelling
 * keeps a test from passing on one platform and failing on another. Removing the directory is the
 * caller's job.
 *
 * Each package keeps its own copy of this file, byte for byte, so no test imports across
 * packages. `scripts/family-conventions.test.mjs` fails when a copy drifts, and when code in the
 * family creates a temp directory without it.
 */
export function realTmpDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}
