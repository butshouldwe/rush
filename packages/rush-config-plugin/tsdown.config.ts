import { defineConfig } from 'tsdown';

// tsc emits the ESM package (dist/*.js). This config adds only the Rush plugin entry point:
// Rush loads it with require(), so it is CommonJS, and it imports the ESM implementation
// (dist/run.js) at run time rather than bundling a second copy of it.
export default defineConfig({
  entry: { plugin: 'src/plugin.ts' },
  format: 'cjs',
  platform: 'node',
  outDir: 'dist',
  dts: false,
  clean: false,
  deps: { neverBundle: ['./run.js'] },
  logLevel: 'error',
});
