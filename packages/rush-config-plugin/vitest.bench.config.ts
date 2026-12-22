import codspeed from '@codspeed/vitest-plugin';
import { defineConfig } from 'vitest/config';

// The speed benchmarks (`rushx bench`), which CodSpeed reports and nothing gates on. A config of
// their own, so the unit suite never loads the CodSpeed plugin.
export default defineConfig({
  plugins: [codspeed()],
  test: {
    benchmark: { include: ['src/**/*.bench.ts'] },
  },
  cacheDir: './temp/vite',
});
