import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    // The programmatic API.
    entry: ['src/index.ts'],
    format: 'esm',
    platform: 'node',
    dts: true,
    clean: true,
    logLevel: 'error',
  },
  {
    // The Rush plugin entry point. Rush loads plugins with require(), so this
    // one bundle is CommonJS and self-contained.
    entry: { plugin: 'src/plugin.ts' },
    format: 'cjs',
    platform: 'node',
    dts: false,
    clean: false,
    logLevel: 'error',
  },
]);
