import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  expectOk,
  fixtureRoot,
  fixtureRushVersion,
  gitStatusTestbed,
  readJson,
  run,
  rush,
  rushBin,
  rushUpdate,
  testbedRoot,
  type RunResult,
} from './lib.js';
import { realTmpDir } from './realTmpDir.js';

/**
 * `rush fallow-report` and `rush fallow-mcp` as Rush's `globalPlugin`
 * commands: parameter values reach the plugin unchanged, every typed exit
 * code reaches the caller, a run from a project folder behaves like a run
 * from the root, and only the commands themselves load the plugin's code.
 */

/** A space, both quotes, `$`, `;`, a backtick and a trailing backslash. */
const AWKWARD = `a b'c"d$e;f\`g\\`;

const autoinstaller = path.join(fixtureRoot, 'common', 'autoinstallers', 'rush-plugins');
const installedPackage = path.join(
  autoinstaller,
  'node_modules',
  '@butshouldwe',
  'rush-fallow-plugin',
);
const fallowRushBin = path.join(autoinstaller, 'node_modules', '.bin', 'fallow-rush');
const reportDir = path.join(fixtureRoot, 'common', 'temp', 'fallow-rush');
const subfolderOut = path.join(fixtureRoot, 'common', 'temp', 'fallow-rush-subfolder');
const baseOut = path.join(fixtureRoot, 'common', 'temp', 'fallow-rush-base');
const jsonFileOut = path.join(fixtureRoot, 'common', 'temp', 'fallow-rush-json-file');
const subfolder = path.join(fixtureRoot, 'projects', 'lib-a');
const goldenFile = path.join(testbedRoot, 'golden', 'fallow-monorepo.json');

/** Rush's own failure line for a shell command; a plugin command must not print it. */
const SHELL_FAILURE = 'The script failed with exit code';

function rushFrom(cwd: string, args: string[], env: Record<string, string> = {}): RunResult {
  return run(rushBin, args, cwd, env);
}

function normalizedRollup(file: string): Record<string, unknown> {
  const rollup = readJson(file);
  delete rollup.generatedAt;
  rollup.gitSha = '<sha>';
  return rollup;
}

let scratch: string;
beforeAll(() => {
  scratch = realTmpDir('fallow-plugin-testbed-');
  fs.rmSync(reportDir, { recursive: true, force: true });
  fs.rmSync(subfolderOut, { recursive: true, force: true });
  fs.rmSync(baseOut, { recursive: true, force: true });
  fs.rmSync(jsonFileOut, { recursive: true, force: true });
  expectOk(rush(['update-autoinstaller', '--name', 'rush-plugins']), 'rush update-autoinstaller');
  expectOk(rushUpdate(), 'rush update');
}, 600_000);

afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.rmSync(reportDir, { recursive: true, force: true });
  fs.rmSync(subfolderOut, { recursive: true, force: true });
  fs.rmSync(baseOut, { recursive: true, force: true });
  fs.rmSync(jsonFileOut, { recursive: true, force: true });
});

