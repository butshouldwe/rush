#!/usr/bin/env node
import { run } from './cliMain.js';

// A process started by Rush (a script or hook) carries the folder the user
// ran `rush` in as RUSH_INVOKED_FOLDER; otherwise the user is in cwd.
process.exitCode = await run(process.argv.slice(2), {
  cwd: process.cwd(),
  invokedFolder: process.env.RUSH_INVOKED_FOLDER ?? process.cwd(),
});
