import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { findRushRepo } from './rushRepo.js';
import { DEFAULT_PASS_TIMEOUT_MS, scanPooled } from './scan.js';
import { parseConcurrency } from './engine.js';
import { guardDefaultReportDir, ScopeConflictError, writeReports } from './report.js';
import { FallowRushError } from './errors.js';
import { fallowMcpBin, fallowVersion } from './fallowBin.js';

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
                          package.json changed. Dupes and health are not
                          computed. Cannot be combined with --changed-since.
  --project <name>        Narrow to the named Rush project(s). Repeatable.
                          Narrows project rollups, aggregate counts, and the
                          --fail-on-findings gate; monorepo-wide dupes/health
                          and the root pass are unaffected. The rollup records
                          the filter in "projectsFilter".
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
  --json                  Print the rollup JSON on stdout. Note:
                          \`rush fallow-report --json\` is polluted by Rush's own banner - for
                          machine consumption exec the autoinstaller bin
                          directly or read <report-dir>/monorepo.json.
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
     a pass ran past --pass-timeout (FALLOW_RUSH_TIMEOUT), a pass's findings
     do not add up to fallow's total (FALLOW_RUSH_ACCOUNTING_MISMATCH), or
     the scan/report failed
  2  usage/config error, or fallow could not apply --changed-since or
     --base (FALLOW_RUSH_REF_NOT_APPLIED)
  3  findings with --fail-on-findings (with --base: introduced findings)
`;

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

/** The degraded passes listed on stderr. An uninstalled checkout degrades nearly every project
 * pass, so the rest are counted and left to the report. */
const DEGRADED_SHOWN = 10;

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

  let values: {
    'changed-since'?: string;
    base?: string;
    project?: string[];
    report?: string;
    out?: string;
    concurrency?: string;
    'pass-timeout'?: string;
    'fail-on-findings'?: boolean;
    json?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        'changed-since': { type: 'string' },
        base: { type: 'string' },
        project: { type: 'string', multiple: true },
        report: { type: 'string' },
        out: { type: 'string' },
        concurrency: { type: 'string' },
        'pass-timeout': { type: 'string' },
        'fail-on-findings': { type: 'boolean' },
        json: { type: 'boolean' },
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

  if (values.out !== undefined && values.report !== undefined) {
    stderr.write(
      `fallow-rush: --out and --report cannot both be given (--report is a deprecated alias of --out) - pick one.\n\n${HELP}`,
    );
    return 2;
  }

  if (values.base !== undefined && values['changed-since'] !== undefined) {
    stderr.write(
      'fallow-rush: --base and --changed-since cannot both be given: --base already limits the ' +
        `report to what the change introduces - pick one.\n\n${HELP}`,
    );
    return 2;
  }

  let concurrency: number;
  let passTimeoutMs: number;
  try {
    concurrency = parseConcurrency(values.concurrency ?? context.parallelism);
    passTimeoutMs = parsePassTimeout(values['pass-timeout']);
  } catch (err) {
    stderr.write(`fallow-rush: ${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    return 2;
  }

  // findRushRepo + argv-shaped problems are usage/config errors (exit 2);
  // once we're inside a real Rush repo with valid args, failures are
  // scan/report runtime failures (exit 1) - split from the block below so
  // the two error classes don't get conflated.
  let repo: ReturnType<typeof findRushRepo>;
  try {
    repo = findRushRepo(context.repoRoot ?? context.invokedFolder);
  } catch (err) {
    stderr.write(`fallow-rush: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const output = values.out ?? values.report;
  const explicitOut = output !== undefined;
  try {
    const reportDir =
      output !== undefined
        ? path.resolve(repo.rushJsonFolder, output)
        : path.join(repo.rushJsonFolder, 'common', 'temp', 'fallow-rush');
    if (!explicitOut) guardDefaultReportDir(reportDir);
    const rollup = await scanPooled(
      repo,
      { changedSince: values['changed-since'], base: values.base, projects: values.project },
      {
        concurrency,
        passTimeoutMs,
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
    writeReports(rollup, reportDir, { explicitOut });
    const degraded = rollup.monorepo.degraded ?? [];
    if (degraded.length > 0) {
      const shown = degraded.slice(0, DEGRADED_SHOWN);
      const more = degraded.length - shown.length;
      stderr.write(
        `fallow-rush: Fallow reports a degraded analysis in ${degraded.length} place(s):\n` +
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
      }
      stdout.write(`reports: ${terminalText(reportDir)}\n`);
    }
    return values['fail-on-findings'] &&
      (rollup.monorepo.totalFindings > 0 || rollup.monorepo.unsupported.length > 0)
      ? 3
      : 0;
  } catch (err) {
    if (err instanceof FallowRushError) {
      stderr.write(`fallow-rush: ${err.code}: ${terminalText(err.message)}\n`);
      return err.exitCode;
    }
    stderr.write(
      `fallow-rush: ${terminalText(err instanceof Error ? err.message : String(err))}\n`,
    );
    return err instanceof ScopeConflictError ? 2 : 1;
  }
}
