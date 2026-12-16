import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { findRushRepo } from './rushRepo.js';
import {
  DEFAULT_PASS_TIMEOUT_MS,
  DEFAULT_STALL_MS,
  scanPooled,
  type ScanStep,
  type StepTiming,
} from './scan.js';
import { parseConcurrency } from './engine.js';
import {
  guardDefaultReportDir,
  guardScopeConflict,
  ScopeConflictError,
  writeReports,
} from './report.js';
import { FallowRushError } from './errors.js';
import { fallowMcpBin, fallowVersion } from './fallowBin.js';
import { publish } from './publish.js';
import type { Rollup } from './types.js';

/** `--timings` names this many of the slowest project passes. HELP reads it, so it comes first. */
const TIMINGS_SLOWEST = 5;

const HELP = `fallow-rush: Fallow codebase intelligence across a Rush monorepo

Usage (via Rush):   rush fallow-report [options]   rush fallow-mcp
Usage (standalone): fallow-rush [options]          fallow-rush mcp

Options:
  --changed-since <ref>   Only report issues in files changed since this git
                          ref (passed through to fallow). If fallow cannot
                          apply the ref (unknown ref, shallow clone), the run
                          fails with exit 2 and writes no report.
  --base <ref>            Introduced-only: report only the findings that the
                          working tree adds relative to the merge base of
                          <ref> and HEAD (fallow audit). Findings the merge
                          base already has are counted as inherited, never
                          reported, so --fail-on-findings gates on new
                          findings only. A ref with no merge base (unknown
                          ref, shallow clone) exits 2 and writes no report.
                          Dependency findings come from projects whose
                          package.json changed. Project passes run only in
                          the projects that hold a changed file; changed
                          files in no project are listed and checked by the
                          root pass. Dupes and health are not computed.
                          Cannot be combined with --changed-since.
  --project <name>        Narrow to the named Rush project(s). Repeatable.
                          Narrows project rollups, aggregate counts, and the
                          --fail-on-findings gate. The root pass still covers
                          the whole repo, for dead code only: dupes and health
                          are not computed. The rollup records the filter in
                          "projectsFilter".
  --out <dir>             Report directory (default: common/temp/fallow-rush;
                          relative paths resolve from the repo root). Writes
                          monorepo.{json,md} + projects/<name>.{json,md}
                          (scoped names flatten: @scope/pkg -> @scope__pkg). A
                          scoped run (--project/--changed-since) that would
                          overwrite a report recorded for a different project
                          scope refuses (exit 2) unless --out is given
                          explicitly - pass a fresh directory, or delete the
                          existing one, to proceed.
  --report <dir>          Deprecated alias of --out (will be removed in a
                          future release). Error (exit 2) if both --out and
                          --report are given.
  --fail-on-findings      Exit 3 when any attributed finding or unsupported
                          Fallow category exists (CI gate; with --project,
                          attributed findings gate selected projects only;
                          with --base, introduced findings only).
  --concurrency <n>       Project passes to run at once: a positive integer,
                          a percentage of the cores ("50%"), or "max".
                          Default: RUSH_PARALLELISM if set, else the core
                          count (less one on Windows), as Rush does.
  --pass-timeout <s>      Seconds each fallow run may take before it is
                          killed and the scan fails (exit 1,
                          FALLOW_RUSH_TIMEOUT). Default: ${DEFAULT_PASS_TIMEOUT_MS / 1000}.
  --stall-timeout <s>     Seconds a fallow run may go with no process in its
                          tree using CPU, starting or exiting, and none
                          running or waiting on a device, before it is
                          killed and run once more. A second stall fails the
                          scan (exit 1, FALLOW_RUSH_TIMEOUT). 0 turns this
                          off. Default: ${DEFAULT_STALL_MS / 1000}. Not on Windows.
  --json                  Print the rollup JSON on stdout. Rush reads --json
                          as --quiet and prints no banner, so stdout holds
                          the JSON alone.
  --json-file <file>      Also write the run result to <file>, a new file, as
                          one JSON document: {status, exitCode, data}, where
                          data is what --json prints (null when the run
                          stopped before it had a result). Prints
                          "Result: <file>" (not with --json). An existing
                          path is refused (exit 2) before anything runs.
                          Relative paths resolve from the folder you ran the
                          command in, not from the Rush root as --out does.
  --timings               Print on stderr how long each step took: the git
                          scope, the engine check, the root pass, the project
                          passes (the slowest ${TIMINGS_SLOWEST} by name) and the report
                          write. Printed when the scan fails, too.
  -h, --help              Show this help.

Subcommand:
  mcp                     Exec fallow's bundled MCP server (stdio passthrough;
                          must be the first argument, remaining args are
                          forwarded to fallow-mcp).
                          Wire-up snippet: see HERMES-WIRING.md in this package.

Scanning is two-pass: a monorepo-aware root pass (reachability: unused
exports/files, cross-package cycles) plus a per-project pass for package.json
dependency hygiene, merged into per-project rollups keyed by rush.json.
The root pass extends the repository's fallow config and treats test files
(*.test.*, *.spec.*, __tests__/ and the like) as entry points.
Every finding fallow counts is mapped, listed as unsupported, or excluded
with a count; a run that cannot account for fallow's total fails. fallow's
native binary is verified once per scan, before any pass runs, and project
passes run in a bounded pool.
Reporting only; fallow's auto-fix is deliberately not exposed.

Exit codes:
  0  ok
  1  fallow failed or returned no usable result (FALLOW_RUSH_ENGINE_ERROR),
     a pass ran past --pass-timeout or stalled twice (FALLOW_RUSH_TIMEOUT),
     a pass's findings
     do not add up to fallow's total (FALLOW_RUSH_ACCOUNTING_MISMATCH), the
     scan/report failed, or the --json-file result could not be written
     (RESULT_PUBLICATION_FAILED, whatever the run's own code was)
  2  usage/config error, or fallow could not apply --changed-since or
     --base (FALLOW_RUSH_REF_NOT_APPLIED)
  3  findings with --fail-on-findings (with --base: introduced findings)
`;

