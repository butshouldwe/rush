import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    // The programmatic API, the worktree-rush bin and the SessionStart hook.
    entry: ['src/index.ts', 'src/cli.ts', 'src/hook.ts'],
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
    // bundle is CommonJS. It imports dist/index.mjs at run time.
    entry: { plugin: 'src/plugin.ts' },
    format: 'cjs',
    platform: 'node',
    dts: false,
    clean: false,
    logLevel: 'error',
  },
]);
