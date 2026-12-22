import { bench, describe } from 'vitest';
import { parseRawDiffCandidates } from './git.js';
import { compileGlobs } from './glob.js';
import { readOptions } from './options.js';
import { runHookPipeline, type ModuleLoader } from './run.js';
import {
  ExitCode,
  type ChildRunner,
  type PluginOptions,
  type ProcessResult,
  type ProcessRunner,
  type SiblingPluginDispatcher,
} from './types.js';

// Speed of `@butshouldwe/rush-hook-runner-plugin`'s in-process orchestration on a large monorepo
// git-hook workload: 2,000 changed files, 250 staged files, and multi-stage sequential + parallel
// pre-commit and pre-push pipelines. External git/child spawns are answered from memory so
// CodSpeed simulation measures deterministic in-process instructions.

const CHANGED_COUNT = 2_000;
const STAGED_COUNT = 250;

const stagedList = Array.from({ length: STAGED_COUNT }, (_, i) =>
  i % 25 === 0
    ? `packages/pkg-${i % 400}/package.json`
    : `packages/pkg-${i % 400}/src/feature-${i % 9}/staged-${i}.tsx`,
);
const changedList = Array.from({ length: CHANGED_COUNT }, (_, i) =>
  i % 40 === 0
    ? `packages/pkg-${i % 400}/config/quality.json`
    : `packages/pkg-${i % 400}/src/module-${i % 11}/changed-${i}.ts`,
);

const OID_A = 'a'.repeat(40);
const OID_B = 'b'.repeat(40);
const stagedNul = Buffer.from(`${stagedList.join('\0')}\0`);
const rawChangedDiff = Buffer.from(
  changedList.map((p) => `:100644 100644 ${OID_A} ${OID_B} M\0${p}\0`).join(''),
);

