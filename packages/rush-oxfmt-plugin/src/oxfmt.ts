import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chunkArgs } from './chunk.js';
import { ExitCode, OxfmtPluginError, type ProcessRunner } from './types.js';

/** The oxfmt installation a run uses: launched as `node <bin>`, never through a shell. */
export interface OxfmtInstall {
  version: string;
  bin: string;
}

/**
 * Find oxfmt the way Node would from `fromDir`. oxfmt is a peer dependency,
 * so in a Rush autoinstaller it sits next to this plugin and the consumer
 * picks the version.
 */
export function resolveOxfmt(fromDir: string): OxfmtInstall {
  const require = createRequire(path.join(fromDir, 'noop.js'));
  let manifestPath: string;
  try {
    manifestPath = require.resolve('oxfmt/package.json');
  } catch {
    throw new OxfmtPluginError(
      'oxfmt is not installed. Add it next to this plugin, for example in the ' +
        'autoinstaller that provides the plugin: `"oxfmt": "<version>"`.',
    );
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    version?: string;
    bin?: string | Record<string, string>;
  };
  const binField = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.oxfmt;
  if (!binField) throw new OxfmtPluginError(`${manifestPath} declares no "oxfmt" bin.`);
  return {
    version: manifest.version ?? 'unknown',
    bin: path.join(path.dirname(manifestPath), binField),
  };
}

export interface OxfmtResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * The formatter as this plugin uses it. oxfmt's exit codes (0.67 and later, the supported floor):
 * `0` clean; `1` unformatted files (with `--check`/`--list-different`) or an
 * unreadable config; `2` a file could not be parsed. `--list-different`
 * prints each unformatted path on its own stdout line (plus status lines when
 * nothing matched), so "exit 1 naming files we passed" means unformatted and
 * "exit 1 naming none" means oxfmt itself failed.
 */
export class Oxfmt {
  constructor(
    private readonly exec: ProcessRunner,
    private readonly install: OxfmtInstall,
    private readonly cwd: string,
    private readonly configPath: string | undefined,
  ) {}

  get version(): string {
    return this.install.version;
  }

  private invoke(args: readonly string[], input?: Buffer): OxfmtResult & { raw: Buffer } {
    const config = this.configPath ? ['--config', this.configPath] : [];
    const result = this.exec(process.execPath, [this.install.bin, ...config, ...args], {
      cwd: this.cwd,
      input,
    });
    if (result.error) {
      throw new OxfmtPluginError(`oxfmt could not run: ${result.error.message}`, ExitCode.Usage);
    }
    // Keep termination distinct from the special cases for exit 1.
    const stderr = result.stderr.toString('utf8');
    return {
      status: result.status,
      stdout: result.stdout.toString('utf8'),
      stderr: result.status === null ? `oxfmt terminated without an exit code.\n${stderr}` : stderr,
      raw: result.stdout,
    };
  }

  /**
   * Load oxfmt's config without formatting anything: a path that matches no
   * file is a clean no-op when the config is readable and exit 1 when it is
   * not. Run only when a batch fails ambiguously with exit 1, or before
   * `--stdin-filepath` when no batch has shown the config loads.
   */
  preflight(): OxfmtResult | undefined {
    const result = this.invoke([
      '--list-different',
      '--no-error-on-unmatched-pattern',
      '.rush-oxfmt-plugin-preflight.no-such-file.ts',
    ]);
    return result.status === 0 ? undefined : result;
  }

  /**
   * Format files in place. Files oxfmt does not support, or that its ignore
   * rules exclude, are skipped by oxfmt itself
   * (`--no-error-on-unmatched-pattern`), so an all-ignored batch succeeds.
   * `written` holds every file of a batch that exited 0, changed or not.
   */
  write(files: readonly string[]): { written: string[]; failures: OxfmtResult[] } {
    const written: string[] = [];
    const failures: OxfmtResult[] = [];
    for (const chunk of chunkArgs(files)) {
      const result = this.invoke(['--write', '--no-error-on-unmatched-pattern', ...asPaths(chunk)]);
      // A failed batch gives no guarantee about which files were fully written.
      if (result.status === 0) written.push(...chunk);
      else failures.push(result);
    }
    return { written, failures };
  }

  /** The files in `files` that are not formatted, plus any oxfmt failures. */
  listDifferent(files: readonly string[]): {
    unformatted: string[];
    failures: OxfmtResult[];
    configLoaded: boolean;
  } {
    const unformatted: string[] = [];
    const failures: OxfmtResult[] = [];
    let configLoaded = false;
    for (const chunk of chunkArgs(files)) {
      const result = this.invoke([
        '--list-different',
        '--no-error-on-unmatched-pattern',
        ...asPaths(chunk),
      ]);
      // Only lines that name a file we passed count: when nothing matches,
      // oxfmt prints status lines ("No files found…", "Finished in…") on stdout.
      const requested = new Set(chunk);
      const lines = result.stdout.split(/\r?\n/);
      const listed = lines.map(normalizeListedPath).filter((line) => requested.has(line));
      unformatted.push(...listed);
      if (result.status === 0 || (result.status === 1 && listed.length > 0)) {
        configLoaded = true;
        continue;
      }
      if (result.status === null && listed.length > 0) {
        // Failure diagnostics echo stdout. The caller already reports the listed paths.
        result.stdout = lines
          .filter((line) => !requested.has(normalizeListedPath(line)))
          .join('\n');
      }
      failures.push(result);
    }
    return { unformatted, failures, configLoaded };
  }

  /**
   * Format `content` as if it were the file at `filePath`, honouring the
   * config and ignore rules that apply there (an ignored path comes back
   * unchanged). `unsupported` means oxfmt has no parser for that file type.
   */
  formatText(
    filePath: string,
    content: Buffer,
  ):
    | { kind: 'ok'; output: Buffer }
    | { kind: 'unsupported' }
    | { kind: 'error'; result: OxfmtResult } {
    const result = this.invoke(['--stdin-filepath', filePath], content);
    if (result.status === 0) return { kind: 'ok', output: result.raw };
    if (result.status === 1) return { kind: 'unsupported' };
    // On termination stdout may contain a partial copy of the staged file.
    if (result.status === null) result.stdout = '';
    return { kind: 'error', result };
  }
}

/** A path that starts with `-` would read as an option; anchor it to the cwd. */
function asPaths(files: readonly string[]): string[] {
  return files.map((file) => (file.startsWith('-') ? `./${file}` : file));
}

function normalizeListedPath(line: string): string {
  return line.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}
