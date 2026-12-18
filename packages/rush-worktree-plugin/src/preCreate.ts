import { createHash } from 'node:crypto';
import path from 'node:path';
import { runCommandStage, type CommandReport } from './commandStage.js';
import type { ProcessRunner, StageOutcome } from './stages.js';

/** The folder of pre-create logs, relative to the source checkout: under
 * common/temp, which Rush repositories ignore. */
export const PRE_CREATE_LOG_DIR = path.join('common', 'temp', 'rush-worktree-plugin', 'pre-create');

/**
 * The variables the pre-create command gets on top of the environment create
 * runs in. None starts with `RUSH_`: Rush stops with an error when it finds a
 * `RUSH_` variable it does not know (EnvironmentConfiguration.validate), so a
 * check that runs `rush` would fail on them.
 */
export const PRE_CREATE_ENV = {
  /** The branch the create is for; create sets it only for a branch. */
  branch: 'WORKTREE_RUSH_BRANCH',
  /** A detached worktree's `--name`; create sets it only for a detached worktree. */
  name: 'WORKTREE_RUSH_NAME',
  /** The commit a detached worktree checks out, as a full object id; set with `name`. */
  commit: 'WORKTREE_RUSH_COMMIT',
  /** The worktree's path, which a new create has not made yet. */
  worktreePath: 'WORKTREE_RUSH_PATH',
} as const;

/** What a pre-create check runs for: a branch, or a detached worktree's name and commit. */
export type PreCreateSubject = { branch: string } | { name: string; commit: string };

/** What the pre-create stage ran, for the JSON report. */
export type PreCreateReport = CommandReport;

/** The longest log file name kept as the branch spells it, in bytes. File
 * systems cap a name at 255 bytes, and git allows longer branches: each of
 * their path segments fits, but joined into one name they would not. */
const LOG_NAME_MAX_BYTES = 200;

/**
 * The log of one branch's pre-create check, in the source checkout. One file
 * per branch, so creates of different branches running at once never write
 * to the same log. Every "/" of the branch becomes "~", a character
 * validateBranchName refuses in a branch name, so no two branches share a
 * file and every log sits in the one folder. A name longer than
 * {@link LOG_NAME_MAX_BYTES} keeps its start and ends in a hash of the whole
 * branch, so it still fits and still differs from every other branch's.
 */
export function preCreateLogFor(sourceRoot: string, branch: string, detached = false): string {
  const flat = branch.replaceAll('/', '~');
  let name = flat;
  if (Buffer.byteLength(flat) > LOG_NAME_MAX_BYTES) {
    const hash = createHash('sha256').update(branch).digest('hex').slice(0, 16);
    let kept = '';
    for (const char of flat) {
      if (Buffer.byteLength(kept + char) > LOG_NAME_MAX_BYTES - hash.length - 1) break;
      kept += char;
    }
    name = `${kept}-${hash}`;
  }
  // A detached worktree's name takes a branch's place in the layout path, so
  // its log goes in a folder of its own rather than share one with a branch.
  return path.join(
    sourceRoot,
    PRE_CREATE_LOG_DIR,
    ...(detached ? ['detached'] : []),
    `${name}.log`,
  );
}

/**
 * Run the options file's `preCreate.command` in the source checkout, before
 * create fetches or writes anything, as `runCommandStage` runs a command: from
 * its argument array, with no shell. A program given as a relative path
 * resolves against the source checkout. The output goes to
 * {@link preCreateLogFor}; the branch, or a detached worktree's name and
 * commit, and the worktree path arrive as {@link PRE_CREATE_ENV}.
 */
export function runPreCreate(
  sourceRoot: string,
  subject: PreCreateSubject,
  worktreePath: string,
  command: readonly string[],
  timeoutSeconds: number,
  exec: ProcessRunner,
): { outcome: StageOutcome; report: PreCreateReport } {
  return runCommandStage(
    {
      stage: 'pre-create',
      command,
      cwd: sourceRoot,
      log:
        'branch' in subject
          ? preCreateLogFor(sourceRoot, subject.branch)
          : preCreateLogFor(sourceRoot, subject.name, true),
      timeoutSeconds,
      timeoutKey: 'preCreate.timeoutSeconds',
      env: {
        ...('branch' in subject
          ? { [PRE_CREATE_ENV.branch]: subject.branch }
          : { [PRE_CREATE_ENV.name]: subject.name, [PRE_CREATE_ENV.commit]: subject.commit }),
        [PRE_CREATE_ENV.worktreePath]: worktreePath,
      },
      afterFailure:
        'nothing was fetched or created; fix what it reports and re-run create, or skip the check once with --no-pre-create',
    },
    exec,
  );
}
