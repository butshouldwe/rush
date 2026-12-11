import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

/**
 * Publishes `text` at `file` once, never replacing anything there. A temporary file beside it is
 * written and fsynced, then hard-linked into place, so `file` appears whole or not at all, and any
 * existing entry at that path (a file, a folder, a link, a dangling link) fails with EEXIST.
 *
 * The recipe is rush-config-plugin's `publish()` (`src/run.ts`), with one change: the temporary
 * file is opened `0o666`, so the umask sets the mode, as it does for a file any other tool writes.
 * The result is an artifact for other readers, not a lock. Keep the two bodies otherwise identical.
 */
export function publish(file: string, text: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  let published = false;
  let primary: unknown;
  try {
    fd = fs.openSync(temporary, 'wx', 0o666);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    const opened = fd;
    fd = undefined; // Never revisit this descriptor below, even if the close on the next line throws.
    fs.closeSync(opened);
    fs.linkSync(temporary, file);
    published = true;
  } catch (error) {
    primary = error;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* Best-effort close of a descriptor that never reached its own explicit close. */
      }
    }
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      // A published result leaves only a harmless duplicate-content temp file; do not fail
      // an already-published result over its cleanup. A cleanup error must never displace an
      // already-recorded primary failure, but an otherwise-silent failure before success is real.
      if (
        !published &&
        !primary &&
        !(error instanceof Error && 'code' in error && error.code === 'ENOENT')
      )
        primary = error;
    }
  }
  if (primary) throw primary;
}
