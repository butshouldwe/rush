import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { AlreadyReportedError } from '@rushstack/node-core-library';
import type { RushConfiguration, RushSession } from '@rushstack/rush-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { realTmpDir } from './testing/realTmpDir.js';

// runSbom is wrapped so a test can hand run() a finished RunResult without a real deploy, or make
// the run do something on the way (create the result path, as a racing writer would).
vi.mock('./run.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./run.js')>();
  return { ...actual, runSbom: vi.fn(actual.runSbom) };
});

import { run, type ResultEnvelope } from './cliMain.js';
import RushSbomPlugin, { type Implementation } from './plugin.js';
import { runSbom, type RunResult } from './run.js';

const commandLine = JSON.parse(
  fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'command-line.json'),
    'utf8',
  ),
) as {
  parameters: Array<{ parameterKind: string; longName: string; associatedCommands: string[] }>;
};

type Handler = (command: unknown) => Promise<void>;

/** Rush's side of a globalPlugin command, as plugin.test.ts fakes it: parameters append themselves. */
function fakeCommand(values: Record<string, unknown>) {
  const declared = commandLine.parameters.filter((p) => p.associatedCommands.includes('sbom'));
  return {
    setHandled: vi.fn(),
    getCustomParametersByLongName: (longName: string) => {
      const parameter = declared.find((p) => p.longName === longName);
      if (!parameter) throw new Error(`no parameter ${longName}`);
      const value = values[longName];
      return {
        appendToArgList(argList: string[]): void {
          if (parameter.parameterKind === 'flag' && value === true) argList.push(longName);
          if (parameter.parameterKind === 'string' && typeof value === 'string')
            argList.push(longName, value);
          if (parameter.parameterKind === 'stringList')
            for (const item of (value as string[] | undefined) ?? []) argList.push(longName, item);
        },
      };
    },
  };
}

/** The plugin with the real `run`, tapped into a fake session; resolves to what Rush would see. */
async function rushSbom(
  repo: string,
  values: Record<string, unknown>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let handler: Handler | undefined;
  const session = {
    hooks: {
      runGlobalCustomCommand: {
        for: () => ({ tapPromise: (_name: string, tap: Handler) => (handler = tap) }),
      },
    },
  } as unknown as RushSession;
  class RealRun extends RushSbomPlugin {
    protected override loadImplementation(): Promise<Implementation> {
      return Promise.resolve({ run });
    }
  }
  new RealRun().apply(session, { rushJsonFolder: repo } as unknown as RushConfiguration);
  const written = { stdout: '', stderr: '' };
  const capture = (stream: 'stdout' | 'stderr') =>
    vi.spyOn(process[stream], 'write').mockImplementation((chunk) => {
      written[stream] += String(chunk);
      return true;
    });
  const spies = [capture('stdout'), capture('stderr')];
  try {
    const thrown = await handler!(fakeCommand(values)).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (thrown !== undefined) expect(thrown).toBeInstanceOf(AlreadyReportedError);
    const exitCode = thrown === undefined ? 0 : Number(process.exitCode);
    return { exitCode, ...written };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

function capture(): { stream: Writable; text: () => string } {
  let text = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      text += String(chunk);
      callback();
    },
  });
  return { stream, text: () => text };
}

