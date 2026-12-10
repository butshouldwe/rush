import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    // The programmatic API and the `sbom-rush` bin.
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
    // The Rush plugin entry point. Rush loads it with require(), so it is
    // CommonJS; it imports the ESM build above on first use.
    entry: { plugin: 'src/plugin.ts' },
    format: 'cjs',
    platform: 'node',
    dts: false,
    clean: false,
    logLevel: 'error',
  },
]);
