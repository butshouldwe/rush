import { beforeEach } from 'vitest';

// Under `rush test`, Rush sets RUSH_INVOKED_FOLDER for custom-command context.
// The `fallow-rush` bin consults it for repo discovery (correct in
// production), so clear it before each unit test - tests pass the folder to
// `run` through its context, and the dist smoke that exercises the variable
// sets it explicitly itself.
beforeEach(() => {
  delete process.env.RUSH_INVOKED_FOLDER;
});
