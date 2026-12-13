import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';

/**
 * `--json-file <file>`: the command's result as one JSON document in a file,
 * for a caller that reads it instead of stripping Rush's banner from stdout.
 * The family convention (shared with rush-config-plugin's `--result-file`):
 * the document is `{ status, exitCode, data }`, the file is new, and it is
 * written whole or not at all.
 */
export interface ResultEnvelope {
  status: 'success' | 'failure';
  exitCode: number;
  /** What `--json` prints on stdout for the same run, or `{ error }` when the
   * run stopped before it had a result. */
  data: unknown;
}

/**
 * Why `--json-file` cannot take this path, or undefined when it can. Checked
 * before the command does anything, so a refused path costs nothing. The
 * publish itself refuses an existing path again, for a file that appears
 * during the run.
 */
export function jsonFileRefusal(file: string): string | undefined {
  const folder = path.dirname(file);
  try {
    if (entry(folder, fs.statSync)?.isDirectory() !== true) {
      return `--json-file ${file}: the folder ${folder} does not exist`;
    }
    if (entry(file, fs.lstatSync) !== undefined) {
      return `--json-file ${file} already exists; pass a path that does not exist (the file is never overwritten)`;
    }
  } catch (error) {
    return `--json-file ${file}: ${error instanceof Error ? error.message : String(error)}`;
  }
  return undefined;
}

/** The entry at `target`, or undefined when there is none: absent, or below
 * something that is not a folder. Any other error is thrown. */
function entry(target: string, stat: (p: string) => fs.Stats): fs.Stats | undefined {
  try {
    return stat(target);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/**
 * Writes `text` to `file`, which must not exist: to a temporary file beside
 * it first, flushed to disk, then linked into place. A reader sees the whole
 * document or no file, and `link` fails on an existing path, so nothing is
 * overwritten. The file takes the mode the umask gives a new file (0644
 * under the usual 022), like any other file the user's tools write.
 */
export function publishJsonFile(file: string, text: string, mtime?: Date): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  // Only enter cleanup once exclusive creation proves the temporary is ours.
  let fd: number | undefined = fs.openSync(temporary, 'wx', 0o666);
  let published = false;
  let primary: unknown;
  try {
    fs.writeFileSync(fd, text);
    if (mtime !== undefined) fs.futimesSync(fd, mtime, mtime);
    fs.fsyncSync(fd);
    const opened = fd;
    fd = undefined; // never closed twice, even if this close throws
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
        // The write already failed; that error is the one to report.
      }
    }
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      // After a publish the temporary is only a second name for the same
      // file, so a failed unlink does not fail the run. Before one, a cleanup
      // error is reported unless an earlier error already is.
      const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
      if (!published && primary === undefined && !missing) primary = error;
    }
  }
  if (primary !== undefined) throw primary;
}

/**
 * Publishes the envelope for one run and resolves to the exit code the
 * command ends with: the run's own, or 1 when a run that succeeded could not
 * write its file. Prints `Result: <file>` to `announce` when it is given; a
 * run with `--json` passes none, so stdout stays one JSON document.
 */
export function writeResultFile(
  file: string,
  exitCode: number,
  data: unknown,
  announce: Writable | undefined,
  stderr: Writable,
): number {
  const envelope: ResultEnvelope = {
    status: exitCode === 0 ? 'success' : 'failure',
    exitCode,
    data,
  };
  try {
    publishJsonFile(file, `${JSON.stringify(envelope, null, 2)}\n`);
  } catch (error) {
    stderr.write(
      `worktree-rush: could not write --json-file ${file}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return exitCode === 0 ? 1 : exitCode;
  }
  announce?.write(`Result: ${file}\n`);
  return exitCode;
}
