import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ResultEnvelope } from './jsonFile.js';
import { OPTIONS_FILE } from './options.js';
import { runManifestFormat, runManifestLint } from './run.js';
import { realTmpDir } from './testing/realTmpDir.js';
import {
  ExitCode,
  type FormatReport,
  type Io,
  type LintReport,
  type RushConfigurationLike,
} from './types.js';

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

class TestGitRepo {
  readonly root: string;
  readonly projects: Array<{ packageName: string; projectFolder: string; shouldPublish?: boolean }>;

  private constructor(
    root: string,
    projects: Array<{ packageName: string; projectFolder: string; shouldPublish?: boolean }>,
  ) {
    this.root = root;
    this.projects = projects;
  }

  static init(
    projects: Array<{ packageName: string; projectFolder: string; shouldPublish?: boolean }> = [
      { packageName: '@scope/lib-a', projectFolder: 'packages/lib-a', shouldPublish: true },
      { packageName: '@scope/app-b', projectFolder: 'packages/app-b', shouldPublish: false },
    ],
  ): TestGitRepo {
    const root = realTmpDir('rush-manifest-lint-repo-');
    const repo = new TestGitRepo(root, projects);
    repo.git('init', '-q', '-b', 'main');
    repo.write('rush.json', JSON.stringify({ rushVersion: '5.181.0', projects }, null, 2) + '\n');
    for (const p of projects) {
      repo.write(
        `${p.projectFolder}/package.json`,
        JSON.stringify(
          {
            name: p.packageName,
            version: '1.0.0',
            private: !p.shouldPublish,
          },
          null,
          2,
        ) + '\n',
      );
    }
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'init');
    return repo;
  }

  git(...args: string[]): string {
    const res = spawnSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: this.root, encoding: 'utf8' },
    );
    if (res.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    }
    return res.stdout;
  }

  write(relPath: string, content: string): void {
    const full = path.join(this.root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }

  read(relPath: string): string {
    return fs.readFileSync(path.join(this.root, relPath), 'utf8');
  }

  stagedText(relPath: string): string {
    return this.git('show', `:${relPath}`);
  }

  rushConfig(opts: { forbidProjectsGetter?: boolean } = {}): RushConfigurationLike {
    const projects = this.projects;
    const root = this.root;
    const cfg: RushConfigurationLike = {
      rushJsonFolder: root,
      rushConfigurationJson: { projects },
    };
    if (opts.forbidProjectsGetter) {
      Object.defineProperty(cfg, 'projects', {
        get() {
          throw new Error('rushConfiguration.projects getter must not be invoked on the fast path');
        },
      });
    }
    return cfg;
  }

  dispose(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

describe('runManifestLint and runManifestFormat', () => {
  const repos: TestGitRepo[] = [];
  afterEach(() => {
    for (const r of repos.splice(0)) r.dispose();
  });

  it('fast-exits on --staged with zero workspace package.json files without touching rushConfiguration.projects', () => {
    const repo = TestGitRepo.init();
    repos.push(repo);
    repo.write('packages/lib-a/src/index.ts', 'export const x = 1;\n');
    // Even an unregistered fixture package.json is ignored!
    repo.write('packages/lib-a/__fixtures__/package.json', '{ "broken": }\n');
    repo.git('add', 'packages/lib-a/src/index.ts', 'packages/lib-a/__fixtures__/package.json');

    let execCount = 0;
    const io = captureIo();
    const startNs = process.hrtime.bigint();
    const code = runManifestLint({
      rushConfiguration: repo.rushConfig({ forbidProjectsGetter: true }),
      scope: 'staged',
      io,
      exec: () => {
        execCount++;
        return {
          status: 0,
          stdout: Buffer.from(
            ':000000 100644 0000000000000000000000000000000000000000 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa A\0packages/lib-a/src/index.ts\0',
          ),
          stderr: Buffer.alloc(0),
        };
      },
    });
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;

    expect(code).toBe(ExitCode.Ok);
    expect(execCount).toBe(1);
    expect(elapsedMs).toBeLessThan(15);
    expect(io.outLines.join('\n')).toContain('no workspace package.json files in scope');
  });

  it('escalates --staged to all workspace manifests when rush.json or the plugin options file is staged', () => {
    const repo = TestGitRepo.init();
    repos.push(repo);
    // Commit an existing violation in app-b, then stage only the plugin options file!
    repo.write(
      'packages/app-b/package.json',
      JSON.stringify(
        {
          name: '@scope/app-b',
          version: '1.0.0',
          private: true,
          packageManager: 'pnpm@10.0.0',
        },
        null,
        2,
      ) + '\n',
    );
    repo.git('add', 'packages/app-b/package.json');
    repo.git('commit', '-q', '-m', 'existing manifest with packageManager');

    const options = {
      rules: {
        forbiddenFields: { fields: ['packageManager'] },
      },
    };
    repo.write(OPTIONS_FILE, JSON.stringify(options, null, 2) + '\n');
    repo.git('add', OPTIONS_FILE);

    const io = captureIo();
    const code = runManifestLint({
      rushConfiguration: repo.rushConfig(),
      scope: 'staged',
      options,
      io,
    });
    expect(code).toBe(ExitCode.Violation);
    expect(io.outLines.join('\n')).toContain(
      'plugin-options changed; checking all 2 workspace manifest(s)',
    );
    expect(io.errLines.join('\n')).toContain('packages/app-b/package.json');
  });

  it('validates the staged index blob on --staged when a manifest has unstaged broken edits on disk', () => {
    const repo = TestGitRepo.init();
    repos.push(repo);
    // Stage a clean manifest update in app-b:
    const cleanStaged =
      JSON.stringify(
        {
          name: '@scope/app-b',
          version: '1.0.0',
          private: true,
          dependencies: {
            '@scope/lib-a': 'workspace:*',
          },
        },
        null,
        2,
      ) + '\n';
    repo.write('packages/app-b/package.json', cleanStaged);
    repo.git('add', 'packages/app-b/package.json');

    // Now write an UNSTAGED violation (`^1.0.0` instead of `workspace:*`) to the working tree!
    repo.write(
      'packages/app-b/package.json',
      JSON.stringify(
        {
          name: '@scope/app-b',
          version: '1.0.0',
          private: true,
          dependencies: {
            '@scope/lib-a': '^1.0.0',
          },
        },
        null,
        2,
      ) + '\n',
    );

    const io = captureIo();
    const code = runManifestLint({
      rushConfiguration: repo.rushConfig(),
      scope: 'staged',
      io,
    });
    // Must pass because the staged index blob uses workspace:*!
    expect(code).toBe(ExitCode.Ok);
  });

  it('re-stages fully staged manifests and formats partially staged manifests in the index only (leaving unstaged edits untouched)', () => {
    const repo = TestGitRepo.init();
    repos.push(repo);

    const messyFull =
      JSON.stringify(
        {
          dependencies: { zod: '^4.0.0', ajv: '^8.0.0' },
          version: '1.0.0',
          name: '@scope/lib-a',
        },
        null,
        2,
      ) + '\n';
    const messyStagedPart =
      JSON.stringify(
        {
          dependencies: { react: '^19.0.0', axios: '^1.0.0' },
          private: true,
          version: '1.0.0',
          name: '@scope/app-b',
        },
        null,
        2,
      ) + '\n';

    repo.write('packages/lib-a/package.json', messyFull);
    repo.write('packages/app-b/package.json', messyStagedPart);
    repo.git('add', 'packages/lib-a/package.json', 'packages/app-b/package.json');

    // Add an unstaged WIP field to app-b in the working tree:
    const unstagedWorkingTree =
      JSON.stringify(
        {
          dependencies: { react: '^19.0.0', axios: '^1.0.0' },
          private: true,
          version: '1.0.0',
          name: '@scope/app-b',
          description: 'WIP unstaged description',
        },
        null,
        2,
      ) + '\n';
    repo.write('packages/app-b/package.json', unstagedWorkingTree);

    // --check first: reports both without touching either!
    const checkIo = captureIo();
    expect(
      runManifestFormat({
        rushConfiguration: repo.rushConfig(),
        scope: 'staged',
        check: true,
        io: checkIo,
      }),
    ).toBe(ExitCode.Violation);
    expect(repo.read('packages/lib-a/package.json')).toBe(messyFull);
    expect(repo.read('packages/app-b/package.json')).toBe(unstagedWorkingTree);

    // Now format --staged (write mode):
    const writeIo = captureIo();
    expect(
      runManifestFormat({
        rushConfiguration: repo.rushConfig(),
        scope: 'staged',
        io: writeIo,
      }),
    ).toBe(ExitCode.Ok);

    const expectedLibA =
      JSON.stringify(
        {
          name: '@scope/lib-a',
          version: '1.0.0',
          dependencies: { ajv: '^8.0.0', zod: '^4.0.0' },
        },
        null,
        2,
      ) + '\n';
    const expectedAppBIndex =
      JSON.stringify(
        {
          name: '@scope/app-b',
          version: '1.0.0',
          private: true,
          dependencies: { axios: '^1.0.0', react: '^19.0.0' },
        },
        null,
        2,
      ) + '\n';

    // Fully staged lib-a is formatted BOTH on disk and in the index!
    expect(repo.read('packages/lib-a/package.json')).toBe(expectedLibA);
    expect(repo.stagedText('packages/lib-a/package.json')).toBe(expectedLibA);

    // Partially staged app-b is formatted in the index ONLY; working tree keeps unstaged edits!
    expect(repo.stagedText('packages/app-b/package.json')).toBe(expectedAppBIndex);
    expect(repo.read('packages/app-b/package.json')).toBe(unstagedWorkingTree);
    expect(writeIo.outLines.join('\n')).toContain('formatted in the index only');
  });

  it('refuses partially staged manifests with exit 3 when partiallyStaged is "refuse"', () => {
    const repo = TestGitRepo.init();
    repos.push(repo);

    const stagedBytes = '{\n  "version": "1.0.0",\n  "name": "@scope/lib-a"\n}\n';
    const unstagedBytes = '{\n  "version": "1.0.1",\n  "name": "@scope/lib-a"\n}\n';
    repo.write('packages/lib-a/package.json', stagedBytes);
    repo.git('add', 'packages/lib-a/package.json');
    repo.write('packages/lib-a/package.json', unstagedBytes);

    const io = captureIo();
    const code = runManifestFormat({
      rushConfiguration: repo.rushConfig(),
      scope: 'staged',
      options: { partiallyStaged: 'refuse' },
      io,
    });
    expect(code).toBe(ExitCode.ParseError);
    expect(repo.stagedText('packages/lib-a/package.json')).toBe(stagedBytes);
    expect(repo.read('packages/lib-a/package.json')).toBe(unstagedBytes);
    expect(io.errLines.join('\n')).toContain('partiallyStaged is "refuse"');
  });

  it('never overwrites a manifest containing duplicate JSON keys during manifest-format', () => {
    const repo = TestGitRepo.init();
    repos.push(repo);

    const withDup = [
      '{',
      '  "version": "1.0.0",',
      '  "name": "@scope/lib-a",',
      '  "dependencies": {',
      '    "react": "^18.0.0",',
      '    "react": "^19.0.0"',
      '  }',
      '}',
      '',
    ].join('\n');
    repo.write('packages/lib-a/package.json', withDup);

    const io = captureIo();
    const code = runManifestFormat({
      rushConfiguration: repo.rushConfig(),
      scope: 'project',
      projects: ['@scope/lib-a'],
      io,
    });
    expect(code).toBe(ExitCode.ParseError);
    expect(repo.read('packages/lib-a/package.json')).toBe(withDup);
    expect(io.errLines.join('\n')).toContain('duplicate JSON key "react"');
  });

  it('supports --changed against --base and writes non-clobbering --json-file envelopes', () => {
    const repo = TestGitRepo.init();
    repos.push(repo);
    repo.git('checkout', '-q', '-b', 'feat/branch');
    repo.write(
      'packages/app-b/package.json',
      JSON.stringify(
        {
          name: '@scope/app-b',
          version: '1.0.0',
          private: true,
          peerDependencies: { '@scope/lib-a': '^1.0.0' },
        },
        null,
        2,
      ) + '\n',
    );
    repo.git('add', 'packages/app-b/package.json');
    repo.git('commit', '-q', '-m', 'touch app-b');

    const jsonFile = path.join(repo.root, 'report.json');
    const io = captureIo();
    const code = runManifestLint({
      rushConfiguration: repo.rushConfig(),
      scope: 'changed',
      base: 'main',
      jsonFile,
      io,
    });

    expect(code).toBe(ExitCode.Violation);
    expect(io.outLines).toContain(`Result: ${jsonFile}`);
    const envelope = JSON.parse(fs.readFileSync(jsonFile, 'utf8')) as ResultEnvelope<LintReport>;
    expect(envelope.status).toBe('failure');
    expect(envelope.exitCode).toBe(ExitCode.Violation);
    expect(envelope.data.checkedCount).toBe(1);
    expect(envelope.data.violations[0]?.rule).toBe('workspaceProtocol');

    // Second run with the same --json-file refuses upfront with exit 2 and never clobbers!
    const secondIo = captureIo();
    const secondCode = runManifestFormat({
      rushConfiguration: repo.rushConfig(),
      scope: 'all',
      check: true,
      jsonFile,
      io: secondIo,
    });
    expect(secondCode).toBe(ExitCode.Usage);
    expect(secondIo.errLines.join('\n')).toContain(`--json-file ${jsonFile} already exists`);
    const preserved = JSON.parse(fs.readFileSync(jsonFile, 'utf8')) as ResultEnvelope<
      FormatReport | LintReport
    >;
    expect(preserved.data.command).toBe('manifest-lint');
  });

  it('exits 2 on unknown --project names', () => {
    const repo = TestGitRepo.init();
    repos.push(repo);
    const io = captureIo();
    const code = runManifestLint({
      rushConfiguration: repo.rushConfig(),
      scope: 'project',
      projects: ['@scope/does-not-exist'],
      io,
    });
    expect(code).toBe(ExitCode.Usage);
    expect(io.errLines.join('\n')).toContain(
      'Unknown project(s) for --project: "@scope/does-not-exist"',
    );
  });
});
