import type { run } from './cliMain.js';

/**
 * The package's own name. Rush requires the plugin as a CommonJS bundle, and
 * the bundle loads the ESM implementation through this self-reference (the
 * package's `exports` map), so the implementation is never bundled twice.
 * Held in a variable so neither the bundler nor the type checker resolves it
 * at build time: the target is `dist/index.mjs`, which the build is producing.
 */
const IMPLEMENTATION = '@butshouldwe/rush-fallow-plugin';

/** Loads `run` from the package's ESM entry point. */
export async function loadRun(): Promise<typeof run> {
  const implementation = (await import(IMPLEMENTATION)) as typeof import('./index.js');
  return implementation.run;
}
