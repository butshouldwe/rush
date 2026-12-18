import path from 'node:path';
import { runCommandStage, type CommandReport } from './commandStage.js';
import type { ProcessRunner, StageOutcome } from './stages.js';

/** Where the post-create command's output goes, relative to the worktree:
 * under common/temp, which Rush repositories ignore. */
export const POST_CREATE_LOG = path.join(
  'common',
  'temp',
  'rush-worktree-plugin',
  'post-create.log',
);

/** What the post-create stage ran, for the JSON report. */
export type PostCreateReport = CommandReport;

/**
 * Run the options file's `postCreate.command` in the new worktree, as
 * `runCommandStage` runs a command: from its argument array, with no shell. A
 * program given as a relative path resolves against the worktree. The output
 * goes to {@link POST_CREATE_LOG}.
 */
export function runPostCreate(
  worktreePath: string,
  command: readonly string[],
  timeoutSeconds: number,
  exec: ProcessRunner,
): { outcome: StageOutcome; report: PostCreateReport } {
  return runCommandStage(
    {
      stage: 'post-create',
      command,
      cwd: worktreePath,
      log: path.join(worktreePath, POST_CREATE_LOG),
      timeoutSeconds,
      timeoutKey: 'postCreate.timeoutSeconds',
      afterFailure:
        'the worktree is kept; fix the command and re-run create, which converges and runs it again',
    },
    exec,
  );
}
