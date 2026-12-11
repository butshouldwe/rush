import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { AlreadyReportedError } from '@rushstack/node-core-library';
import type { IGlobalCommand, RushConfiguration, RushSession } from '@rushstack/rush-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { realTmpDir } from './testing/realTmpDir.js';

// The plugin loads `run` through the package's own ESM entry, which needs a build. Here it gets
// the source `run`, so a test drives the whole globalPlugin path without one.
vi.mock('./loadRun.js', async () => {
  const { run } = await import('./cliMain.js');
  return { loadRun: vi.fn(async () => run) };
});

// scanPooled is wrapped so a test can hand run() a finished rollup without running fallow, or make
// the scan do something on the way (create the result path, as a racing writer would).
vi.mock('./scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./scan.js')>();
  return { ...actual, scanPooled: vi.fn(actual.scanPooled) };
});

import { run, type ResultEnvelope } from './cliMain.js';
import { FallowRushError } from './errors.js';
import RushFallowPlugin from './plugin.js';
import { scanPooled } from './scan.js';
import type { Finding, Rollup } from './types.js';

const commandLine = JSON.parse(
  fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'command-line.json'),
    'utf8',
  ),
) as {
  parameters: Array<{ parameterKind: string; longName: string; associatedCommands: string[] }>;
};

type Handler = (command: IGlobalCommand) => Promise<void>;

/** Rush's side of a globalPlugin command, as plugin.test.ts fakes it: parameters append themselves. */
function fakeCommand(values: Record<string, unknown>): IGlobalCommand {
  const declared = commandLine.parameters.filter((p) =>
    p.associatedCommands.includes('fallow-report'),
  );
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
  } as unknown as IGlobalCommand;
}

