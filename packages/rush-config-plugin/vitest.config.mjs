export default {
  test: {
    include: ['tests/**/*.test.mjs'],
    setupFiles: ['./vitest.setup.mjs'],
    // The family's test budget, the same in every plugin (docs/family-conventions.md). Tests that
    // drive real git repositories and the fallow and oxfmt binaries have run past vitest's 5 s
    // default on loaded machines, with Rush running other suites at the same time, before any
    // assertion ran. A hang still fails, after 30 s.
    testTimeout: 30_000,
  },
  cacheDir: './temp/vite',
};