describe('rush fallow-report through the globalPlugin API', () => {
  it('passes a parameter value to the plugin unchanged', () => {
    const result = rush(['fallow-report', '--pass-timeout', AWKWARD]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`fallow-rush: invalid --pass-timeout "${AWKWARD}"`);
  });

  it('exit 0: a full scan matches the committed golden rollup', () => {
    const result = rush(['fallow-report']);
    expectOk(result, 'rush fallow-report');
    // The Rush under test, as its banner names it (TESTBED_RUSH_VERSION pins it).
    expect(stripVTControlCharacters(result.stdout)).toContain(
      `Rush Multi-Project Build Tool ${fixtureRushVersion()} `,
    );
    expect(normalizedRollup(path.join(reportDir, 'monorepo.json'))).toEqual(readJson(goldenFile));
  });

  it('exit 1: a symlinked default report directory refuses before writing', () => {
    const target = path.join(scratch, 'link-target');
    fs.mkdirSync(target);
    fs.rmSync(reportDir, { recursive: true, force: true });
    fs.symlinkSync(target, reportDir, 'dir');
    try {
      const result = rush(['fallow-report']);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('refusing default report path: symlink component');
      expect(`${result.stdout}${result.stderr}`).not.toContain(SHELL_FAILURE);
      expect(fs.readdirSync(target)).toEqual([]);
    } finally {
      fs.unlinkSync(reportDir);
    }
  });

  it('exit 2: a usage error and a --changed-since ref Fallow cannot apply', () => {
    const usage = rush(['fallow-report', '--concurrency', '0']);
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain('invalid concurrency "0"');

    const ref = rush([
      'fallow-report',
      '--changed-since',
      'testbed-no-such-ref',
      '--out',
      subfolderOut,
    ]);
    expect(ref.status).toBe(2);
    expect(ref.stderr).toContain('FALLOW_RUSH_REF_NOT_APPLIED');
    expect(fs.existsSync(path.join(subfolderOut, 'monorepo.json'))).toBe(false);
    for (const result of [usage, ref]) {
      expect(`${result.stdout}${result.stderr}`).not.toContain(SHELL_FAILURE);
    }
  });

  it('exit 3: --fail-on-findings with the planted findings', () => {
    const result = rush(['fallow-report', '--fail-on-findings']);
    expect(result.status).toBe(3);
    expect(`${result.stdout}${result.stderr}`).not.toContain(SHELL_FAILURE);
  });

  it("with --json-file and Rush's banner on stdout, the file holds the rollup", () => {
    const file = path.join(scratch, 'json-file-result.json');
    const args = ['fallow-report', '--fail-on-findings', '--out', jsonFileOut, '--json-file', file];
    const result = rush(args);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(3);
    expect(stripVTControlCharacters(result.stdout)).toContain('Rush Multi-Project Build Tool');
    expect(result.stdout).toContain(`Result: ${file}\n`);
    const envelope = readJson<{ status: string; exitCode: number; data: unknown }>(file);
    expect(envelope).toMatchObject({ status: 'failure', exitCode: 3 });
    expect(envelope.data).toEqual(readJson(path.join(jsonFileOut, 'monorepo.json')));

    const before = fs.readFileSync(file);
    const again = rush(args);
    expect(again.status).toBe(2);
    expect(again.stderr).toContain(`--json-file ${file} already exists`);
    expect(`${again.stdout}${again.stderr}`).not.toContain(SHELL_FAILURE);
    expect(
      fs.readFileSync(file).equals(before),
      'the refused run left the file byte-identical',
    ).toBe(true);
  });

  it('a run from a project folder writes the same report to the same place', () => {
    fs.rmSync(reportDir, { recursive: true, force: true });
    const result = rushFrom(subfolder, ['fallow-report']);
    expectOk(result, 'rush fallow-report (from projects/lib-a)');
    expect(result.stdout).toContain(`reports: ${reportDir}\n`);
    expect(normalizedRollup(path.join(reportDir, 'monorepo.json'))).toEqual(readJson(goldenFile));
    expect(fs.existsSync(path.join(subfolder, 'common'))).toBe(false);

    // A relative --out resolves from the repository root, as documented.
    const relative = rushFrom(subfolder, [
      'fallow-report',
      '--out',
      path.relative(fixtureRoot, subfolderOut),
    ]);
    expectOk(relative, 'rush fallow-report --out <relative> (from projects/lib-a)');
    expect(normalizedRollup(path.join(subfolderOut, 'monorepo.json'))).toEqual(
      readJson(goldenFile),
    );
  });
});

interface BaseRollup {
  base: { ref: string; mergeBase: string } | null;
  monorepo: {
    totalFindings: number;
    accounting: { rootPass: { inherited: number }; projectPasses: { inherited: number } };
  };
  projects: Array<{ project: string; findings: Array<{ type: string; detail: string }> }>;
}

