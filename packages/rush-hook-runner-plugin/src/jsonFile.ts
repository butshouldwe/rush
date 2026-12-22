import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_NAME } from './options.js';
import type { HookRunReport, Io, ResultEnvelope } from './types.js';

function statEntry(target: string, stat: (p: string) => fs.Stats): fs.Stats | undefined {
  try {
    return stat(target);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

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
        // Keep primary write error.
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

export function writeResultFile(
  file: string,
  exitCode: number,
  data: HookRunReport | null,
  errorText: string | undefined,
  announce: boolean,
  io: Io,
): number {
  const envelope: ResultEnvelope = {
    status: exitCode === 0 ? 'success' : 'failure',
    exitCode,
    data,
    ...(errorText === undefined ? {} : { error: errorText }),
  };
  try {
    publishJsonFile(file, `${JSON.stringify(envelope, null, 2)}\n`);
  } catch (error) {
    io.err(
      `${PLUGIN_NAME}: could not write --json-file ${file}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return exitCode === 0 ? 1 : exitCode;
  }
  if (announce) io.out(`Result: ${file}`);
  return exitCode;
}
