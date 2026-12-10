import { beforeEach } from 'vitest';

// Under `rush test`, Rush sets RUSH_INVOKED_FOLDER for custom-command context.
// The worktree-rush bin starts repo discovery there (correct in production),
// and a bin a test spawns inherits it, so clear it before each unit test:
// tests drive discovery through the run context or the child's cwd.
beforeEach(() => {
  delete process.env.RUSH_INVOKED_FOLDER;
});
