export default {
  test: {
    include: ['tests/**/*.test.mjs'],
    setupFiles: ['./vitest.setup.mjs'],
    // The family's test budget, the same in every plugin (docs/family-conventions.md). Tests that
    // drive real git repositories and the fallow and oxfmt binaries have run past vitest's 5 s
    // default on loaded machines, with Rush running other suites at the same time, before any
    // assertion ran, and a hook that builds such a repository has run past the 10 s hook default.
    // A hang still fails, after 30 s.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
  cacheDir: './temp/vite',
};
