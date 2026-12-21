import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * `--json-file <file>`: the command's result as one JSON document in a file,
 * for a caller that reads it instead of stripping Rush's banner from stdout.
 * Family convention (`docs/family-conventions.md`): the document is
 * `{ status, exitCode, data }`, the file is new, and it is written whole or
 * not at all.
 */
export interface ResultEnvelope {
  readonly status: 'success' | 'failure';
  readonly exitCode: number;
  /** What `--json` prints on stdout for the same run, or `{ error }` when refused before a result. */
  readonly data: unknown;
}

/**
 * Why `--json-file` cannot take this path, or `undefined` when it can. Checked
 * before the command runs, so a refused path exits `2` before doing work.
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
 * Writes `text` to `file`, which must not exist: to an exclusive temporary file
 * beside it first, flushed to disk, then hard-linked into place so nothing is
 * ever overwritten.
 */
export function publishJsonFile(file: string, text: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let fd: number | undefined = fs.openSync(temporary, 'wx', 0o666);
  let published = false;
  let primary: unknown;
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    const opened = fd;
    fd = undefined;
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
        // Primary error takes precedence.
      }
    }
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
      if (!published && primary === undefined && !missing) primary = error;
    }
  }
  if (primary !== undefined) throw primary;
}

/**
 * Publishes the `{ status, exitCode, data }` envelope for one run and returns
 * the final exit code (`1` when a run that succeeded could not write its file).
 */
export function writeResultFile(
  file: string,
  exitCode: number,
  data: unknown,
  io: {
    readonly announce?: (line: string) => void;
    readonly err: (line: string) => void;
  },
): number {
  const envelope: ResultEnvelope = {
    status: exitCode === 0 ? 'success' : 'failure',
    exitCode,
    data,
  };
  try {
    publishJsonFile(file, `${JSON.stringify(envelope, null, 2)}\n`);
  } catch (error) {
    io.err(
      `[operation-priority] RESULT_PUBLICATION_FAILED: cannot write --json-file ${file}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return exitCode === 0 ? 1 : exitCode;
  }
  io.announce?.(`Result: ${file}`);
  return exitCode;
}
