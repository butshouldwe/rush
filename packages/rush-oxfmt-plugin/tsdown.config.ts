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
  {
    // The manifest's second entry, with other command names. Its own block, so
    // it is one self-contained file too rather than a chunk shared with the first.
    entry: { 'plugin-alternate-names': 'src/pluginAlternateNames.ts' },
    format: 'cjs',
    platform: 'node',
    dts: false,
    clean: false,
    logLevel: 'error',
  },
]);
