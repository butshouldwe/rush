import { parseArgs } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { publish } from './publish.js';
import { runSbom, UsageError } from './run.js';
import { validateCycloneDx, ntiaMinimumElements } from './validate.js';

const HELP = `sbom-rush: one CycloneDX SBOM per deployed artifact from rush deploy output

Usage (via Rush):   rush sbom [options]
Usage (standalone): sbom-rush [options]              (run inside a Rush repository)
                     sbom-rush validate <file> [options]  (validate any CycloneDX
                                                            SBOM; no Rush repo needed)

Options:
  --scenario <name>       Limit to the named deploy scenario(s). Repeatable.
                          Default: every common/config/rush/deploy-*.json (and
                          deploy.json as "default"), each of which must have
                          been deployed. A job that deploys one app passes its
                          scenario here. With --target-folder: at most one,
                          used as the output name.
  --target-folder <path>  Scan this rush deploy output folder directly,
                          bypassing scenario discovery. Relative paths resolve
                          from the folder you ran the command in.
  --out <dir>             Output directory (default: common/deploy-sbom;
                          relative paths resolve from the repo root).
  --fail-on-invalid       Exit 3 if any SBOM fails CycloneDX 1.6 validation.
  --json                  Print the run result as JSON on stdout (Rush prints
                          nothing else there when --json is given).
  --json-file <file>      Also write the run result to <file>, a new file, as
                          one JSON document: {status, exitCode, data}, where
                          data is what --json prints. Prints "Result: <file>"
                          (not with --json). An existing path is refused
                          (exit 2) before anything runs. Relative paths
                          resolve from the folder you ran the command in.
  -h, --help              Show this help.

Subcommand:
  validate <file>          Validate an arbitrary CycloneDX document against the
                          same vendored CycloneDX 1.6 schema and NTIA minimum-
                          elements report sbom-rush runs on its own output -
                          for gating vendor-delivered or CI-supplied SBOMs.
                          Standalone-bin only (not reachable via \`rush sbom\`:
                          Rush's command-line.json parameters cannot express a
                          bare positional argument - see README). Takes the
                          same --fail-on-invalid, --json and --json-file
                          flags as above:
                            sbom-rush validate ./third-party.cdx.json
                            sbom-rush validate ./third-party.cdx.json --fail-on-invalid
                            sbom-rush validate ./third-party.cdx.json --json

Behavior:
  Requires \`rush deploy\` to have run first: per scenario, the deploy output is
  expected at common/deploy-<scenario>, or common/deploy when it holds that
  deployment's project. A scenario listing several deploymentProjectNames gets
  one SBOM per deployed project (Rush's rush deploy --project model), keyed
  <scenario>--<project>. Generation reads Rush's v9 workspace lockfile
  (common/temp/pnpm-lock.yaml, or common/temp/<subspace>/pnpm-lock.yaml in a
  repo with subspaces) directly - no pnpm process runs - to describe each
  package the deploy output holds, with the edges its links make. The
  generator (deploy-lockfile-v9) is recorded in the SBOM's metadata. Output: <scenario>.cdx.json per deployment (scoped names
  flatten: @scope/app -> @scope__app) + manifest.json, which merges across runs
  so a scoped run never drops other scenarios' records.

Exit codes: 0 ok · 1 generation/read failure · 2 usage error · 3 invalid SBOM
(with --fail-on-invalid) - the same vocabulary applies to \`validate\`. A
--json-file result that cannot be written exits 1, whatever the run's code was.
`;

/** What `--json-file` writes: the exit code, and the document `--json` prints as `data`. */
export interface ResultEnvelope {
  status: 'success' | 'failure';
  exitCode: number;
  /** The `--json` document, or `null` when the run stopped before it had one. */
  data: unknown;
  /** Why the run stopped before it had a result; present only then. */
  error?: string;
}

/**
 * The file `--json-file` names, resolved from `folder`. Refuses, as a usage error and before
 * any work, a path that already exists (a file, a folder, a link, a dangling link) or whose
 * folder does not exist. `publish` refuses an existing path again at the moment it writes.
 */
function resolveJsonFile(value: string | undefined, folder: string): string | undefined {
  if (value === undefined) return undefined;
  const file = path.resolve(folder, value);
  const parent = path.dirname(file);
  let parentStat: fs.Stats | undefined;
  try {
    parentStat = fs.statSync(parent);
  } catch {
    parentStat = undefined;
  }
  if (!parentStat?.isDirectory()) {
    throw new UsageError(
      `--json-file ${file}: ${parent} is not an existing folder. Create it, or name a file in a folder that exists.`,
    );
  }
  if (fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined) {
    throw new UsageError(
      `--json-file ${file} already exists. A result file is never overwritten: name a new file.`,
    );
  }
  return file;
}

