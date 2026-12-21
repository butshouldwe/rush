import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  runOperationPriorityCommand,
  type ExplainReport,
  type ValidateReport,
  type WorkspaceConfigurationLike,
} from './cli.js';
import type { ResultEnvelope } from './jsonFile.js';
import { readOptions, type OperationPriorityOptions } from './options.js';
import { realTmpDir } from './testing/realTmpDir.js';

function captureIo() {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    io: {
      out: (line: string) => outLines.push(line),
      err: (line: string) => errLines.push(line),
    },
  };
}

interface FixtureSpec {
  readonly rushVersion?: string;
  readonly projects: ReadonlyArray<{
    readonly name: string;
    readonly scripts?: Record<string, string>;
    readonly deps?: readonly string[];
  }>;
}

function writeWorkspaceFixture(root: string, spec: FixtureSpec): WorkspaceConfigurationLike {
  const rushConfigDir = path.join(root, 'common', 'config', 'rush');
  fs.mkdirSync(rushConfigDir, { recursive: true });
  const commandLine = {
    phases: [
      {
        name: '_phase:build',
        dependencies: { upstream: ['_phase:build'] },
      },
      {
        name: '_phase:test',
        dependencies: { self: ['_phase:build'], upstream: ['_phase:build'] },
      },
      {
        name: '_phase:lint',
      },
    ],
    commands: [
      { commandKind: 'phased', name: 'build', phases: ['_phase:build'] },
      { commandKind: 'phased', name: 'test', phases: ['_phase:build', '_phase:test'] },
      {
        commandKind: 'phased',
        name: 'verify',
        phases: ['_phase:build', '_phase:test', '_phase:lint'],
      },
    ],
  };
  fs.writeFileSync(
    path.join(rushConfigDir, 'command-line.json'),
    `// JSONC comment allowed\n${JSON.stringify(commandLine, null, 2)}\n`,
  );

  const rushProjects = [];
  for (const proj of spec.projects) {
    const relFolder = `packages/${proj.name.replace('@scope/', '')}`;
    const fullFolder = path.join(root, relFolder);
    fs.mkdirSync(fullFolder, { recursive: true });
    const dependencies: Record<string, string> = {};
    for (const dep of proj.deps ?? []) dependencies[dep] = 'workspace:*';
    fs.writeFileSync(
      path.join(fullFolder, 'package.json'),
      `${JSON.stringify(
        {
          name: proj.name,
          version: '1.0.0',
          scripts: proj.scripts ?? {},
          dependencies,
        },
        null,
        2,
      )}\n`,
    );
    rushProjects.push({ packageName: proj.name, projectFolder: relFolder });
  }

  const rushVersion = spec.rushVersion ?? '5.181.0';
  fs.writeFileSync(
    path.join(root, 'rush.json'),
    `${JSON.stringify({ rushVersion, projects: rushProjects }, null, 2)}\n`,
  );

  return {
    rushJsonFolder: root,
    commonRushConfigFolder: rushConfigDir,
    rushConfigurationJson: { rushVersion },
  };
}

