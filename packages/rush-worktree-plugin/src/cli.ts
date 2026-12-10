#!/usr/bin/env node
import { run } from './cliMain.js';

// The bin's context: discovery starts where Rush says it was invoked, when a
// Rush process started this one, else in the working directory.
process.exitCode = await run(process.argv.slice(2), {
  invokedFolder: process.env.RUSH_INVOKED_FOLDER ?? process.cwd(),
  cwd: process.cwd(),
});