/** `rush fallow-report` through the plugin, with the real `run`; resolves to what Rush would see. */
async function rushFallowReport(
  repo: string,
  values: Record<string, unknown>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let handler: Handler | undefined;
  const session = {
    hooks: {
      runGlobalCustomCommand: {
        for: (name: string) => ({
          tapPromise: (_plugin: string, tap: Handler) => {
            if (name === 'fallow-report') handler = tap;
          },
        }),
      },
    },
  } as unknown as RushSession;
  new RushFallowPlugin().apply(session, { rushJsonFolder: repo } as unknown as RushConfiguration);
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

/** `run` in-process, the way the `fallow-rush` bin calls it, with `folder` as the invoked folder. */
async function fallowRush(argv: string[], folder: string) {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await run(argv, {
    invokedFolder: folder,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
}

const FINDING: Finding = {
  type: 'unused-export',
  project: 'web-app',
  path: 'projects/web-app/src/index.ts',
  detail: 'export `helper` is never imported anywhere in the monorepo',
  source: 'root-pass',
};

/** A finished scan: no findings, or the one above. */
function rollupOf(findings: Finding[] = []): Rollup {
  return {
    generator: '@butshouldwe/rush-fallow-plugin',
    fallowVersion: '3.55.0',
    generatedAt: '2026-12-11T12:00:00.000Z',
    gitSha: 'a'.repeat(40),
    changedSince: null,
    base: null,
    projectsFilter: null,
    monorepo: {
      totalFindings: findings.length,
      byType: Object.fromEntries(findings.map((finding) => [finding.type, 1])),
      dupes: {},
      health: {},
      unsupported: [],
      rushPlumbing: [],
      unattributed: [],
      accounting: {
        rootPass: { total: 0, mapped: 0, unsupported: 0, excluded: 0, inherited: 0 },
        projectPasses: { total: 0, mapped: 0, unsupported: 0, excluded: 0, inherited: 0 },
      },
    },
    projects:
      findings.length > 0
        ? [{ project: 'web-app', projectFolder: 'projects/web-app', counts: {}, findings }]
        : [],
  };
}

function readEnvelope(file: string): ResultEnvelope {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as ResultEnvelope;
}

let tmp: string;
beforeEach(() => {
  tmp = realTmpDir('fallow-json-file-');
  fs.writeFileSync(path.join(tmp, 'rush.json'), '{"projects":[]}');
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.mocked(scanPooled).mockReset();
  process.exitCode = undefined;
});

describe('rush fallow-report --json-file, through the globalPlugin path', () => {
  it('writes {status, exitCode, data} to the file and prints its path', async () => {
    vi.mocked(scanPooled).mockResolvedValueOnce(rollupOf());
    const file = path.join(tmp, 'result.json');
    const result = await rushFallowReport(tmp, { '--json-file': file });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Result: ${file}\n`);
    const envelope = readEnvelope(file);
    expect(envelope).toEqual({ status: 'success', exitCode: 0, data: rollupOf() });
    expect(fs.readdirSync(tmp).toSorted()).toEqual(['common', 'result.json', 'rush.json']);
  });

  it('records a gated run: exit 3 in the file and through Rush', async () => {
    vi.mocked(scanPooled).mockResolvedValueOnce(rollupOf([FINDING]));
    const file = path.join(tmp, 'gated.json');
    const result = await rushFallowReport(tmp, { '--fail-on-findings': true, '--json-file': file });
    expect(result.exitCode).toBe(3);
    const envelope = readEnvelope(file);
    expect(envelope).toMatchObject({ status: 'failure', exitCode: 3 });
    expect(envelope.data?.projects[0]?.findings).toEqual([FINDING]);
    expect(envelope).not.toHaveProperty('error');
  });

  it('refuses an existing path before anything runs, and leaves it as it was', async () => {
    const file = path.join(tmp, 'taken.json');
    fs.writeFileSync(file, 'keep me\n');
    const result = await rushFallowReport(tmp, { '--json-file': file });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(`--json-file ${file} already exists`);
    expect(result.stdout).not.toContain('Result:');
    expect(fs.readFileSync(file, 'utf8')).toBe('keep me\n');
    expect(scanPooled).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a dangling link at the path and writes nothing through it',
    async () => {
      const file = path.join(tmp, 'link.json');
      const target = path.join(tmp, 'elsewhere.json');
      fs.symlinkSync(target, file);
      const result = await rushFallowReport(tmp, { '--json-file': file });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(`--json-file ${file} already exists`);
      expect(fs.existsSync(target)).toBe(false);
      expect(fs.readlinkSync(file)).toBe(target);
      expect(scanPooled).not.toHaveBeenCalled();
    },
  );

  it('refuses a file in a folder that does not exist, and creates no folder', async () => {
    const file = path.join(tmp, 'missing', 'result.json');
    const result = await rushFallowReport(tmp, { '--json-file': file });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(`${path.dirname(file)} is not an existing folder`);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
    expect(scanPooled).not.toHaveBeenCalled();
  });

  it('records a run that stopped with a usage error: data null, error set, exit 2', async () => {
    const file = path.join(tmp, 'usage.json');
    const result = await rushFallowReport(tmp, {
      '--base': 'origin/main',
      '--changed-since': 'origin/main',
      '--json-file': file,
    });
    expect(result.exitCode).toBe(2);
    const envelope = readEnvelope(file);
    expect(envelope).toMatchObject({ status: 'failure', exitCode: 2, data: null });
    expect(envelope.error).toContain('--base and --changed-since cannot both be given');
    expect(result.stdout).toContain(`Result: ${file}\n`);
    expect(scanPooled).not.toHaveBeenCalled();
  });

  it("records a failed scan with fallow-rush's error code: exit 1, data null", async () => {
    vi.mocked(scanPooled).mockRejectedValueOnce(
      new FallowRushError('FALLOW_RUSH_TIMEOUT', 'the root pass did not finish within 2 s'),
    );
    const file = path.join(tmp, 'timeout.json');
    const result = await rushFallowReport(tmp, { '--json-file': file });
    expect(result.exitCode).toBe(1);
    expect(readEnvelope(file)).toEqual({
      status: 'failure',
      exitCode: 1,
      data: null,
      error: 'FALLOW_RUSH_TIMEOUT: the root pass did not finish within 2 s',
    });
  });

  it('never replaces a file that appears while the run works: exit 1, the newcomer kept', async () => {
    const file = path.join(tmp, 'raced.json');
    vi.mocked(scanPooled).mockImplementationOnce(async () => {
      fs.writeFileSync(file, 'the other writer\n');
      return rollupOf();
    });
    const result = await rushFallowReport(tmp, { '--json-file': file });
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
      vi.mocked(scanPooled).mockResolvedValueOnce(rollupOf());
      const reference = path.join(tmp, 'reference.json');
      fs.writeFileSync(reference, '{}\n');
      const file = path.join(tmp, 'mode.json');
      expect((await rushFallowReport(tmp, { '--json-file': file })).exitCode).toBe(0);
      expect(fs.statSync(file).mode & 0o777).toBe(fs.statSync(reference).mode & 0o777);
    },
  );
});

describe('fallow-rush --json-file', () => {
  it('resolves a relative path from the folder the command ran in, not the Rush root', async () => {
    vi.mocked(scanPooled).mockResolvedValueOnce(rollupOf());
    const sub = path.join(tmp, 'projects', 'web-app');
    fs.mkdirSync(sub, { recursive: true });
    const result = await fallowRush(['--json-file', 'here.json'], sub);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(readEnvelope(path.join(sub, 'here.json')).status).toBe('success');
    expect(fs.existsSync(path.join(tmp, 'here.json'))).toBe(false);
  });

  it('with --json, stdout stays one JSON document, equal to the file data', async () => {
    vi.mocked(scanPooled).mockResolvedValueOnce(rollupOf([FINDING]));
    const file = path.join(tmp, 'both.json');
    const result = await fallowRush(['--json', '--json-file', file], tmp);
    expect(result.exitCode).toBe(0);
    expect(readEnvelope(file).data).toEqual(JSON.parse(result.stdout));
  });

  it('--help documents --json-file', async () => {
    const result = await fallowRush(['--help'], tmp);
    expect(result.stdout).toContain('--json-file <file>');
  });
});
