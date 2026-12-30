import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ALREADY_REPORTED_ERROR_UUID } from './alreadyReportedError.js';
import { defaultExec } from './git.js';
import { runHookPipeline } from './run.js';
import { DefaultSiblingPluginDispatcher } from './siblingPlugin.js';
import { realTmpDir } from './testing/realTmpDir.js';
import {
  ExitCode,
  type Io,
  type PluginOptions,
  type ProcessRunner,
  type ResultEnvelope,
} from './types.js';

class TestRepo {
  readonly root: string;

  constructor(root?: string) {
    this.root = root ?? realTmpDir('rush-hook-runner-repo-');
  }

  static init(): TestRepo {
    const repo = new TestRepo();
    repo.git('init', '-q', '-b', 'main');
    return repo;
  }

  git(...args: string[]): string {
    const result = spawnSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=dev@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: this.root, encoding: 'utf8' },
    );
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    }
    return result.stdout;
  }

  write(relPath: string, content: string): void {
    const full = path.join(this.root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  commitAll(message = 'commit'): void {
    this.git('add', '-A');
    this.git('commit', '-q', '--allow-empty', '-m', message);
  }
}

function captureIo(): Io & { outLines: string[]; errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    out: (line) => outLines.push(line),
    err: (line) => errLines.push(line),
  };
}

/**
 * Installs a synthetic sibling Rush `globalPlugin` into the repository's autoinstaller
 * layout (`common/config/rush/rush-plugins.json` + `common/autoinstallers/rush-plugins/node_modules/...`)
 * to prove real on-disk discovery and in-process invocation inside the same Node PID.
 */
function installSyntheticSiblingPlugin(repo: TestRepo): void {
  repo.write(
    'common/config/rush/rush-plugins.json',
    JSON.stringify(
      {
        plugins: [
          {
            packageName: '@scope/sample-format-plugin',
            pluginName: 'sample-format-plugin',
            autoinstallerName: 'rush-plugins',
          },
        ],
      },
      null,
      2,
    ),
  );
  repo.write(
    'common/config/rush-plugins/sample-format-plugin.json',
    '// JSONC plugin options\n{\n  "strict": true,\n}\n',
  );
  const pkgRoot = 'common/autoinstallers/rush-plugins/node_modules/@scope/sample-format-plugin';
  repo.write(
    `${pkgRoot}/rush-plugin-manifest.json`,
    JSON.stringify(
      {
        plugins: [
          {
            pluginName: 'sample-format-plugin',
            entryPoint: './dist/plugin.cjs',
            associatedCommands: ['sample-check', 'sample-fail'],
            commandLineJsonFilePath: './command-line.json',
          },
        ],
      },
      null,
      2,
    ),
  );
  repo.write(
    `${pkgRoot}/command-line.json`,
    JSON.stringify(
      {
        commands: [
          { commandKind: 'globalPlugin', name: 'sample-check', summary: 'check' },
          { commandKind: 'globalPlugin', name: 'sample-fail', summary: 'fail' },
        ],
        parameters: [
          {
            parameterKind: 'flag',
            longName: '--staged',
            associatedCommands: ['sample-check', 'sample-fail'],
          },
          {
            parameterKind: 'stringList',
            longName: '--target',
            associatedCommands: ['sample-check'],
          },
        ],
      },
      null,
      2,
    ),
  );
  repo.write(
    `${pkgRoot}/dist/plugin.cjs`,
    `
const fs = require('node:fs');
const path = require('node:path');

class AlreadyReported extends Error {}
Object.defineProperty(AlreadyReported.prototype, Symbol.for('TypeUuid.classPrototypeUuid'), {
  value: '${ALREADY_REPORTED_ERROR_UUID}',
});

class SampleFormatPlugin {
  constructor(options) {
    this.options = options;
  }
  apply(session, rushConfiguration) {
    session.hooks.runGlobalCustomCommand.for('sample-check').tapPromise('sample-format-plugin', async (command) => {
      command.setHandled();
      const { terminal } = session.getLogger('sample-format-plugin');
      const argv = [];
      command.getCustomParametersByLongName('--staged').appendToArgList(argv);
      command.getCustomParametersByLongName('--target').appendToArgList(argv);
      const record = {
        pid: process.pid,
        options: this.options,
        stagedVal: command.getCustomParametersByLongName('--staged').value,
        targets: command.getCustomParametersByLongName('--target').values,
        argv,
      };
      fs.writeFileSync(path.join(rushConfiguration.rushJsonFolder, 'sibling-plugin-ran.json'), JSON.stringify(record));
      terminal.writeLine('sample-check ok (' + record.targets.length + ' target(s))');
    });

    session.hooks.runGlobalCustomCommand.for('sample-fail').tapPromise('sample-format-plugin', async (command) => {
      command.setHandled();
      const { terminal } = session.getLogger('sample-format-plugin');
      terminal.writeErrorLine('sample-fail found 2 unformatted files');
      process.exitCode = 3;
      throw new AlreadyReported();
    });
  }
}

module.exports = SampleFormatPlugin;
`,
  );
}