/** `run` in-process, the way the `sbom-rush` bin calls it, with `folder` as the invoked folder. */
async function sbomRush(argv: string[], folder: string) {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await run(argv, {
    invokedFolder: folder,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
}

function finished(exitCode: RunResult['exitCode'], outDir: string): RunResult {
  return {
    outDir,
    gitSha: 'a'.repeat(40),
    exitCode,
    results: [
      {
        scenario: 'web',
        mainProject: 'web-app',
        generator: 'deploy-lockfile-v9',
        bom: { bomFormat: 'CycloneDX', specVersion: '1.6', version: 1 },
        outFile: path.join(outDir, 'web.cdx.json'),
        sha256: 'b'.repeat(64),
        componentCount: 3,
        valid: exitCode !== 3,
      },
    ],
  };
}

function readEnvelope(file: string): ResultEnvelope {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as ResultEnvelope;
}

let tmp: string;
beforeEach(() => {
  tmp = realTmpDir('sbom-json-file-');
  fs.writeFileSync(path.join(tmp, 'rush.json'), '{"projects":[]}');
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.mocked(runSbom).mockClear();
  process.exitCode = undefined;
});

describe('rush sbom --json-file, through the globalPlugin path', () => {
  it('writes {status, exitCode, data} to the file and prints its path', async () => {
    vi.mocked(runSbom).mockReturnValueOnce(finished(0, path.join(tmp, 'out')));
    const file = path.join(tmp, 'result.json');
    const result = await rushSbom(tmp, { '--scenario': ['web'], '--json-file': file });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Result: ${file}\n`);
    const envelope = readEnvelope(file);
    expect(envelope).toMatchObject({ status: 'success', exitCode: 0 });
    expect(envelope).not.toHaveProperty('error');
    const data = envelope.data as { outDir: string; results: Array<Record<string, unknown>> };
    expect(data.outDir).toBe(path.join(tmp, 'out'));
    expect(data.results[0]).not.toHaveProperty('bom');
    expect(data.results[0]?.componentCount).toBe(3);
    expect(fs.readdirSync(tmp).toSorted()).toEqual(['result.json', 'rush.json']);
  });

  it('records a gated run: exit 3 in the file and through Rush', async () => {
    vi.mocked(runSbom).mockReturnValueOnce(finished(3, path.join(tmp, 'out')));
    const file = path.join(tmp, 'gated.json');
    const result = await rushSbom(tmp, { '--fail-on-invalid': true, '--json-file': file });
    expect(result.exitCode).toBe(3);
    expect(readEnvelope(file)).toMatchObject({ status: 'failure', exitCode: 3 });
  });

  it('refuses an existing path before anything runs, and leaves it as it was', async () => {
    const file = path.join(tmp, 'taken.json');
    fs.writeFileSync(file, 'keep me\n');
    const result = await rushSbom(tmp, { '--json-file': file });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(`--json-file ${file} already exists`);
    expect(result.stdout).not.toContain('Result:');
    expect(fs.readFileSync(file, 'utf8')).toBe('keep me\n');
    expect(runSbom).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a dangling link at the path and writes nothing through it',
    async () => {
      const file = path.join(tmp, 'link.json');
      const target = path.join(tmp, 'elsewhere.json');
      fs.symlinkSync(target, file);
      const result = await rushSbom(tmp, { '--json-file': file });
      expect(result.exitCode).toBe(2);
      expect(fs.existsSync(target)).toBe(false);
      expect(fs.readlinkSync(file)).toBe(target);
    },
  );

  it('refuses a file in a folder that does not exist, and creates no folder', async () => {
    const file = path.join(tmp, 'missing', 'result.json');
    const result = await rushSbom(tmp, { '--json-file': file });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(`${path.dirname(file)} is not an existing folder`);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });

  it('records a run that stopped with a usage error: data null, error set, exit 2', async () => {
    const file = path.join(tmp, 'usage.json');
    const result = await rushSbom(tmp, { '--json-file': file });
    expect(result.exitCode).toBe(2);
    const envelope = readEnvelope(file);
    expect(envelope).toMatchObject({ status: 'failure', exitCode: 2, data: null });
    expect(envelope.error).toContain('No deploy scenarios found');
    expect(result.stdout).toContain(`Result: ${file}\n`);
  });

  it('never replaces a file that appears while the run works: exit 1, the newcomer kept', async () => {
    const file = path.join(tmp, 'raced.json');
    vi.mocked(runSbom).mockImplementationOnce(() => {
      fs.writeFileSync(file, 'the other writer\n');
      return finished(0, path.join(tmp, 'out'));
    });
    const result = await rushSbom(tmp, { '--json-file': file });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      `RESULT_PUBLICATION_FAILED: cannot write the --json-file result ${file}`,
    );
    expect(result.stdout).not.toContain('Result:');
    expect(fs.readFileSync(file, 'utf8')).toBe('the other writer\n');
    expect(fs.readdirSync(tmp).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'gives the file the mode the umask gives any new file, not a fixed one',
    async () => {
      vi.mocked(runSbom).mockReturnValueOnce(finished(0, path.join(tmp, 'out')));
      const reference = path.join(tmp, 'reference.json');
      fs.writeFileSync(reference, '{}\n');
      const file = path.join(tmp, 'mode.json');
      expect((await rushSbom(tmp, { '--json-file': file })).exitCode).toBe(0);
      expect(fs.statSync(file).mode & 0o777).toBe(fs.statSync(reference).mode & 0o777);
    },
  );
});

describe('sbom-rush --json-file', () => {
  it('resolves a relative path from the folder the command ran in', async () => {
    vi.mocked(runSbom).mockReturnValueOnce(finished(0, path.join(tmp, 'out')));
    const sub = path.join(tmp, 'projects', 'web-app');
    fs.mkdirSync(sub, { recursive: true });
    const result = await sbomRush(['--json-file', 'here.json'], sub);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(readEnvelope(path.join(sub, 'here.json')).status).toBe('success');
  });

  it('with --json, stdout stays one JSON document, equal to the file data', async () => {
    vi.mocked(runSbom).mockReturnValueOnce(finished(0, path.join(tmp, 'out')));
    const file = path.join(tmp, 'both.json');
    const result = await sbomRush(['--json', '--json-file', file], tmp);
    expect(result.exitCode).toBe(0);
    expect(readEnvelope(file).data).toEqual(JSON.parse(result.stdout));
  });

  it('validate writes its report the same way, with the gate exit code', async () => {
    const bomFile = path.join(tmp, 'not-a-bom.cdx.json');
    fs.writeFileSync(bomFile, '{"bomFormat":"CycloneDX"}');
    const file = path.join(tmp, 'validate.json');
    const result = await sbomRush(
      ['validate', bomFile, '--fail-on-invalid', '--json-file', file],
      tmp,
    );
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toContain(`Result: ${file}\n`);
    const envelope = readEnvelope(file);
    expect(envelope).toMatchObject({ status: 'failure', exitCode: 3 });
    expect(envelope.data).toMatchObject({ file: bomFile, valid: false });
  });

  it('validate refuses an existing path before reading anything', async () => {
    const file = path.join(tmp, 'rush.json');
    const result = await sbomRush(
      ['validate', path.join(tmp, 'absent.json'), '--json-file', file],
      tmp,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('already exists');
    expect(fs.readFileSync(file, 'utf8')).toBe('{"projects":[]}');
  });

  it('--help documents --json-file', async () => {
    const result = await sbomRush(['--help'], tmp);
    expect(result.stdout).toContain('--json-file <file>');
  });
});
