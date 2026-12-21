import { defineConfig } from 'vitest/config';

// Speed benchmarks (`rushx bench`), kept in their own config so `vitest run` runs unit tests only.
export default defineConfig({
  test: {
    benchmark: { include: ['src/**/*.bench.ts'] },
  },
});