describe('runHookPipeline end-to-end orchestration', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('uses each sibling command parameter set regardless of dispatch order', async () => {
    const repo = TestRepo.init();
    dirs.push(repo.root);
    installSyntheticSiblingPlugin(repo);
    const check = { commandName: 'sample-check', parameters: { '--target': ['ui'] } };
    const fail = { commandName: 'sample-fail', parameters: { '--staged': true } };
    for (const first of [check, fail]) {
      const dispatcher = new DefaultSiblingPluginDispatcher({ rushJsonFolder: repo.root });
      await dispatcher.dispatch(first);
      await expect(dispatcher.dispatch(check)).resolves.toMatchObject({ exitCode: 0 });
      await expect(dispatcher.dispatch({ ...fail, parameters: check.parameters })).rejects.toThrow(
        'does not declare parameter "--target"',
      );
    }
  });

  it('queries git staged files once across steps and executes globalPlugin, module, and command steps in one process', async () => {
    const repo = TestRepo.init();
    dirs.push(repo.root);
    installSyntheticSiblingPlugin(repo);

    repo.write(
      'tools/manifest-check.mjs',
      `
import fs from 'node:fs';
import path from 'node:path';
export async function checkManifests(ctx) {
  fs.writeFileSync(
    path.join(ctx.repoRoot, 'module-step-ran.json'),
    JSON.stringify({ pid: process.pid, matched: ctx.matchedStagedFiles, opt: ctx.options }),
  );
  return { ok: true, detail: 'checked ' + ctx.matchedStagedFiles.length + ' manifest(s)' };
}
`,
    );
    repo.write(
      'tools/echo-files.mjs',
      `
import fs from 'node:fs';
fs.writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));
`,
    );
    repo.write('packages/ui/package.json', '{"name":"@scope/ui"}\n');
    repo.write('packages/ui/src/file with spaces.ts', 'export const x = 1;\n');
    repo.commitAll('base');

    // Stage edits to package.json and a TypeScript file with spaces in its name (no palette-config changes!).
    repo.write('packages/ui/package.json', '{"name":"@scope/ui","version":"1.0.0"}\n');
    repo.write('packages/ui/src/file with spaces.ts', 'export const x = 2;\n');
    repo.git('add', 'packages/ui/package.json', 'packages/ui/src/file with spaces.ts');

    const gitCalls: string[][] = [];
    const countingExec: ProcessRunner = (bin, args, opts) => {
      if (bin === 'git') gitCalls.push([...args]);
      return defaultExec(bin, args, opts);
    };

    const cmdOutFile = path.join(repo.root, 'cmd-args.json');
    const options: PluginOptions = {
      hooks: {
        'pre-commit': {
          mode: 'fail-fast',
          stages: [
            {
              id: 'palette-auto-patch',
              kind: 'command',
              whenStagedGlobs: ['common/changes/@acme/palette-config/**'],
              command: process.execPath,
              args: ['-e', 'process.exit(99)'],
            },
            {
              name: 'in-process-gates',
              parallel: [
                {
                  id: 'manifest-lint',
                  kind: 'module',
                  whenStagedGlobs: ['**/package.json'],
                  module: './tools/manifest-check.mjs',
                  exportName: 'checkManifests',
                  options: { forbidPrepare: true },
                },
                {
                  id: 'sibling-format-check',
                  kind: 'globalPlugin',
                  whenStagedGlobs: ['**/*.{ts,tsx}'],
                  commandName: 'sample-check',
                  parameters: {
                    '--staged': true,
                    '--target': ['{matchedStagedFiles}'],
                  },
                },
                {
                  id: 'command-with-files',
                  kind: 'command',
                  whenStagedGlobs: ['**/*.ts'],
                  command: process.execPath,
                  args: ['tools/echo-files.mjs', cmdOutFile, '{stagedFiles}'],
                },
              ],
            },
          ],
        },
      },
    };

    const outDir = realTmpDir('rush-hook-runner-out-');
    dirs.push(outDir);
    const jsonFile = path.join(outDir, 'pre-commit.json');

    const io = captureIo();
    const outcome = await runHookPipeline({
      rushConfiguration: { rushJsonFolder: repo.root },
      options,
      hookName: 'pre-commit',
      jsonFile,
      invokedFolder: outDir,
      io,
      exec: countingExec,
    });

    expect(outcome.exitCode).toBe(ExitCode.Ok);
    expect(outcome.report?.counts).toEqual({
      total: 4,
      passed: 3,
      failed: 0,
      skipped: 1,
      cancelled: 0,
      dryRun: 0,
    });

    // Only ONE `git diff --cached` call across all 4 steps!
    const stagedDiffCalls = gitCalls.filter((args) => args.includes('--cached'));
    expect(stagedDiffCalls).toHaveLength(1);
    expect(outcome.report?.git.queriedChanged).toBe(false);

    // Both sibling globalPlugin AND module handler executed in THIS exact Node PID!
    const siblingRecord = JSON.parse(
      fs.readFileSync(path.join(repo.root, 'sibling-plugin-ran.json'), 'utf8'),
    ) as {
      pid: number;
      options: { strict: boolean };
      stagedVal: boolean;
      targets: string[];
      argv: string[];
    };
    expect(siblingRecord.pid).toBe(process.pid);
    expect(siblingRecord.options).toEqual({ strict: true });
    expect(siblingRecord.stagedVal).toBe(true);
    expect(siblingRecord.targets).toEqual(['packages/ui/src/file with spaces.ts']);
    expect(siblingRecord.argv).toEqual([
      '--staged',
      '--target',
      'packages/ui/src/file with spaces.ts',
    ]);

    const moduleRecord = JSON.parse(
      fs.readFileSync(path.join(repo.root, 'module-step-ran.json'), 'utf8'),
    ) as { pid: number; matched: string[]; opt: { forbidPrepare: boolean } };
    expect(moduleRecord.pid).toBe(process.pid);
    expect(moduleRecord.matched).toEqual(['packages/ui/package.json']);
    expect(moduleRecord.opt).toEqual({ forbidPrepare: true });

    // `{stagedFiles}` spliced filenames with spaces intact without a shell!
    const echoedArgs = JSON.parse(fs.readFileSync(cmdOutFile, 'utf8')) as string[];
    expect(echoedArgs).toEqual(['packages/ui/package.json', 'packages/ui/src/file with spaces.ts']);

    const envelope = JSON.parse(fs.readFileSync(jsonFile, 'utf8')) as ResultEnvelope;
    expect(envelope.status).toBe('success');
    expect(envelope.exitCode).toBe(0);
    expect(envelope.data?.steps.map((s) => [s.id, s.status])).toEqual([
      ['palette-auto-patch', 'skipped'],
      ['manifest-lint', 'passed'],
      ['sibling-format-check', 'passed'],
      ['command-with-files', 'passed'],
    ]);
  });

  it('distinguishes fail-fast vs collect-all modes, supports skipEnv & --dry-run, and bounds timed-out commands', async () => {
    const repo = TestRepo.init();
    dirs.push(repo.root);
    installSyntheticSiblingPlugin(repo);
    repo.write('src/a.ts', 'export const a = 1;\n');
    repo.commitAll('init');
    repo.write('src/a.ts', 'export const a = 2;\n');

    const options: PluginOptions = {
      baseRef: 'HEAD',
      hooks: {
        'pre-push': {
          mode: 'fail-fast',
          skipEnv: 'SKIP_PRE_PUSH',
          stages: [
            {
              id: 'env-skipped-step',
              kind: 'command',
              skipEnv: 'SKIP_LINT',
              command: process.execPath,
              args: ['-e', 'process.exit(1)'],
            },
            {
              id: 'failing-plugin-step',
              kind: 'globalPlugin',
              whenChangedGlobs: ['**/*.ts'],
              commandName: 'sample-fail',
              parameters: { '--staged': true },
            },
            {
              id: 'later-step',
              kind: 'command',
              command: process.execPath,
              args: ['-e', 'process.exit(1)'],
            },
          ],
        },
        'timeout-check': {
          stages: [
            {
              id: 'hang',
              kind: 'command',
              command: process.execPath,
              args: ['-e', 'setInterval(() => {}, 1000)'],
              timeoutMs: 120,
            },
          ],
        },
      },
    };

    // 1. Fail-fast cancels `later-step` after `failing-plugin-step` throws AlreadyReportedError (exit 3).
    const ffIo = captureIo();
    const ff = await runHookPipeline({
      rushConfiguration: { rushJsonFolder: repo.root },
      options,
      hookName: 'pre-push',
      env: { SKIP_LINT: '1' },
      io: ffIo,
    });
    expect(ff.exitCode).toBe(ExitCode.StepFailed);
    expect(ff.report?.steps.map((s) => ({ id: s.id, status: s.status, code: s.exitCode }))).toEqual(
      [
        { id: 'env-skipped-step', status: 'skipped', code: 0 },
        { id: 'failing-plugin-step', status: 'failed', code: 3 },
        { id: 'later-step', status: 'cancelled', code: 0 },
      ],
    );

    // 2. Collect-all runs `later-step` as well and reports both failures.
    const caIo = captureIo();
    const ca = await runHookPipeline({
      rushConfiguration: { rushJsonFolder: repo.root },
      options,
      hookName: 'pre-push',
      mode: 'collect-all',
      env: { SKIP_LINT: '1' },
      io: caIo,
    });
    expect(ca.exitCode).toBe(ExitCode.StepFailed);
    expect(ca.report?.counts.failed).toBe(2);
    expect(ca.report?.steps[2]?.status).toBe('failed');

    // 3. Whole-hook skipEnv skips all stages with exit 0.
    const skipIo = captureIo();
    const skipped = await runHookPipeline({
      rushConfiguration: { rushJsonFolder: repo.root },
      options,
      hookName: 'pre-push',
      env: { SKIP_PRE_PUSH: 'true' },
      io: skipIo,
    });
    expect(skipped.exitCode).toBe(ExitCode.Ok);
    expect(skipped.report?.skippedByEnv).toBe('SKIP_PRE_PUSH');
    expect(skipped.report?.counts.skipped).toBe(3);

    // 4. --dry-run evaluates predicates without executing steps.
    const dryIo = captureIo();
    const dry = await runHookPipeline({
      rushConfiguration: { rushJsonFolder: repo.root },
      options,
      hookName: 'pre-push',
      dryRun: true,
      env: { SKIP_LINT: '1' },
      io: dryIo,
    });
    expect(dry.exitCode).toBe(ExitCode.Ok);
    expect(dry.report?.steps.map((s) => s.status)).toEqual(['skipped', 'dry-run', 'dry-run']);

    // 5. Bounded timeout terminates hung child processes cleanly.
    const toIo = captureIo();
    const timedOut = await runHookPipeline({
      rushConfiguration: { rushJsonFolder: repo.root },
      options,
      hookName: 'timeout-check',
      io: toIo,
    });
    expect(timedOut.exitCode).toBe(ExitCode.StepFailed);
    expect(timedOut.report?.steps[0]?.timedOut).toBe(true);
    expect(timedOut.report?.steps[0]?.exitCode).toBe(124);
  });

  it('re-queries staged files when an auto-patching step sets refreshGitAfter: true', async () => {
    const repo = TestRepo.init();
    dirs.push(repo.root);
    repo.write('common/changes/trigger.json', '{"change":1}\n');
    repo.commitAll('init');

    repo.write('common/changes/trigger.json', '{"change":2}\n');
    repo.git('add', 'common/changes/trigger.json');

    repo.write(
      'tools/stage-generated.mjs',
      `
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
export default function generate(ctx) {
  const target = path.join(ctx.repoRoot, 'packages/api/package.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '{"name":"@scope/api"}\\n');
  spawnSync('git', ['add', 'packages/api/package.json'], { cwd: ctx.repoRoot });
}
`,
    );

    let downstreamMatched: readonly string[] = [];
    const options: PluginOptions = {
      hooks: {
        'pre-commit': {
          stages: [
            {
              id: 'auto-stage',
              kind: 'module',
              whenStagedGlobs: ['common/changes/**'],
              module: './tools/stage-generated.mjs',
              refreshGitAfter: true,
            },
            {
              id: 'downstream-manifest-check',
              kind: 'module',
              whenStagedGlobs: ['**/package.json'],
              module: './tools/check.mjs',
            },
          ],
        },
      },
    };

    const io = captureIo();
    const outcome = await runHookPipeline({
      rushConfiguration: { rushJsonFolder: repo.root },
      options,
      hookName: 'pre-commit',
      io,
      moduleLoader: async (resolvedPath) => {
        if (resolvedPath.endsWith('check.mjs')) {
          return (ctx) => {
            downstreamMatched = ctx.matchedStagedFiles;
          };
        }
        const mod = (await import(resolvedPath)) as { default: (ctx: unknown) => void };
        return mod.default;
      },
    });

    expect(outcome.exitCode).toBe(ExitCode.Ok);
    expect(downstreamMatched).toEqual(['packages/api/package.json']);
  });

  it('no shipped source file spawns a shell or calls execSync', () => {
    const src = path.dirname(fileURLToPath(import.meta.url));
    const offenders = fs
      .readdirSync(src)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .filter((name) =>
        /\bshell\s*:|\bexecSync\b/.test(fs.readFileSync(path.join(src, name), 'utf8')),
      );
    expect(offenders).toEqual([]);
  });
});
