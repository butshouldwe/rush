import type * as RushSdk from '@rushstack/rush-sdk';
import { Predicate } from 'effect';
import type { RushLibModule } from './types.js';

/** The Rush API, as `@rushstack/rush-sdk` and `@microsoft/rush-lib` both export it. */
export type RushLib = typeof RushSdk;

/**
 * The Rush engine that checks Rush's own configuration, or why none is available. The built-in
 * `rush:` domains run Rush's own loaders, so they need a Rush. It is never loaded from the
 * repository being read: that would run the repository's code, which reading never does.
 */
export type RushEngine =
  | { readonly available: true; readonly lib: RushLib; readonly version: string }
  | { readonly available: false; readonly reason: string; readonly nextAction: string };

// `Rush` is a class, so a function: Effect's isObject does not admit it.
const isRushLib = (value: unknown): value is RushLib => {
  const rush: unknown = Predicate.isObject(value) ? value.Rush : undefined;
  return (
    (typeof rush === 'function' || Predicate.isObject(rush)) &&
    typeof Reflect.get(rush, 'version') === 'string'
  );
};

/**
 * The Rush that is running this plugin, if any. Before Rush requires a plugin it stores its own
 * `@microsoft/rush-lib` in this global (`RushSdk.ensureInitialized`, called from
 * `PluginLoaderBase.load`); `@rushstack/rush-sdk` reads the same global. Reading it directly
 * needs no dependency on rush-sdk at run time, and never starts a search for another Rush.
 */
export function hostRushLib(): RushLib | undefined {
  const lib: unknown = Reflect.get(globalThis, '___rush___rushLibModule');
  return isRushLib(lib) ? lib : undefined;
}

/** The engine for a client: the Rush API its caller passed, or none. */
export function rushEngine(lib: RushLibModule | undefined): RushEngine {
  if (lib === undefined)
    return {
      available: false,
      reason: 'No Rush is running this command, and none was passed to createClient',
      nextAction:
        'Run it through Rush (rush config-validate), or pass the Rush API to createClient({ rushLib })',
    };
  if (!isRushLib(lib))
    return {
      available: false,
      reason: 'The Rush API passed to createClient has no Rush.version',
      nextAction: 'Pass the @microsoft/rush-lib or @rushstack/rush-sdk module itself',
    };
  return { available: true, lib, version: lib.Rush.version };
}
