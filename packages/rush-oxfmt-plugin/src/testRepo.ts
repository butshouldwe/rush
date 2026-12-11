// Test-only helpers: throwaway git repositories and real oxfmt installs.
// Not part of the published API (index.ts does not import this file).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveOxfmt, type OxfmtInstall } from './oxfmt.js';
import type { Io } from './types.js';

const require = createRequire(import.meta.url);

/** The oxfmt versions every behavioural test runs against: the supported floor and the dev pin. */
export const OXFMT_INSTALLS: ReadonlyArray<{ label: string; install: OxfmtInstall }> = [
  { label: 'floor', install: installAt('oxfmt-floor') },
  { label: 'current', install: resolveOxfmt(path.dirname(fileURLToPath(import.meta.url))) },
];

function installAt(alias: string): OxfmtInstall {
  const manifestPath = require.resolve(`${alias}/package.json`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    version: string;
    bin: Record<string, string>;
  };
  return {
    version: manifest.version,
    bin: path.join(path.dirname(manifestPath), manifest.bin.oxfmt!),
  };
}

export class TestRepo {
  readonly root: string;

  constructor(root?: string) {
    this.root = root ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rush-oxfmt-')));
  }

  static init(): TestRepo {
    const repo = new TestRepo();
    repo.git('init', '-q', '-b', 'main');
    return repo;
  }

  git(...args: string[]): string {
    const result = spawnSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      { cwd: this.root, encoding: 'utf8' },
    );
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout;
  }

  write(file: string, content: string): void {
    const full = path.join(this.root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  read(file: string): string {
    return fs.readFileSync(path.join(this.root, file), 'utf8');
  }

  /** The staged (index) content of `file`. */
  staged(file: string): string {
    return this.git('show', `:${file}`);
  }

  commitAll(message = 'commit'): void {
    this.git('add', '-A');
    this.git('commit', '-q', '--allow-empty', '-m', message);
  }

  dispose(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

/** An `Io` that records what a run printed. */
export function captureIo(): Io & { outLines: string[]; errLines: string[]; text(): string } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    out: (line) => outLines.push(line),
    err: (line) => errLines.push(line),
    text: () => [...outLines, ...errLines].join('\n'),
  };
}

/** A file oxfmt (with its defaults) would reformat, and the same file formatted. */
export const MESSY_TS = 'const   x="a"\n';
export const TIDY_TS = 'const x = "a";\n';