describe('rush operation-priority CLI', () => {
  const scratchDirs: string[] = [];
  const makeTmp = () => {
    const dir = realTmpDir('rush-op-priority-cli-');
    scratchDirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of scratchDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const DEFAULT_PROJECTS: FixtureSpec['projects'] = [
    {
      name: '@scope/core',
      scripts: { '_phase:build': 'tsc', '_phase:test': 'vitest', '_phase:lint': 'oxlint' },
    },
    {
      name: '@scope/ui-kit',
      deps: ['@scope/core'],
      scripts: { '_phase:build': 'tsc', '_phase:test': 'vitest', '_phase:lint': 'oxlint' },
    },
    {
      name: 'app-web',
      deps: ['@scope/ui-kit'],
      scripts: { '_phase:build': 'vite build', '_phase:test': 'vitest', '_phase:lint': 'oxlint' },
    },
    {
      name: 'docs-only',
      scripts: { '_phase:build': '' }, // empty no-op script
    },
  ];

  describe('argument validation & mode selection', () => {
    it('refuses a bare invocation with no mode flag (exit 2)', () => {
      const root = makeTmp();
      const rushConfiguration = writeWorkspaceFixture(root, { projects: DEFAULT_PROJECTS });
      const { io, errLines } = captureIo();
      const code = runOperationPriorityCommand({
        validate: false,
        explain: false,
        json: false,
        rawOptions: {},
        rushConfiguration,
        invokedFolder: root,
        io,
      });
      expect(code).toBe(2);
      expect(errLines.join('\n')).toContain(
        'pass one mode: --validate, --from-telemetry <dir>, or --explain',
      );
    });

    it('refuses mutually exclusive mode combinations (exit 2)', () => {
      const root = makeTmp();
      const rushConfiguration = writeWorkspaceFixture(root, { projects: DEFAULT_PROJECTS });
      const { io, errLines } = captureIo();
      const code = runOperationPriorityCommand({
        validate: true,
        explain: true,
        json: false,
        rawOptions: {},
        rushConfiguration,
        invokedFolder: root,
        io,
      });
      expect(code).toBe(2);
      expect(errLines.join('\n')).toContain('mutually exclusive');
    });

    it.each([
      [{ minSeconds: '0' }, '--min-seconds requires a positive whole number'],
      [{ parallelism: 'abc' }, '--parallelism requires a positive whole number'],
      [{ top: '-3' }, '--top requires a positive whole number'],
    ])('refuses invalid numeric flag %j (exit 2)', (extra, expected) => {
      const root = makeTmp();
      const rushConfiguration = writeWorkspaceFixture(root, { projects: DEFAULT_PROJECTS });
      const { io, errLines } = captureIo();
      const code = runOperationPriorityCommand({
        validate: false,
        explain: true,
        json: false,
        rawOptions: { supportedRushVersions: ['5.181.0'] },
        rushConfiguration,
        invokedFolder: root,
        io,
        ...extra,
      });
      expect(code).toBe(2);
      expect(errLines.join('\n')).toContain(expected);
    });
  });

  describe('--validate', () => {
    it('passes (exit 0) when all configured phases, packages, and scripts exist', () => {
      const root = makeTmp();
      const rushConfiguration = writeWorkspaceFixture(root, { projects: DEFAULT_PROJECTS });
      const options: OperationPriorityOptions = {
        supportedRushVersions: ['5.181.0'],
        minParallelism: { '_phase:test': 6 },
        priorities: {
          '_phase:build': { '@scope/ui-kit': 35 },
          '_phase:test': { 'app-web': 180, '@scope/ui-kit': 120 },
        },
        slotWeights: {
          '_phase:test': { 'app-web': 3, '@scope/ui-kit': 2 },
        },
      };
      const { io, outLines, errLines } = captureIo();
      const code = runOperationPriorityCommand({
        validate: true,
        explain: false,
        json: true,
        rawOptions: options,
        rushConfiguration,
        invokedFolder: root,
        io,
      });
      expect(code).toBe(0);
      expect(errLines).toEqual([]);
      const report = JSON.parse(outLines.join('\n')) as ValidateReport;
      expect(report).toMatchObject({
        mode: 'validate',
        valid: true,
        rushVersion: '5.181.0',
        rushVersionSupported: true,
        checkedPriorities: 3,
        checkedSlotWeights: 2,
        issues: [],
      });
    });

    it('detects unknown phases, archived/unknown packages, and missing/empty phase scripts (exit 2)', () => {
      const root = makeTmp();
      const rushConfiguration = writeWorkspaceFixture(root, { projects: DEFAULT_PROJECTS });
      const staleOptions: OperationPriorityOptions = {
        supportedRushVersions: ['5.181.0'],
        minParallelism: { '_phase:nonexistent': 4 },
        priorities: {
          '_phase:test': {
            'archived-app': 90, // not in rush.json
            'docs-only': 30, // has no _phase:test script
          },
          '_phase:bogus': {
            'app-web': 25,
          },
        },
        slotWeights: {
          '_phase:build': {
            'docs-only': 2, // _phase:build is "" (empty no-op)
          },
        },
      };
      const { io, outLines } = captureIo();
      const code = runOperationPriorityCommand({
        validate: true,
        explain: false,
        json: true,
        rawOptions: staleOptions,
        rushConfiguration,
        invokedFolder: root,
        io,
      });
      expect(code).toBe(2);
      const report = JSON.parse(outLines.join('\n')) as ValidateReport;
      expect(report.valid).toBe(false);
      expect(report.issues.map((i) => i.code)).toEqual([
        'UNKNOWN_PHASE', // minParallelism._phase:nonexistent
        'UNKNOWN_PHASE', // priorities._phase:bogus
        'UNKNOWN_PROJECT', // priorities._phase:test.archived-app
        'MISSING_PHASE_SCRIPT', // priorities._phase:test.docs-only
        'MISSING_PHASE_SCRIPT', // slotWeights._phase:build.docs-only
      ]);
    });

    it('fails (exit 2) when the options file is missing/empty or has invalid schema', () => {
      const root = makeTmp();
      const rushConfiguration = writeWorkspaceFixture(root, { projects: DEFAULT_PROJECTS });
      const emptyRun = captureIo();
      expect(
        runOperationPriorityCommand({
          validate: true,
          explain: false,
          json: true,
          rawOptions: {},
          rushConfiguration,
          invokedFolder: root,
          io: emptyRun.io,
        }),
      ).toBe(2);
      expect((JSON.parse(emptyRun.outLines.join('\n')) as ValidateReport).issues[0]?.code).toBe(
        'MISSING_OPTIONS',
      );
    });
  });

  describe('--from-telemetry <dir>', () => {
    it('aggregates p50 non-cached durations, skips cached/cobuilt/stale entries, and emits a valid config', () => {
      const root = makeTmp();
      const rushConfiguration = writeWorkspaceFixture(root, { projects: DEFAULT_PROJECTS });
      const telemetryDir = path.join(root, 'telemetry');
      fs.mkdirSync(path.join(telemetryDir, 'nested'), { recursive: true });

      // Run 1: standard Rush Telemetry.flush() array
      fs.writeFileSync(
        path.join(telemetryDir, 'run-1.json'),
        JSON.stringify([
          {
            name: 'test',
            operationResults: {
              'app-web (test)': {
                nonCachedDurationMs: 180_000,
                wasExecutedOnThisMachine: true,
                result: 'Success',
              },
              '@scope/ui-kit (test)': {
                nonCachedDurationMs: 110_000,
                wasExecutedOnThisMachine: true,
                result: 'SuccessWithWarning',
              },
              '@scope/core (build)': {
                nonCachedDurationMs: 12_000,
                wasExecutedOnThisMachine: true,
                result: 'Success',
              },
              // Cached hit — must NOT dilute p50 down toward 0!
              'app-web (build)': {
                nonCachedDurationMs: 50,
                wasExecutedOnThisMachine: true,
                result: 'FromCache',
              },
              // Cobuilt on another runner — must be ignored!
              '@scope/ui-kit (build)': {
                nonCachedDurationMs: 100,
                wasExecutedOnThisMachine: false,
                result: 'Success',
              },
              // Archived project no longer in rush.json — filtered out!
              'deleted-legacy-app (test)': {
                nonCachedDurationMs: 95_000,
                wasExecutedOnThisMachine: true,
                result: 'Success',
              },
            },
          },
        ]),
      );

      // Run 2 & Run 3: additional samples so exact median (p50) is exercised
      fs.writeFileSync(
        path.join(telemetryDir, 'run-2.json'),
        JSON.stringify({
          operationResults: {
            'app-web (test)': { nonCachedDurationMs: 200_000, result: 'Success' },
            '@scope/ui-kit (test)': { nonCachedDurationMs: 130_000, result: 'Success' },
            '@scope/core (build)': { nonCachedDurationMs: 16_000, result: 'Success' },
          },
        }),
      );
      fs.writeFileSync(
        path.join(telemetryDir, 'nested', 'run-3.json'),
        JSON.stringify([
          {
            projectName: 'app-web',
            phaseName: 'test',
            totalDurationMs: 190_000,
            result: 'SUCCESS',
          },
          {
            projectName: '@scope/ui-kit',
            phaseName: '_phase:test',
            totalDurationMs: 120_000,
            result: 'SUCCESS',
          },
          {
            projectName: '@scope/core',
            phaseName: 'build',
            totalDurationMs: 14_000,
            result: 'SUCCESS',
          },
        ]),
      );

      const existing: OperationPriorityOptions = {
        supportedRushVersions: ['5.181.0', '5.182.1'],
        minParallelism: 6,
        slotWeights: { '_phase:test': { 'app-web': 3 } },
      };

      const { io, outLines } = captureIo();
      const code = runOperationPriorityCommand({
        validate: false,
        fromTelemetry: 'telemetry',
        minSeconds: '10',
        explain: false,
        json: false,
        rawOptions: existing,
        rushConfiguration,
        invokedFolder: root,
        io,
      });
      expect(code).toBe(0);
      const generated = JSON.parse(outLines.join('\n')) as OperationPriorityOptions;

      // Must pass readOptions AND --validate immediately!
      expect(readOptions(generated)).toEqual({ ok: true, options: generated });
      expect(generated.supportedRushVersions).toEqual(['5.181.0', '5.182.1']);
      expect(generated.minParallelism).toBe(6);
      expect(generated.slotWeights).toEqual({ '_phase:test': { 'app-web': 3 } });
      expect(generated.priorities).toEqual({
        '_phase:build': { '@scope/core': 14 }, // median of [12, 14, 16]
        '_phase:test': {
          'app-web': 190, // median of [180, 190, 200]
          '@scope/ui-kit': 120, // median of [110, 120, 130]
        },
      });

      const validationCheck = captureIo();
      expect(
        runOperationPriorityCommand({
          validate: true,
          explain: false,
          json: false,
          rawOptions: generated,
          rushConfiguration,
          invokedFolder: root,
          io: validationCheck.io,
        }),
      ).toBe(0);
    });
  });

  describe('--explain & --json-file', () => {
    it('computes critical-path lengths, bottleneck chains, and slotWeights across phase dependencies', () => {
      const root = makeTmp();
      const rushConfiguration = writeWorkspaceFixture(root, { projects: DEFAULT_PROJECTS });
      const options: OperationPriorityOptions = {
        supportedRushVersions: ['5.181.0'],
        minParallelism: 6,
        priorities: {
          '_phase:build': { '@scope/core': 15, '@scope/ui-kit': 35, 'app-web': 40 },
          '_phase:test': { 'app-web': 180, '@scope/ui-kit': 120 },
        },
        slotWeights: {
          '_phase:test': { 'app-web': 3, '@scope/ui-kit': 2 },
        },
      };

      const outFile = path.join(root, 'explain.json');
      const { io, outLines } = captureIo();
      const code = runOperationPriorityCommand({
        validate: false,
        explain: true,
        command: 'test',
        parallelism: '8',
        json: false,
        jsonFile: outFile,
        rawOptions: options,
        rushConfiguration,
        invokedFolder: root,
        io,
      });
      expect(code).toBe(0);
      expect(outLines.at(-1)).toBe(`Result: ${outFile}`);

      const envelope = JSON.parse(fs.readFileSync(outFile, 'utf8')) as ResultEnvelope;
      expect(envelope.status).toBe('success');
      expect(envelope.exitCode).toBe(0);
      const report = envelope.data as ExplainReport;

      // Chain: @scope/core (build: 15) -> @scope/ui-kit (build: 35) -> app-web (build: 40) -> app-web (test: 180) = 270!
      expect(report.criticalPathLength).toBe(270);
      expect(report.vanillaCriticalPathLength).toBe(4);
      expect(report.topBottleneckChains[0]?.operations.map((o) => o.name)).toEqual([
        '@scope/core (build)',
        '@scope/ui-kit (build)',
        'app-web (build)',
        'app-web (test)',
      ]);
      const appTest = report.topBottleneckChains[0]?.operations[3];
      expect(appTest?.sortWeight).toBe(180);
      expect(appTest?.slotWeight).toBe(3);

      // Re-running onto the existing --json-file is refused (exit 2) without overwriting it!
      const second = captureIo();
      const secondCode = runOperationPriorityCommand({
        validate: false,
        explain: true,
        command: 'test',
        json: false,
        jsonFile: outFile,
        rawOptions: options,
        rushConfiguration,
        invokedFolder: root,
        io: second.io,
      });
      expect(secondCode).toBe(2);
      expect(second.errLines.join('\n')).toContain(`--json-file ${outFile} already exists`);
      // Original file is intact
      expect(JSON.parse(fs.readFileSync(outFile, 'utf8'))).toEqual(envelope);
    });

    it('reports skippedPhases in --explain when --parallelism is below minParallelism', () => {
      const root = makeTmp();
      const rushConfiguration = writeWorkspaceFixture(root, { projects: DEFAULT_PROJECTS });
      const options: OperationPriorityOptions = {
        supportedRushVersions: ['5.181.0'],
        minParallelism: 6,
        priorities: { '_phase:test': { 'app-web': 180 } },
      };
      const { io, outLines } = captureIo();
      const code = runOperationPriorityCommand({
        validate: false,
        explain: true,
        command: 'test',
        parallelism: '4',
        json: true,
        rawOptions: options,
        rushConfiguration,
        invokedFolder: root,
        io,
      });
      expect(code).toBe(0);
      const report = JSON.parse(outLines.join('\n')) as ExplainReport;
      expect(report.skippedPhases).toEqual([{ phase: '_phase:test', minParallelism: 6 }]);
      expect(report.criticalPathLength).toBe(report.vanillaCriticalPathLength);
    });
  });
});