/**
 * Runs `rush fallow-report --base HEAD --fail-on-findings` with `file`
 * (fixture-relative) edited in the working tree, then restores it. The
 * working tree is the change: the fixture lives inside the outer repository,
 * so its commits are not the testbed's to make.
 */
function gateWithEdit(file: string, appended: string): { result: RunResult; rollup?: BaseRollup } {
  const target = path.join(fixtureRoot, file);
  const original = fs.readFileSync(target, 'utf8');
  fs.rmSync(baseOut, { recursive: true, force: true });
  fs.writeFileSync(target, `${original}${appended}`);
  try {
    const result = rush([
      'fallow-report',
      '--base',
      'HEAD',
      '--fail-on-findings',
      '--out',
      baseOut,
    ]);
    const report = path.join(baseOut, 'monorepo.json');
    return { result, rollup: fs.existsSync(report) ? readJson<BaseRollup>(report) : undefined };
  } finally {
    fs.writeFileSync(target, original);
  }
}

const findingsOf = (rollup: BaseRollup | undefined): string[] =>
  (rollup?.projects ?? []).flatMap((p) =>
    p.findings.map((f) => `${p.project} ${f.type} ${f.detail}`),
  );

describe('rush fallow-report --base: the introduced-only gate', () => {
  it('positive control: a dead export the change adds fails the gate, and only it is reported', () => {
    const { result, rollup } = gateWithEdit(
      'projects/lib-a/src/index.js',
      '\nexport function plantedSinceBase() {\n  return 0;\n}\n',
    );
    expect(result.status, result.stderr).toBe(3);
    expect(`${result.stdout}${result.stderr}`).not.toContain(SHELL_FAILURE);
    expect(result.stdout).toContain('1 introduced attributed finding');
    expect(rollup?.base?.ref).toBe('HEAD');
    expect(findingsOf(rollup)).toEqual([
      expect.stringMatching(/^lib-a unused-export .*plantedSinceBase/),
    ]);
    // The planted findings the golden full scan holds are not reported.
    expect(readJson<BaseRollup>(goldenFile).monorepo.totalFindings).toBeGreaterThan(1);
  });

  it('negative control: touching the file with an old dead export passes the gate', () => {
    const { result, rollup } = gateWithEdit('projects/lib-b/src/index.js', '// touched\n');
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(findingsOf(rollup)).toEqual([]);
    // Not vacuous: deadHelper was in the changed file, seen and counted.
    expect(rollup?.monorepo.accounting.rootPass.inherited).toBeGreaterThanOrEqual(1);
    expect(result.stdout).toMatch(/inherited from the merge base, not reported: [1-9]/);
  });

  it('exit 2: a --base ref git cannot resolve writes no report', () => {
    fs.rmSync(baseOut, { recursive: true, force: true });
    const result = rush([
      'fallow-report',
      '--base',
      'testbed-no-such-ref',
      '--fail-on-findings',
      '--out',
      baseOut,
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('FALLOW_RUSH_REF_NOT_APPLIED');
    expect(result.stderr).toContain('--base "testbed-no-such-ref"');
    expect(fs.existsSync(path.join(baseOut, 'monorepo.json'))).toBe(false);
    expect(`${result.stdout}${result.stderr}`).not.toContain(SHELL_FAILURE);
  });
});

interface ProjectInfo {
  files: string[];
}

/**
 * Asks Fallow's MCP server, started by `command`, for `project_info`, which
 * lists files relative to the folder the server analyzes (its working
 * directory). Lines before the first JSON-RPC message are skipped: Rush
 * prints its banner on stdout before the plugin runs.
 */
function projectInfo(command: string, args: string[], cwd: string): Promise<ProjectInfo> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd });
    let buffer = '';
    let speaking = false;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP exchange timed out; stdout so far: ${buffer.slice(0, 400)}`));
    }, 90_000);
    const send = (message: unknown): void => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message: { id?: number; result?: { content?: Array<{ text: string }> } };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          if (speaking) {
            clearTimeout(timer);
            child.kill();
            reject(new Error(`non-JSON on MCP stdout after the handshake: ${line.slice(0, 200)}`));
            return;
          }
          continue;
        }
        speaking = true;
        if (message.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'project', arguments: { kind: 'info', sections: ['files'] } },
          });
        } else if (message.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve(JSON.parse(message.result?.content?.[0]?.text ?? '{}') as ProjectInfo);
        }
      }
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'rush-testbed', version: '0.0.0' },
      },
    });
  });
}

describe('rush fallow-mcp through the globalPlugin API', () => {
  it('serves the repository root from a project folder', async () => {
    const viaRush = await projectInfo(rushBin, ['fallow-mcp'], subfolder);
    expect(viaRush.files).toContain('projects/lib-b/src/index.js');
    expect(viaRush.files).toContain('projects/web-app/src/index.js');

    // Control: the bin started in the same folder analyzes only that folder,
    // so the listing above depends on where the server starts.
    const viaBin = await projectInfo(fallowRushBin, ['mcp'], subfolder);
    expect(viaBin.files).not.toContain('projects/lib-b/src/index.js');
  }, 200_000);
});

describe('plugin loading', () => {
  /** Runs rush with a recorder that lists every module file each Node process loads. */
  function recordLoads(args: string[]): { result: RunResult; loaded: string[] } {
    const dir = fs.mkdtempSync(path.join(scratch, 'loads-'));
    const recorder = path.join(dir, 'recorder.cjs');
    const records = path.join(dir, 'records');
    fs.mkdirSync(records);
    fs.writeFileSync(
      recorder,
      `const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const seen = new Set();
