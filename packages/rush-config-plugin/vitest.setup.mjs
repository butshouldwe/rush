import { beforeEach } from 'vitest';

// Under `rush test`, Rush sets RUSH_INVOKED_FOLDER for custom-command context.
// The `config-rush` bin finds the repository and resolves user-supplied paths
// from it (correct in production), and a CLI a test spawns inherits it, so
// clear it before each unit test: tests drive discovery through the child's
// cwd, and the test that exercises the variable passes it to the child itself.
beforeEach(() => {
  delete process.env.RUSH_INVOKED_FOLDER;
});
