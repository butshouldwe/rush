import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  // CommonJS on purpose: Rush loads a plugin's entryPoint with require(), and require() of an ES
  // module needs Node 22.12 or later, while this family supports every Node 22.
  format: 'cjs',
  platform: 'node',
  dts: true,
  clean: true,
  // Suppress the benign 'TS7 API is experimental' notice so builds are
  // warning-free and therefore Rush-build-cacheable (real warnings still fail
  // via tsdown's default --fail-on-warn).
  logLevel: 'error',
});
