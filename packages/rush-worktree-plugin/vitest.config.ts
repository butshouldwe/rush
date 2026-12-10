import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./vitest.setup.ts'],
    // Real-git fixtures with bare remotes, second clones and fetches: under
    // a loaded machine the 5 s default flakes before any assertion runs.
    testTimeout: 15_000,
  },
});