/** `--stall-timeout` in whole seconds, as milliseconds; 0 turns the watch off. */
function parseStallTimeout(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_STALL_MS;
  if (!/^\d+$/.test(raw.trim())) {
    throw new RangeError(
      `invalid --stall-timeout "${raw}": expected a whole number of seconds, or 0 to turn it off`,
    );
  }
  return Number(raw) * 1000;
}

/** `--pass-timeout` in whole seconds, as milliseconds. */
function parsePassTimeout(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_PASS_TIMEOUT_MS;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1) {
    throw new RangeError(
      `invalid --pass-timeout "${raw}": expected a whole number of seconds, at least 1`,
    );
  }
  return Number(raw) * 1000;
}

function isControlCode(code: number): boolean {
  return (
    (code >= 0 && code <= 8) ||
    (code >= 11 && code <= 31) ||
    code === 127 ||
    (code >= 0x80 && code <= 0x9f) // C1 range, incl. CSI (U+009B)
  );
}

/** The degraded analyses listed on stderr, project passes first. An uninstalled checkout degrades
 * nearly every project pass, so the rest are counted and left to the report. */
const DEGRADED_SHOWN = 10;

/** The changed files in no Rush project listed on stdout under `--base`; the rest are counted and
 * left to the report. */
const UNCLAIMED_SHOWN = 10;

function terminalText(text: string): string {
  return [...text.replace(/\r\n|\r|\n/g, ' ')]
    .map((character) => {
      const code = character.charCodeAt(0);
      return isControlCode(code)
        ? `\\x${code.toString(16).toUpperCase().padStart(2, '0')}`
        : character;
    })
    .join('');
}

/** What `--json-file` writes: the exit code, and the rollup `--json` prints as `data`. */
export interface ResultEnvelope {
  status: 'success' | 'failure';
  exitCode: number;
  /** The `--json` rollup, or `null` when the run stopped before it had one. */
  data: Rollup | null;
  /** Why the run stopped before it had a result; present only then. */
  error?: string;
}

