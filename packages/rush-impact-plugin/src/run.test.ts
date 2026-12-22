import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runImpact } from './run.js';
import { realTmpDir } from './testing/realTmpDir.js';
import { ExitCode, type Io, type ResultEnvelope, type RushConfigurationInput } from './types.js';

class TestRepo {
  readonly root: string;

  constructor(root?: string) {
    this.root = root ?? realTmpDir('rush-impact-repo-');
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

  dispose(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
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

function sampleRushConfig(root: string): RushConfigurationInput {
  return {
    rushJsonFolder: root,
    commonRushConfigFolder: path.join(root, 'common', 'config', 'rush'),
    projects: [
      {
        packageName: '@scope/core',
        projectFolder: path.join(root, 'packages', 'core'),
        projectRelativeFolder: 'packages/core',
        consumingProjects: [{ packageName: 'web-app' }],
        packageJson: { scripts: { '_phase:test': 'vitest run' } },
      },
      {
        packageName: 'docs-site',
        projectFolder: path.join(root, 'apps', 'docs-site'),
        projectRelativeFolder: 'apps/docs-site',
        packageJson: { scripts: { '_phase:build': 'astro build' } },
      },
      {
        packageName: 'web-app',
        projectFolder: path.join(root, 'apps', 'web-app'),
        projectRelativeFolder: 'apps/web-app',
        dependencyProjects: [{ packageName: '@scope/core' }],
        packageJson: { scripts: { '_phase:test': 'vitest run' } },
      },
    ],
  };
}

describe('runImpact end-to-end with real git repositories', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeRepo(): TestRepo {
    const repo = TestRepo.init();
    dirs.push(repo.root);
    repo.write('packages/core/src/index.ts', 'export const v = 1;\n');
    repo.write('apps/web-app/src/main.ts', 'export const app = 1;\n');
    repo.write('apps/docs-site/src/page.md', '# hello\n');
    repo.write(
      'common/config/rush/deploy-web.json',
      '{\n  "deploymentProjectNames": ["web-app"]\n}\n',
    );
    repo.commitAll('initial');
    return repo;
  }

  it('computes staged impact across renames and deletions (--staged)', () => {
    const repo = makeRepo();
    // Move a file from docs-site into packages/core: both projects must be directly impacted!
    fs.mkdirSync(path.join(repo.root, 'packages/core/docs'), { recursive: true });
    repo.git('mv', 'apps/docs-site/src/page.md', 'packages/core/docs/page.md');

    const io = captureIo();
    const { exitCode, report } = runImpact({
      rushConfiguration: sampleRushConfig(repo.root),
      staged: true,
      closure: 'dependents',
      io,
    });

    expect(exitCode).toBe(ExitCode.Ok);
    expect(report?.directProjects).toEqual(['@scope/core', 'docs-site']);
    expect(report?.packageNames).toEqual(['@scope/core', 'docs-site', 'web-app']);
  });

  it('ignores stat-dirty untouched files while detecting deletions, untracked files, and --committed-only', () => {
    const repo = makeRepo();
    repo.git('checkout', '-q', '-b', 'feat/change');

    // Commit a change in docs-site on the branch.
    repo.write('apps/docs-site/src/page.md', '# updated\n');
    repo.commitAll('docs edit');

    // Touch mtime on packages/core/src/index.ts WITHOUT changing its bytes (stat-dirty racy check).
    const coreFile = path.join(repo.root, 'packages/core/src/index.ts');
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(coreFile, future, future);

    // Add an untracked file in apps/web-app.
    repo.write('apps/web-app/src/new-feature.ts', 'export const n = 2;\n');

    const wtIo = captureIo();
    const wt = runImpact({
      rushConfiguration: sampleRushConfig(repo.root),
      base: 'main',
      io: wtIo,
    });
    expect(wt.exitCode).toBe(ExitCode.Ok);
    // Stat-dirty `@scope/core` was hashed and dropped; `docs-site` (committed) + `web-app` (untracked) remain!
    expect(wt.report?.packageNames).toEqual(['docs-site', 'web-app']);

    // `--committed-only` sees only the committed edit on `docs-site`, not the untracked file in `web-app`.
    const committedIo = captureIo();
    const committed = runImpact({
      rushConfiguration: sampleRushConfig(repo.root),
      base: 'main',
      committedOnly: true,
      io: committedIo,
    });
    expect(committed.exitCode).toBe(ExitCode.Ok);
    expect(committed.report?.packageNames).toEqual(['docs-site']);
  });

  it('fetches a remote-tracking base when --fetch is set, and warns gracefully when offline', () => {
    const upstream = TestRepo.init();
    dirs.push(upstream.root);
    upstream.write('packages/core/src/index.ts', 'export const v = 1;\n');
    upstream.write('apps/web-app/src/main.ts', 'export const app = 1;\n');
    upstream.commitAll('initial');

    const cloneDir = realTmpDir('rush-impact-clone-');
    dirs.push(cloneDir);
    fs.rmSync(cloneDir, { recursive: true, force: true });
    spawnSync('git', ['clone', '-q', upstream.root, cloneDir], { encoding: 'utf8' });
    const clone = new TestRepo(cloneDir);
    clone.git('checkout', '-q', '-b', 'feat/work');
    clone.write('apps/web-app/src/main.ts', 'export const app = 2;\n');
    clone.commitAll('feature work');

    // Advance upstream/main after clone branched.
    upstream.write('apps/docs-site/src/page.md', '# upstream advance\n');
    upstream.commitAll('upstream advance');

    const io = captureIo();
    const fetched = runImpact({
      rushConfiguration: sampleRushConfig(clone.root),
      base: 'origin/main',
      fetch: true,
      io,
    });
    expect(fetched.exitCode).toBe(ExitCode.Ok);
    expect(fetched.report?.scope.fetched).toEqual({
      remote: 'origin',
      branch: 'main',
      ref: 'refs/remotes/origin/main',
    });
    expect(fetched.report?.packageNames).toEqual(['web-app']);

    // Break remote URL to simulate offline fetch: warns on stderr and still succeeds against local ref.
    clone.git('remote', 'set-url', 'origin', path.join(clone.root, 'no-such-remote.git'));
    const offlineIo = captureIo();
    const offline = runImpact({
      rushConfiguration: sampleRushConfig(clone.root),
      base: 'origin/main',
      fetch: true,
      io: offlineIo,
    });
    expect(offline.exitCode).toBe(ExitCode.Ok);
    expect(offlineIo.errLines.join('\n')).toContain('warning: could not fetch origin/main');

    // Passing --fetch with a local branch name is refused as Usage (exit 2).
    const localRefIo = captureIo();
    const localRef = runImpact({
      rushConfiguration: sampleRushConfig(clone.root),
      base: 'main',
      fetch: true,
      io: localRefIo,
    });
    expect(localRef.exitCode).toBe(ExitCode.Usage);
    expect(localRefIo.errLines.join('\n')).toContain('--fetch needs a remote-tracking base');
  });

  it('writes non-clobbering --json-file envelopes and clean --github-output step matrices', () => {
    const repo = makeRepo();
    repo.write('packages/core/src/index.ts', 'export const v = 2;\n');

    const outDir = realTmpDir('rush-impact-outputs-');
    dirs.push(outDir);
    const jsonFile = path.join(outDir, 'impact-result.json');
    const ghOutput = path.join(outDir, 'github-output.txt');
    // Simulate GitHub Actions pre-creating $GITHUB_OUTPUT with a prior step output.
    fs.writeFileSync(ghOutput, 'prior_step=ok\n');

    const io = captureIo();
    const outcome = runImpact({
      rushConfiguration: sampleRushConfig(repo.root),
      base: 'HEAD',
      deployScenarios: true,
      json: true,
      jsonFile,
      githubOutput: ghOutput,
      invokedFolder: outDir,
      io,
    });

    expect(outcome.exitCode).toBe(ExitCode.Ok);
    // Under --json, stdout is pure JSON with no `Result: <file>` footer.
    const parsedStdout = JSON.parse(io.outLines.join('\n')) as { packageNames: string[] };
    expect(parsedStdout.packageNames).toEqual(['@scope/core', 'web-app']);

    const envelope = JSON.parse(fs.readFileSync(jsonFile, 'utf8')) as ResultEnvelope;
    expect(envelope.status).toBe('success');
    expect(envelope.exitCode).toBe(0);
    expect(envelope.data?.packageNames).toEqual(['@scope/core', 'web-app']);
    expect(envelope.data?.deployScenarios?.map((s) => s.name)).toEqual(['web']);

    const ghLines = fs.readFileSync(ghOutput, 'utf8').trim().split('\n');
    expect(ghLines[0]).toBe('prior_step=ok');
    const kv = Object.fromEntries(
      ghLines.slice(1).map((line) => {
        const eq = line.indexOf('=');
        return [line.slice(0, eq), line.slice(eq + 1)];
      }),
    );
    expect(JSON.parse(kv['projects']!)).toEqual(['@scope/core', 'web-app']);
    expect(JSON.parse(kv['project_folders']!)).toEqual(['packages/core', 'apps/web-app']);
    expect(kv['project_count']).toBe('2');
    expect(kv['has_impact']).toBe('true');
    expect(kv['root_triggered']).toBe('false');
    expect(JSON.parse(kv['deploy_scenarios']!)).toEqual(['web']);
    expect(kv['has_deploy_impact']).toBe('true');
    expect(JSON.parse(kv['matrix']!)).toEqual({
      include: [
        { packageName: '@scope/core', projectFolder: 'packages/core', direct: true },
        { packageName: 'web-app', projectFolder: 'apps/web-app', direct: false },
      ],
    });

    // Re-running with the same --json-file is refused with exit 2 and never clobbers the file.
    const clobberIo = captureIo();
    const refused = runImpact({
      rushConfiguration: sampleRushConfig(repo.root),
      base: 'HEAD',
      jsonFile,
      io: clobberIo,
    });
    expect(refused.exitCode).toBe(ExitCode.Usage);
    expect(clobberIo.errLines.join('\n')).toContain('already exists');

    // Symlink at --github-output is refused with exit 2.
    const symlinkGh = path.join(outDir, 'symlink-gh.txt');
    fs.symlinkSync(ghOutput, symlinkGh);
    const symIo = captureIo();
    const symRefused = runImpact({
      rushConfiguration: sampleRushConfig(repo.root),
      base: 'HEAD',
      githubOutput: symlinkGh,
      io: symIo,
    });
    expect(symRefused.exitCode).toBe(ExitCode.Usage);
    expect(symIo.errLines.join('\n')).toContain('symbolic link');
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
