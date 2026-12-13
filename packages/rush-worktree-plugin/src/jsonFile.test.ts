import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonFileRefusal, publishJsonFile, writeResultFile } from './jsonFile.js';
import { realTmpDir } from './testing/realTmpDir.js';

let tmp: string;
beforeEach(() => {
  tmp = realTmpDir('worktree-json-file-');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function sink(): { stream: Writable; text: () => string } {
  let text = '';
  return {
    stream: new Writable({
      write(chunk, _enc, callback) {
        text += chunk.toString();
        callback();
      },
    }),
    text: () => text,
  };
}

/** The folder's entries other than `keep`: what a publish left behind. */
function leftovers(keep: string[] = []): string[] {
  return fs.readdirSync(tmp).filter((name) => !keep.includes(name));
}

describe('jsonFileRefusal', () => {
  it('accepts a path that does not exist in a folder that does', () => {
    expect(jsonFileRefusal(path.join(tmp, 'result.json'))).toBeUndefined();
  });

  it('refuses a path that exists, a file or a folder', () => {
    const file = path.join(tmp, 'result.json');
    fs.writeFileSync(file, 'kept\n');
    expect(jsonFileRefusal(file)).toBe(
      `--json-file ${file} already exists; pass a path that does not exist (the file is never overwritten)`,
    );
    expect(jsonFileRefusal(tmp)).toContain('already exists');
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a link that points nowhere, which link() would not replace either',
    () => {
      const dangling = path.join(tmp, 'result.json');
      fs.symlinkSync(path.join(tmp, 'missing'), dangling);
      expect(jsonFileRefusal(dangling)).toContain('already exists');
    },
  );

  it('refuses a path whose folder does not exist, or is a file', () => {
    const missing = path.join(tmp, 'no-such-folder', 'result.json');
    expect(jsonFileRefusal(missing)).toBe(
      `--json-file ${missing}: the folder ${path.dirname(missing)} does not exist`,
    );
    const file = path.join(tmp, 'plain');
    fs.writeFileSync(file, '');
    expect(jsonFileRefusal(path.join(file, 'result.json'))).toContain('does not exist');
  });
});

describe('publishJsonFile', () => {
  it('writes the text whole and leaves no temporary file', () => {
    const file = path.join(tmp, 'result.json');
    publishJsonFile(file, '{"a":1}\n');
    expect(fs.readFileSync(file, 'utf8')).toBe('{"a":1}\n');
    expect(leftovers(['result.json'])).toEqual([]);
  });

  it('a path that appeared after the check is not overwritten', () => {
    const file = path.join(tmp, 'result.json');
    fs.writeFileSync(file, 'kept\n');
    let thrown: unknown;
    try {
      publishJsonFile(file, '{"a":1}\n');
    } catch (error) {
      thrown = error;
    }
    expect((thrown as NodeJS.ErrnoException).code).toBe('EEXIST');
    expect(fs.readFileSync(file, 'utf8')).toBe('kept\n');
    expect(leftovers(['result.json'])).toEqual([]);
  });

  it('never unlinks a temporary file it could not create exclusively', () => {
    const file = path.join(tmp, 'result.json');
    const open = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementationOnce((temporary, flags, mode) => {
      fs.writeFileSync(temporary, 'theirs', { flag: 'wx' });
      return open(temporary, flags, mode);
    });
    try {
      expect(() => publishJsonFile(file, '{}\n')).toThrow(
        expect.objectContaining({ code: 'EEXIST' }),
      );
    } finally {
      spy.mockRestore();
    }
    const remaining = leftovers();
    expect(remaining).toHaveLength(1);
    expect(fs.readFileSync(path.join(tmp, remaining[0]!), 'utf8')).toBe('theirs');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a folder that is gone fails with nothing written', () => {
    const file = path.join(tmp, 'gone', 'result.json');
    expect(() => publishJsonFile(file, '{}\n')).toThrow(/ENOENT/);
    expect(leftovers()).toEqual([]);
  });

  // process.umask(mask) is not available in worker threads; a pool that ran
  // this file in one would fail here, not pass.
  it.skipIf(process.platform === 'win32').each([
    [0o022, 0o644],
    [0o077, 0o600],
  ])('the umask decides the mode: umask %o gives %o', (mask, mode) => {
    const previous = process.umask(mask);
    try {
      const file = path.join(tmp, 'result.json');
      publishJsonFile(file, '{}\n');
      expect(fs.statSync(file).mode & 0o777).toBe(mode);
    } finally {
      process.umask(previous);
    }
  });
});

describe('writeResultFile', () => {
  it('writes { status, exitCode, data } and prints the path', () => {
    const file = path.join(tmp, 'result.json');
    const out = sink();
    const err = sink();
    expect(writeResultFile(file, 0, { ok: true }, out.stream, err.stream)).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      status: 'success',
      exitCode: 0,
      data: { ok: true },
    });
    expect(out.text()).toBe(`Result: ${file}\n`);
    expect(err.text()).toBe('');
  });

  it.each([1, 2])('exit %i is a failure, and stays the exit code', (code) => {
    const file = path.join(tmp, 'result.json');
    expect(writeResultFile(file, code, { error: 'x' }, undefined, sink().stream)).toBe(code);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
      status: 'failure',
      exitCode: code,
    });
  });

  it('a run that succeeded but could not write its file exits 1; a failed run keeps its code', () => {
    const file = path.join(tmp, 'result.json');
    fs.writeFileSync(file, 'kept\n');
    const out = sink();
    const err = sink();
    expect(writeResultFile(file, 0, {}, out.stream, err.stream)).toBe(1);
    expect(err.text()).toContain(`worktree-rush: could not write --json-file ${file}: `);
    expect(out.text()).toBe('');
    expect(writeResultFile(file, 2, {}, out.stream, sink().stream)).toBe(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('kept\n');
  });
});