/**
 * The file `--json-file` names, resolved from `folder`. Refuses, before any work, a path that
 * already exists (a file, a folder, a link, a dangling link) or whose folder does not exist.
 * `publish` refuses an existing path again at the moment it writes.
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
    throw new Error(
      `--json-file ${file}: ${parent} is not an existing folder. Create it, or name a file in a folder that exists.`,
    );
  }
  if (fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(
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
      `fallow-rush: RESULT_PUBLICATION_FAILED: cannot write the --json-file result ${terminalText(file)}: ` +
        `${terminalText(err instanceof Error ? err.message : String(err))}\n`,
    );
    return 1;
  }
  if (!json) stdout.write(`Result: ${terminalText(file)}\n`);
  return envelope.exitCode;
}

function envelopeOf({ exitCode, data, error }: Outcome): ResultEnvelope {
  return {
    status: exitCode === 0 ? 'success' : 'failure',
    exitCode,
    data,
    ...(error === undefined ? {} : { error }),
  };
}

/**
 * The options `fallow-report` parses. Every one but `help` must also be declared in
 * `command-line.json`, or Rush rejects it before the plugin sees it (a test holds the two equal).
 */
export const REPORT_OPTIONS = {
  'changed-since': { type: 'string' },
  base: { type: 'string' },
  project: { type: 'string', multiple: true },
  report: { type: 'string' },
  out: { type: 'string' },
  concurrency: { type: 'string' },
  'pass-timeout': { type: 'string' },
  'stall-timeout': { type: 'string' },
  'fail-on-findings': { type: 'boolean' },
  json: { type: 'boolean' },
  'json-file': { type: 'string' },
  timings: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

/** The options `fallow-report` takes, as `parseArgs` returns them. */
interface ReportOptions {
  'changed-since'?: string;
  base?: string;
  project?: string[];
  report?: string;
  out?: string;
  concurrency?: string;
  'pass-timeout'?: string;
  'stall-timeout'?: string;
  'fail-on-findings'?: boolean;
  json?: boolean;
  'json-file'?: string;
  timings?: boolean;
  help?: boolean;
}

const STEP_LABELS: Readonly<Record<ScanStep, string>> = {
  'git-scope': 'git scope',
  engine: 'engine check',
  'config-path': 'config path',
  'resolved-config': 'resolved config',
  'root-pass': 'root pass',
  'changed-files': 'changed files',
  'project-pass': 'project pass',
  'project-passes': 'project passes',
  'list-files': 'file list',
  rollup: 'rollup',
};

/** The order `--timings` prints the steps in: the scan's own, whichever step ends first. */
const STEP_ORDER: readonly ScanStep[] = Object.keys(STEP_LABELS) as ScanStep[];

/** `--timings`: each step's wall time on stderr, the project passes as one line. */
function writeTimings(
  stderr: Writable,
  timings: readonly StepTiming[],
  reportsMs: number | undefined,
  totalMs: number,
): void {
  const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;
  const line = (label: string, text: string): string => `  ${label.padEnd(16)} ${text}`;
  const passes = timings.filter(({ step }) => step === 'project-pass');
  const lines: string[] = [];
  const ordered = timings.toSorted(
    (a, b) => STEP_ORDER.indexOf(a.step) - STEP_ORDER.indexOf(b.step),
  );
  for (const timing of ordered) {
    if (timing.step === 'project-pass') continue;
    let text = seconds(timing.ms);
    if (timing.restarted) text += ' (stalled once, started again)';
    if (timing.alongsideRootPass) text += ', alongside the root pass';
    if (timing.step === 'project-passes') {
      const summed = passes.reduce((sum, pass) => sum + pass.ms, 0);
      const slowest = passes.toSorted((a, b) => b.ms - a.ms).slice(0, TIMINGS_SLOWEST);
      text +=
        `: ${timing.passes ?? passes.length} pass(es), at most ${timing.concurrency ?? 1} at once, ` +
        `${seconds(summed)} summed`;
      if (slowest.length > 0) {
        text += `; slowest: ${slowest
          .map(
            (pass) =>
              `${terminalText(pass.project ?? '?')} ${seconds(pass.ms)}` +
              `${pass.restarted ? ' (started again)' : ''}`,
          )
          .join(', ')}`;
      }
    }
    lines.push(line(STEP_LABELS[timing.step], text));
  }
  // A scan that failed inside the pool never reaches its project-passes line: list what ran.
  if (passes.length > 0 && !timings.some(({ step }) => step === 'project-passes')) {
    lines.push(line(STEP_LABELS['project-passes'], `${passes.length} pass(es) finished or failed`));
  }
  if (reportsMs !== undefined) lines.push(line('reports written', seconds(reportsMs)));
  lines.push(line('total', seconds(totalMs)));
  stderr.write(`fallow-rush: timings (wall time)\n${lines.join('\n')}\n`);
}

/** How a report run ended: its exit code, the rollup `--json` prints, and why it stopped early. */
interface Outcome {
  exitCode: number;
  data: Rollup | null;
  error?: string;
}

/**
 * Where a run happens. The caller supplies everything that depends on how the
 * command was started; `run` reads no working directory or environment of its
 * own.
 */
export interface RunContext {
  /**
   * The Rush repository root (the folder that holds rush.json). The Rush
   * plugin passes Rush's own. When it is set, the scan and the default report
   * directory use this repository, and `mcp` starts Fallow's server here.
   */
  repoRoot?: string;
  /**
   * The folder the command was started from. Without `repoRoot`, the
   * repository is found by walking up from here.
   */
  invokedFolder: string;
  /** The `RUSH_PARALLELISM` value, the default for `--concurrency`. */
  parallelism?: string;
  /** Defaults to `process.stdout`. */
  stdout?: Writable;
  /** Defaults to `process.stderr`. */
  stderr?: Writable;
}

/**
 * Parses argv, runs fallow-rush, and resolves to the exit code. Shared by the
 * `fallow-rush` bin and the Rush plugin. It never exits the process, changes
 * its working directory or writes to its environment. The `mcp` subcommand
 * spawns Fallow's bundled server with inherited stdio, so the server talks to
 * the caller's stdin and stdout directly.
 */
export async function run(argv: string[], context: RunContext): Promise<number> {
  const stdout = context.stdout ?? process.stdout;
  const stderr = context.stderr ?? process.stderr;
  if (argv[0] === 'mcp') {
    // Thin exec passthrough to fallow's bundled MCP server: no wrapping, no
    // re-serving — the MCP client speaks to fallow-mcp directly over
    // inherited stdio. Remaining argv is forwarded to fallow-mcp verbatim.
    let bin: string;
    try {
      bin = fallowMcpBin();
    } catch {
      stderr.write(
        'fallow-rush mcp: the pinned fallow engine is not installed next to this plugin. ' +
          "Run any rush command (e.g. `rush update`) to prepare the plugin's autoinstaller, " +
          'then retry. Wiring notes: HERMES-WIRING.md in @butshouldwe/rush-fallow-plugin.\n',
      );
      return 2;
    }
    // bin is fallow-mcp's own `#!/usr/bin/env node` launcher script (see
    // fallowBin.ts): launch it through this process's node (process.execPath)
    // rather than executing it directly, so the shebang isn't relied on
    // (POSIX-only; a direct shell:false spawn of it fails on Windows). Fallow
    // analyzes the folder its server starts in: the repository root when the
    // caller names one, else the caller's own working directory.
    const child = spawn(process.execPath, [bin, ...argv.slice(1)], {
      stdio: 'inherit',
      cwd: context.repoRoot,
    });
    return await new Promise<number>((resolve) => {
      child.on('exit', (code) => resolve(code ?? 1));
      child.on('error', (err) => {
        stderr.write(`fallow-rush mcp: ${err.message}\n`);
        resolve(2);
      });
    });
  }

  let values: ReportOptions;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: REPORT_OPTIONS,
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
    stderr.write(
      `fallow-rush: ${terminalText(err instanceof Error ? err.message : String(err))}\n`,
    );
    return 2;
  }

  const outcome = await report(values, context, stdout, stderr);
  return writeJsonFile(jsonFile, envelopeOf(outcome), values.json, stdout, stderr);
}