function ok(stdout: Buffer | string = ''): ProcessResult {
  return { status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
}

const fakeGitExec: ProcessRunner = (_bin, args) => {
  if (args[0] === 'rev-parse') return ok('true\n');
  if (args[0] === 'merge-base') return ok(`${OID_A}\n`);
  if (args.includes('--cached')) return ok(stagedNul);
  if (args.includes('diff-index')) return ok(rawChangedDiff);
  if (args[0] === 'ls-files') return ok('');
  throw new Error(`unexpected git call in bench: ${args.join(' ')}`);
};

const fakeChildRunner: ChildRunner = async (_bin, args) => ({
  status: 0,
  stdout: `checked ${args.length} args`,
  stderr: '',
  timedOut: false,
});

const fakeSiblingDispatcher: SiblingPluginDispatcher = {
  async dispatch({ commandName }) {
    return {
      exitCode: 0,
      detail: `${commandName} ok`,
      output: '',
    };
  },
};

const fakeModuleLoader: ModuleLoader = async () => (ctx) => ({
  ok: true,
  detail: `validated ${ctx.matchedStagedFiles.length + ctx.matchedChangedFiles.length} file(s)`,
});

const rawConfig = {
  baseRef: 'origin/main',
  skipEnv: 'SKIP_RUSH_HOOKS',
  hooks: {
    'pre-commit': {
      mode: 'fail-fast',
      skipEnv: 'SKIP_PRE_COMMIT',
      stages: [
        {
          id: 'palette-auto-patch',
          kind: 'command',
          whenStagedGlobs: ['common/changes/@acme/palette-config/**'],
          command: 'node',
          args: ['tools/palette-patch.mjs'],
        },
        {
          name: 'staged-gates',
          parallel: [
            {
              id: 'manifest-lint',
              kind: 'module',
              whenStagedGlobs: ['**/package.json'],
              module: './tools/manifest-lint.mjs',
              exportName: 'lintManifests',
            },
            {
              id: 'oxfmt-staged',
              kind: 'globalPlugin',
              whenStagedGlobs: ['**/*.{ts,tsx,js,mjs,cjs,json,css,md}'],
              commandName: 'oxfmt',
              parameters: { '--staged': true },
            },
            {
              id: 'token-lint',
              kind: 'command',
              whenStagedGlobs: ['packages/*/src/**/*.{ts,tsx}'],
              command: 'node',
              args: ['tools/token-lint.mjs', '--', '{matchedStagedFiles}'],
            },
          ],
        },
      ],
    },
    'pre-push': {
      mode: 'collect-all',
      stages: [
        {
          name: 'static-verifiers',
          parallel: [
            {
              id: 'change-verify',
              kind: 'command',
              whenChangedGlobs: ['packages/**', 'apps/**'],
              command: 'node',
              args: ['tools/change-verify.mjs', '--base={baseRef}'],
            },
            {
              id: 'oxfmt-changed',
              kind: 'globalPlugin',
              whenChangedGlobs: ['**/*.{ts,tsx,js,mjs,cjs,json}'],
              commandName: 'oxfmt-check',
              parameters: { '--changed': true, '--base': '{baseRef}' },
            },
            {
              id: 'config-validate',
              kind: 'globalPlugin',
              whenChangedGlobs: ['**/config/*.json', 'rigs/**'],
              commandName: 'config-validate',
              parameters: { '--json': true },
            },
            {
              id: 'quality-check',
              kind: 'module',
              whenChangedGlobs: ['**/config/quality.json'],
              module: './tools/quality-check.mjs',
            },
          ],
        },
        {
          name: 'impact-gates',
          parallel: [
            {
              id: 'impact-summary',
              kind: 'globalPlugin',
              commandName: 'impact',
              parameters: { '--base': '{baseRef}' },
            },
            {
              id: 'changed-audit',
              kind: 'command',
              whenChangedGlobs: ['packages/**/*.ts'],
              command: 'node',
              args: ['tools/audit.mjs', '--count', '{matchedChangedFiles}'],
            },
          ],
        },
      ],
    },
  },
};

const parsedOptions = readOptions(rawConfig);
if (!parsedOptions.ok) {
  throw new Error(`Invalid benchmark config: ${parsedOptions.problems.join('; ')}`);
}
const options: PluginOptions = parsedOptions.options;
const quietIo = { out: () => {}, err: () => {} };
const rushConfig = { rushJsonFolder: '/repo' };

const predicateMatcher = compileGlobs([
  '**/*.{ts,tsx,js,mjs,cjs,json}',
  '**/config/*.json',
  'common/changes/@acme/palette-config/**',
]);

// Verify collection-time invariants before registering benchmarks.
const preCommitWarm = await runHookPipeline({
  rushConfiguration: rushConfig,
  options,
  hookName: 'pre-commit',
  io: quietIo,
  exec: fakeGitExec,
  childRunner: fakeChildRunner,
  siblingDispatcher: fakeSiblingDispatcher,
  moduleLoader: fakeModuleLoader,
});
if (preCommitWarm.exitCode !== ExitCode.Ok || preCommitWarm.report?.counts.passed !== 3) {
  throw new Error('pre-commit benchmark invariant failed');
}

const prePushWarm = await runHookPipeline({
  rushConfiguration: rushConfig,
  options,
  hookName: 'pre-push',
  json: true,
  io: quietIo,
  exec: fakeGitExec,
  childRunner: fakeChildRunner,
  siblingDispatcher: fakeSiblingDispatcher,
  moduleLoader: fakeModuleLoader,
});
if (prePushWarm.exitCode !== ExitCode.Ok || prePushWarm.report?.counts.passed !== 6) {
  throw new Error('pre-push benchmark invariant failed');
}

describe('configuration & predicate evaluation', () => {
  bench('validate multi-hook declarative pipeline options (readOptions)', () => {
    const res = readOptions(rawConfig);
    if (!res.ok) throw new Error('unreachable');
  });

  bench(`parse ${CHANGED_COUNT}-entry raw diff + evaluate brace-glob predicates`, () => {
    const entries = parseRawDiffCandidates(rawChangedDiff);
    let hits = 0;
    for (let i = 0; i < entries.length; i++) {
      if (predicateMatcher(entries[i]!.path)) hits++;
    }
    if (hits === 0) throw new Error('unreachable');
  });
});

describe('single-process hook pipeline orchestration', () => {
  bench(`pre-commit pipeline (4 steps, ${STAGED_COUNT} staged files, parallel in-process group)`, async () => {
    await runHookPipeline({
      rushConfiguration: rushConfig,
      options,
      hookName: 'pre-commit',
      io: quietIo,
      exec: fakeGitExec,
      childRunner: fakeChildRunner,
      siblingDispatcher: fakeSiblingDispatcher,
      moduleLoader: fakeModuleLoader,
    });
  });

  bench(`pre-push pipeline (6 steps, ${CHANGED_COUNT} changed files, collect-all + JSON)`, async () => {
    await runHookPipeline({
      rushConfiguration: rushConfig,
      options,
      hookName: 'pre-push',
      json: true,
      io: quietIo,
      exec: fakeGitExec,
      childRunner: fakeChildRunner,
      siblingDispatcher: fakeSiblingDispatcher,
      moduleLoader: fakeModuleLoader,
    });
  });
});