/**
 * Publishes the `--json-file` result, when one was asked for, and returns the exit code to
 * report. `Result: <file>` is left out under `--json`, so stdout stays one JSON document.
 */
function writeJsonFile(
  file: string | undefined,
  envelope: ResultEnvelope,
  json: boolean | undefined,
  stdout: Writable,
  stderr: Writable,
): number {
  if (file === undefined) return envelope.exitCode;
  try {
    publish(file, `${JSON.stringify(envelope, null, 2)}\n`);
  } catch (err) {
    stderr.write(
      `sbom-rush: RESULT_PUBLICATION_FAILED: cannot write the --json-file result ${file}: ` +
        `${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
  if (!json) stdout.write(`Result: ${file}\n`);
  return envelope.exitCode;
}

function envelopeOf(exitCode: number, data: unknown, error?: string): ResultEnvelope {
  return {
    status: exitCode === 0 ? 'success' : 'failure',
    exitCode,
    data,
    ...(error === undefined ? {} : { error }),
  };
}

/** Where a run happens. Every location `run` uses comes from here. */
export interface RunContext {
  /**
   * The folder the command was invoked from. A relative `--target-folder`
   * resolves here, and without `repoRoot` the Rush repository is found by
   * walking up from here.
   */
  invokedFolder: string;
  /**
   * The Rush repository root (the folder that holds rush.json). A relative
   * `--out` and the default output directory resolve here.
   */
  repoRoot?: string;
  /** The folder a relative `validate <file>` resolves against. Default: `invokedFolder`. */
  cwd?: string;
  /** Default: `process.stdout`. */
  stdout?: Writable;
  /** Default: `process.stderr`. */
  stderr?: Writable;
}

/**
 * The one entry point shared by the `sbom-rush` bin and the `rush sbom`
 * plugin: parses argv, runs sbom-rush, writes to the context's streams and
 * resolves to the exit code. It never exits, changes directory or touches
 * the environment, so it can run inside the Rush process.
 * The `validate` verb is detected here before the no-verb `parseArgs` runs,
 * so a bare `sbom-rush validate <file>` never falls through to the
 * generation path's strict (no-positionals) parser.
 */
export async function run(argv: string[], context: RunContext): Promise<number> {
  const stdout = context.stdout ?? process.stdout;
  const stderr = context.stderr ?? process.stderr;
  if (argv[0] === 'validate') {
    return runValidate(argv.slice(1), context.cwd ?? context.invokedFolder, stdout, stderr);
  }

  let values: {
    scenario?: string[];
    'target-folder'?: string;
    out?: string;
    'fail-on-invalid'?: boolean;
    json?: boolean;
    'json-file'?: string;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        scenario: { type: 'string', multiple: true },
        'target-folder': { type: 'string' },
        out: { type: 'string' },
        'fail-on-invalid': { type: 'boolean' },
        json: { type: 'boolean' },
        'json-file': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (err) {
    stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    return 2;
  }

  if (values.help) {
    stdout.write(HELP);
    return 0;
  }

  let jsonFile: string | undefined;
  try {
    jsonFile = resolveJsonFile(values['json-file'], context.invokedFolder);
  } catch (err) {
    stderr.write(`sbom-rush: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  let exitCode: number;
  let data: unknown = null;
  let failure: string | undefined;
  try {
    const outcome = runSbom({
      cwd: context.invokedFolder,
      ...(context.repoRoot === undefined ? {} : { repoRoot: context.repoRoot }),
      scenarios: values.scenario,
      targetFolder: values['target-folder'],
      out: values.out,
      failOnInvalid: values['fail-on-invalid'],
    });

    const { results, ...rest } = outcome;
    data = { ...rest, results: results.map(({ bom: _bom, ...r }) => r) };
    if (values.json) {
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    } else {
      for (const result of outcome.results) {
        if (result.error) {
          stdout.write(`✗ ${result.scenario}: ${result.error}\n`);
          continue;
        }
        stdout.write(
          `✓ ${result.scenario} → ${result.outFile} (${result.componentCount} components, ` +
            `generator ${result.generator}, schema ${result.valid ? 'VALID' : 'INVALID'}, ` +
            `NTIA minimum elements ${result.ntia?.satisfied ? 'satisfied' : 'not satisfied'})\n`,
        );
        for (const note of result.notes ?? []) stdout.write(`    note: ${note}\n`);
        if (result.valid === false) {
          for (const error of result.validationErrors ?? []) stdout.write(`    schema: ${error}\n`);
        }
        for (const field of result.ntia?.fields ?? []) {
          if (!field.present) stdout.write(`    NTIA gap: ${field.field} - ${field.detail}\n`);
        }
      }
      const missing = outcome.results.filter((result) => result.deployOutputMissing).length;
      if (missing > 0 && values.scenario === undefined && values['target-folder'] === undefined) {
        const total = outcome.results.length;
        stdout.write(
          `${missing} of ${total} deployment${total === 1 ? '' : 's'} ${missing === 1 ? 'has' : 'have'} ` +
            `no deploy output in this checkout. A bare \`rush sbom\` expects every scenario deployed; ` +
            `a job that deploys one app runs \`rush sbom --scenario <name>\`.\n`,
        );
      }
      stdout.write(`manifest: ${path.join(outcome.outDir, 'manifest.json')}\n`);
    }
    exitCode = outcome.exitCode;
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
    stderr.write(`sbom-rush: ${failure}\n`);
    exitCode = err instanceof UsageError ? 2 : 1;
  }
  return writeJsonFile(jsonFile, envelopeOf(exitCode, data, failure), values.json, stdout, stderr);
}

/**
 * `sbom-rush validate <file>`: runs the already-public {@link validateCycloneDx}
 * and {@link ntiaMinimumElements} against an arbitrary CycloneDX document, so
 * adopters can gate third-party/vendor-supplied SBOMs with the same machinery
 * sbom-rush trusts for its own output (plan 012). Deliberately independent of
 * `findRushRepo` - validating a file needs no Rush repository at all.
 *
 * Exit-code mapping stays in the family's 0/1/2/3 vocabulary (see HELP):
 *   - schema valid                              -> 0 (NTIA gaps are reported,
 *                                                      never fatal - same as
 *                                                      generation's contract)
 *   - schema invalid, no --fail-on-invalid       -> 0 (report only)
 *   - schema invalid, with --fail-on-invalid     -> 3 (the gate)
 *   - missing/extra <file> arg, unknown flag     -> 2 (usage, via UsageError)
 *   - file unreadable or not valid JSON          -> 1 (runtime)
 */
function runValidate(argv: string[], cwd: string, stdout: Writable, stderr: Writable): number {
  let values: { 'fail-on-invalid'?: boolean; json?: boolean; 'json-file'?: string; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'fail-on-invalid': { type: 'boolean' },
        json: { type: 'boolean' },
        'json-file': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (err) {
    stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    return 2;
  }

  if (values.help) {
    stdout.write(HELP);
    return 0;
  }

  let jsonFile: string | undefined;
  try {
    jsonFile = resolveJsonFile(values['json-file'], cwd);
  } catch (err) {
    stderr.write(`sbom-rush validate: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  let exitCode: number;
  let data: unknown = null;
  let failure: string | undefined;
  try {
    if (positionals.length === 0) {
      throw new UsageError(
        'sbom-rush validate: missing <file> argument. Usage: sbom-rush validate <file> [--fail-on-invalid] [--json] [--json-file <file>]',
      );
    }
    if (positionals.length > 1) {
      throw new UsageError(
        `sbom-rush validate: expected exactly one <file> argument, got ${positionals.length} (${positionals.join(', ')})`,
      );
    }

    const filePath = path.resolve(cwd, positionals[0]!);
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      // Read failures (missing file, permission denied, a directory instead
      // of a file, ...) are runtime/1, not usage/2 - the argument itself was
      // well-formed, the filesystem just couldn't deliver it.
      throw new Error(
        `sbom-rush validate: cannot read "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    let bom: unknown;
    try {
      bom = JSON.parse(raw) as unknown;
    } catch (err) {
      throw new Error(
        `sbom-rush validate: "${filePath}" is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    const { valid, errors } = validateCycloneDx(bom);
    const ntia = ntiaMinimumElements(bom);

    data = { file: filePath, valid, errors, ntia };
    if (values.json) {
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    } else {
      stdout.write(`${filePath}: schema ${valid ? 'VALID' : 'INVALID'} (CycloneDX 1.6)\n`);
      for (const error of errors) stdout.write(`    schema: ${error}\n`);
      stdout.write(`NTIA minimum elements ${ntia.satisfied ? 'satisfied' : 'not satisfied'}\n`);
      for (const field of ntia.fields) {
        if (!field.present) stdout.write(`    NTIA gap: ${field.field} - ${field.detail}\n`);
      }
    }

    exitCode = !valid && values['fail-on-invalid'] ? 3 : 0;
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
    stderr.write(`${failure}\n`);
    exitCode = err instanceof UsageError ? 2 : 1;
  }
  return writeJsonFile(jsonFile, envelopeOf(exitCode, data, failure), values.json, stdout, stderr);
}