/**
 * Checks the options, scans, writes the reports and prints the result. Every failure is written
 * to `stderr` and comes back as an {@link Outcome}, so `--json-file` can record it.
 */
async function report(
  values: ReportOptions,
  context: RunContext,
  stdout: Writable,
  stderr: Writable,
): Promise<Outcome> {
  const usageError = (message: string, withHelp: boolean): Outcome => {
    stderr.write(`fallow-rush: ${message}\n${withHelp ? `\n${HELP}` : ''}`);
    return { exitCode: 2, data: null, error: message };
  };

  if (values.out !== undefined && values.report !== undefined) {
    return usageError(
      '--out and --report cannot both be given (--report is a deprecated alias of --out) - pick one.',
      true,
    );
  }

  if (values.base !== undefined && values['changed-since'] !== undefined) {
    return usageError(
      '--base and --changed-since cannot both be given: --base already limits the ' +
        'report to what the change introduces - pick one.',
      true,
    );
  }

  let concurrency: number;
  let passTimeoutMs: number;
  let stallMs: number;
  try {
    concurrency = parseConcurrency(values.concurrency ?? context.parallelism);
    passTimeoutMs = parsePassTimeout(values['pass-timeout']);
    stallMs = parseStallTimeout(values['stall-timeout']);
  } catch (err) {
    return usageError(err instanceof Error ? err.message : String(err), true);
  }

  // findRushRepo + argv-shaped problems are usage/config errors (exit 2);
  // once we're inside a real Rush repo with valid args, failures are
  // scan/report runtime failures (exit 1) - split from the block below so
  // the two error classes don't get conflated.
  let repo: ReturnType<typeof findRushRepo>;
  try {
    repo = findRushRepo(context.repoRoot ?? context.invokedFolder);
  } catch (err) {
    return usageError(err instanceof Error ? err.message : String(err), false);
  }

  const output = values.out ?? values.report;
  const explicitOut = output !== undefined;
  const timings: StepTiming[] = [];
  const started = performance.now();
  let reportsMs: number | undefined;
  const flushTimings = (): void => {
    if (values.timings) writeTimings(stderr, timings, reportsMs, performance.now() - started);
  };
  try {
    const reportDir =
      output !== undefined
        ? path.resolve(repo.rushJsonFolder, output)
        : path.join(repo.rushJsonFolder, 'common', 'temp', 'fallow-rush');
    if (!explicitOut) guardDefaultReportDir(reportDir);
    // Refuse a scope clash now, from the arguments, rather than after the scan: the same check
    // runs again under the report lock before anything is written.
    const narrowed = values.project !== undefined && values.project.length > 0;
    guardScopeConflict(
      {
        projectsFilter: narrowed ? [...values.project!].toSorted() : null,
        scoped: narrowed || values['changed-since'] !== undefined || values.base !== undefined,
      },
      reportDir,
      { explicitOut },
    );
    const rollup = await scanPooled(
      repo,
      { changedSince: values['changed-since'], base: values.base, projects: values.project },
      {
        concurrency,
        passTimeoutMs,
        stallMs,
        onStall: ({ args, cwd, stallMs: after }) => {
          stderr.write(
            `fallow-rush: fallow ${terminalText(args.join(' '))} stopped making progress in ` +
              `${terminalText(cwd)} (no CPU in its process tree for ${after / 1000} s); ` +
              'killed it and started it again\n',
          );
        },
        ...(values.timings ? { onTiming: (timing: StepTiming) => timings.push(timing) } : {}),
        onEngine: ({ package: used, passedOver }) => {
          if (used === undefined || passedOver === undefined) return;
          stderr.write(
            `fallow-rush: using ${used}: ${passedOver
              .map(({ pkg, reason }) => terminalText(`${pkg} ${reason}`))
              .join('; ')}\n`,
          );
        },
      },
    );
    if (rollup.monorepo.unsupported.length > 0) {
      stderr.write(
        `fallow-rush: unsupported Fallow finding categories: ${rollup.monorepo.unsupported
          .map(({ category, count }) => `${terminalText(category)} (${count})`)
          .join(', ')}\n`,
      );
    }
    const writing = performance.now();
    writeReports(rollup, reportDir, { explicitOut });
    reportsMs = performance.now() - writing;
    const degraded = rollup.monorepo.degraded ?? [];
    if (degraded.length > 0) {
      // A project pass is listed before the root pass. The root pass's entries are notes on the
      // repository's config, and a large repo carries dozens of them on every run; listed first,
      // they pushed a project whose own analysis is degraded out of the lines shown.
      const inProjects = degraded.filter(({ project }) => project !== null);
      const inRoot = degraded.filter(({ project }) => project === null);
      const shown = [...inProjects, ...inRoot].slice(0, DEGRADED_SHOWN);
      const more = degraded.length - shown.length;
      stderr.write(
        `fallow-rush: Fallow reports a degraded analysis in ${degraded.length} place(s) ` +
          `(project passes: ${inProjects.length}, root pass: ${inRoot.length}):\n` +
          shown
            .map(
              ({ project, kind, path: where, message }) =>
                `  ${terminalText(project === null ? 'root pass' : project)}: ` +
                `${terminalText(kind)} at ${terminalText(where)}: ${terminalText(message)}\n`,
            )
            .join('') +
          (more > 0
            ? `  … and ${more} more, listed in ${terminalText(path.join(reportDir, 'monorepo.md'))}\n`
            : ''),
      );
    }

    if (values.json) {
      stdout.write(`${JSON.stringify(rollup, null, 2)}\n`);
    } else {
      const { base } = rollup;
      stdout.write(
        `fallow ${fallowVersion()} · ${rollup.monorepo.totalFindings}` +
          `${base ? ' introduced' : ''} attributed finding(s)` +
          `${rollup.changedSince ? ` since ${terminalText(rollup.changedSince)}` : ''}` +
          `${base ? ` since ${base.mergeBase} (merge base of ${terminalText(base.ref)} and HEAD)` : ''}\n`,
      );
      for (const project of rollup.projects) {
        if (project.findings.length === 0) continue;
        stdout.write(`  ${terminalText(project.project)}: ${project.findings.length}\n`);
        for (const finding of project.findings) {
          stdout.write(`    - [${terminalText(finding.type)}] ${terminalText(finding.detail)}\n`);
        }
      }
      if (rollup.monorepo.rushPlumbing.length > 0) {
        stdout.write(`  (rush plumbing, excluded: ${rollup.monorepo.rushPlumbing.length})\n`);
      }
      const excluded = rollup.monorepo.accounting.projectPasses.excluded;
      if (excluded > 0) {
        stdout.write(
          `  (project passes, excluded under the root config or owned by the root pass: ${excluded})\n`,
        );
      }
      if (base) {
        const { rootPass, projectPasses } = rollup.monorepo.accounting;
        stdout.write(
          `  (inherited from the merge base, not reported: ${rootPass.inherited + projectPasses.inherited})\n`,
        );
        const { scope } = base;
        stdout.write(
          `  (project passes: ${scope.projectPasses.length} of ${rollup.projects.length} project(s), ` +
            `the ones holding a changed file)\n`,
        );
        if (scope.unclaimedFiles.length > 0) {
          const shown = scope.unclaimedFiles.slice(0, UNCLAIMED_SHOWN);
          const more = scope.unclaimedFiles.length - shown.length;
          stdout.write(
            `  (changed files in no Rush project, checked by the root pass only: ${scope.unclaimedFiles.length})\n` +
              shown.map((file) => `    - ${terminalText(file)}\n`).join('') +
              (more > 0
                ? `    … and ${more} more, listed in ${terminalText(path.join(reportDir, 'monorepo.md'))}\n`
                : ''),
          );
        }
      }
      stdout.write(`reports: ${terminalText(reportDir)}\n`);
    }
    const gated =
      values['fail-on-findings'] &&
      (rollup.monorepo.totalFindings > 0 || rollup.monorepo.unsupported.length > 0);
    flushTimings();
    return { exitCode: gated ? 3 : 0, data: rollup };
  } catch (err) {
    flushTimings();
    if (err instanceof FallowRushError) {
      stderr.write(`fallow-rush: ${err.code}: ${terminalText(err.message)}\n`);
      return { exitCode: err.exitCode, data: null, error: `${err.code}: ${err.message}` };
    }
    const message = err instanceof Error ? err.message : String(err);
    stderr.write(`fallow-rush: ${terminalText(message)}\n`);
    return { exitCode: err instanceof ScopeConflictError ? 2 : 1, data: null, error: message };
  }
}
