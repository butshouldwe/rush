import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Io } from './types.js';

/**
 * `--json-file <file>`: the command's result as one JSON document in a new file,
 * `{ status, exitCode, data }`, published via exclusive temp file + fsync + hard link
 * so an existing file is never clobbered.
 */
export interface ResultEnvelope<T = unknown> {
  status: 'success' | 'failure';
  exitCode: number;
  data: T;
}

/**
 * Pre-execution refusal reason when `--json-file` cannot be written, or `undefined`
 * when the parent folder exists and the target path does not yet exist.
 */
export function jsonFileRefusal(file: string): string | undefined {
  const folder = path.dirname(file);
  try {
    if (statEntry(folder, fs.statSync)?.isDirectory() !== true) {
      return `--json-file ${file}: the folder ${folder} does not exist`;
    }
    if (statEntry(file, fs.lstatSync) !== undefined) {
      return `--json-file ${file} already exists; pass a path that does not exist (the file is never overwritten)`;
    }
  } catch (error) {
    return `--json-file ${file}: ${error instanceof Error ? error.message : String(error)}`;
  }
  return undefined;
}

function statEntry(target: string, stat: (p: string) => fs.Stats): fs.Stats | undefined {
  try {
    return stat(target);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/**
 * Publish `text` to `file` without overwriting: create an exclusive sibling `.tmp` file,
 * fsync its bytes, close it, and `linkSync` into place.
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
        // Keep the primary write error.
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
 * Write the result envelope to `file` and announce `Result: <file>` unless `--json`
 * is active on stdout. If publishing fails after an otherwise clean exit (`0`), returns `1`.
 */
export function writeResultFile(
  file: string,
  exitCode: number,
  data: unknown,
  announce: boolean,
  io: Io,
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
      `rush-manifest-lint-plugin: could not write --json-file ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return exitCode === 0 ? 1 : exitCode;
  }
  if (announce) io.out(`Result: ${file}`);
  return exitCode;
}
