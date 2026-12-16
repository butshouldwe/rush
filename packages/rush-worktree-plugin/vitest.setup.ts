import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach } from 'vitest';
import { realTmpDir } from './src/testing/realTmpDir.js';

// The engine lookup (src/rushEngine.ts) reuses the first `rush` on PATH when
// it is the @microsoft/rush launcher and can start the requested version
// without installing it. A developer's global Rush would then decide which
// engine a test sees, so every test starts with a `rush` first on PATH that
// is not a launcher. A test of that rung passes its own env.
const stubFolder = realTmpDir('rush-worktree-stub-path-');
const stub = 'not the @microsoft/rush launcher: a stub from vitest.setup.ts';
fs.writeFileSync(path.join(stubFolder, 'rush'), `#!/bin/sh\necho "${stub}" >&2\nexit 127\n`, {
  mode: 0o755,
});
fs.writeFileSync(path.join(stubFolder, 'rush.cmd'), `@echo ${stub} 1>&2\r\n@exit /b 127\r\n`);
const pathKey = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
let savedPath: string | undefined;

// Under `rush test`, Rush sets RUSH_INVOKED_FOLDER for custom-command context.
// The worktree-rush bin starts repo discovery there (correct in production),
// and a bin a test spawns inherits it, so clear it before each unit test:
// tests drive discovery through the run context or the child's cwd.
beforeEach(() => {
  delete process.env.RUSH_INVOKED_FOLDER;
  savedPath = process.env[pathKey];
  process.env[pathKey] = savedPath ? `${stubFolder}${path.delimiter}${savedPath}` : stubFolder;
});

afterEach(() => {
  if (savedPath === undefined) delete process.env[pathKey];
  else process.env[pathKey] = savedPath;
});

afterAll(() => fs.rmSync(stubFolder, { recursive: true, force: true }));
