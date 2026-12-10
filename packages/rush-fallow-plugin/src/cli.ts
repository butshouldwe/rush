#!/usr/bin/env node
import { run } from './cliMain.js';
process.exitCode = await run(process.argv.slice(2), {
  invokedFolder: process.env.RUSH_INVOKED_FOLDER ?? process.cwd(),
  parallelism: process.env.RUSH_PARALLELISM,
});
