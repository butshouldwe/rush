import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    // The programmatic API and the `fallow-rush` bin.
    entry: ['src/index.ts', 'src/cli.ts'],
    format: 'esm',
    platform: 'node',
    dts: true,
    clean: true,
    // Suppress the benign 'TS7 API is experimental' notice so builds are
    // warning-free and therefore Rush-build-cacheable (real warnings still fail
    // via tsdown's default --fail-on-warn).
    logLevel: 'error',
  },
  {
    // The Rush plugin entry point. Rush loads plugins with require(), so this
    // bundle is CommonJS. It holds only the hook wiring: the implementation
    // stays in the ESM build above and is imported when a command runs.
    entry: { plugin: 'src/plugin.ts' },
    format: 'cjs',
    platform: 'node',
    dts: false,
    clean: false,
    logLevel: 'error',
  },
]);
