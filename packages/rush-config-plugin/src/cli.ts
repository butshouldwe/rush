#!/usr/bin/env node
import { run } from './run.js';

// A Rush shell command runs this binary from the repository root and names the folder the
// user typed the command in through RUSH_INVOKED_FOLDER; anywhere else that folder is the cwd.
process.exitCode = await run(process.argv.slice(2), {
  invokedFolder: process.env.RUSH_INVOKED_FOLDER ?? process.cwd(),
});