const load = Module._load;
Module._load = function (request, parent, isMain) {
  try {
    seen.add(Module._resolveFilename(request, parent, isMain));
  } catch {}
  return load.apply(this, arguments);
};
if (typeof Module.registerHooks === 'function') {
  Module.registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      seen.add(resolved.url);
      return resolved;
    },
  });
}
process.on('exit', () => {
  fs.writeFileSync(path.join(${JSON.stringify(records)}, process.pid + '.json'), JSON.stringify([...seen]));
});
`,
    );
    const nodeOptions = [process.env.NODE_OPTIONS, `--require ${recorder}`].filter(Boolean);
    const result = rush(args, { NODE_OPTIONS: nodeOptions.join(' ') });
    const loaded = fs
      .readdirSync(records)
      .flatMap((file) => readJson<string[]>(path.join(records, file)))
      .map((entry) => (entry.startsWith('file://') ? new URL(entry).pathname : entry));
    return { result, loaded };
  }

  const fromPackage = (loaded: string[]): string[] => {
    const roots = [installedPackage, fs.realpathSync(installedPackage)].map(
      (root) => `${root}${path.sep}`,
    );
    return loaded.filter((file) => roots.some((root) => file.startsWith(root)));
  };

  it('rush list loads no file from the installed plugin package', () => {
    const { result, loaded } = recordLoads(['list']);
    expectOk(result, 'rush list');
    expect(result.stdout).toContain('lib-a');
    expect(loaded.length).toBeGreaterThan(0);
    expect(fromPackage(loaded)).toEqual([]);
  });

  it('control: rush fallow-report loads the plugin entry point', () => {
    const { result, loaded } = recordLoads(['fallow-report', '--concurrency', '0']);
    expect(result.status).toBe(2);
    expect(fromPackage(loaded)).toContain(
      path.join(fs.realpathSync(installedPackage), 'dist', 'plugin.cjs'),
    );
  });
});

describe('afterwards', () => {
  it('leaves the repo clean (§0 no-mutation rule)', () => {
    expect(gitStatusTestbed()).toEqual([]);
  });
});
