/**
 * Contract tests against the rush-lib this repo runs: the copy the checked-in installer
 * (`common/scripts/install-run-rush.js`) places under `common/temp/install-run`.
 *
 * Failure class: a Rush upgrade changes how `globalPlugin` commands are dispatched, how
 * `RushConfiguration` / `RushConfigurationProject` expose the in-memory workspace graph, or how
 * `AlreadyReportedError` preserves `process.exitCode`, breaking `rush impact` at runtime while
 * mocked unit tests stay green.
 *
 * Each check is driven into failure on a copy of rush-lib with its fact removed, proving every
 * check matches real code and fails independently.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function findRushLib(): { rushVersion: string; rushLib: string } {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(dir, 'rush.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('no rush.json above this package');
    dir = parent;
  }
  const rushJson = fs.readFileSync(path.join(dir, 'rush.json'), 'utf8');
  const rushVersion = /"rushVersion"\s*:\s*"([^"]+)"/.exec(rushJson)?.[1];
  if (!rushVersion) throw new Error('rush.json has no rushVersion');
  const rushLib = path.join(
    dir,
    'common/temp/install-run',
    `@microsoft+rush@${rushVersion}`,
    'node_modules/@microsoft/rush-lib',
  );
  return { rushVersion, rushLib };
}

const { rushVersion, rushLib } = findRushLib();

interface RushLibText {
  readonly dts: string;
  readonly bundle: string;
}

function readRushLib(): RushLibText {
  const dist = path.join(rushLib, 'dist');
  return {
    dts: fs.readFileSync(path.join(dist, 'rush-lib.d.ts'), 'utf8'),
    bundle: fs
      .readdirSync(dist)
      .filter((file) => file.endsWith('.js'))
      .map((file) => fs.readFileSync(path.join(dist, file), 'utf8'))
      .join('\n'),
  };
}

function bodyOf(source: string, declaration: RegExp): string | undefined {
  const start = source.search(declaration);
  if (start < 0) return undefined;
  let depth = 0;
  for (let i = source.indexOf('{', start); i >= 0 && i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  return source.slice(start);
}

interface Fact {
  readonly id: number;
  readonly fact: string;
  readonly holds: (text: RushLibText) => boolean;
  readonly remove: (text: RushLibText) => RushLibText;
}

const dtsOnly =
  (edit: (dts: string) => string) =>
  ({ dts, bundle }: RushLibText): RushLibText => ({ dts: edit(dts), bundle });
const bundleOnly =
  (edit: (bundle: string) => string) =>
  ({ dts, bundle }: RushLibText): RushLibText => ({ dts, bundle: edit(bundle) });
const has = (source: string | undefined, pattern: RegExp): boolean =>
  source !== undefined && pattern.test(source);

const FACTS: readonly Fact[] = [
  {
    id: 1,
    fact: 'RushLifecycleHooks exposes runGlobalCustomCommand as HookMap<AsyncSeriesHook<IGlobalCommand>>',
    holds: ({ dts }) =>
      has(
        bodyOf(dts, /class RushLifecycleHooks\b/),
        /readonly runGlobalCustomCommand: HookMap<AsyncSeriesHook<IGlobalCommand>>;/,
      ),
    remove: dtsOnly((dts) =>
      dts.replaceAll('readonly runGlobalCustomCommand:', 'readonly runGlobalPluginCommand:'),
    ),
  },
  {
    id: 2,
    fact: 'IGlobalCommand exposes getCustomParametersByLongName and setHandled()',
    holds: ({ dts }) => {
      const cmd = bodyOf(dts, /interface IGlobalCommand extends IRushCommand\b/);
      return (
        has(cmd, /\bgetCustomParametersByLongName<[^>]+>\(longName: string\):/) &&
        has(cmd, /\bsetHandled\(\): void;/)
      );
    },
    remove: dtsOnly((dts) => dts.replaceAll('setHandled(): void;', 'markHandled(): void;')),
  },
  {
    id: 3,
    fact: 'CustomCommand.runAsync invokes runGlobalCustomCommand.get(this.actionName) and returns early when setHandled() was called',
    holds: ({ bundle }) =>
      /const hookForAction = sessionHooks\.runGlobalCustomCommand\.get\(this\.actionName\);\s*if \(hookForAction\) \{[\s\S]{0,200}?await hookForAction\.promise\(this\);\s*\}[\s\S]{0,200}?if \(this\.#isHandled\) \{\s*return;\s*\}/.test(
        bundle,
      ),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll('if (this.#isHandled) {', 'if (this.#wasHandled) {'),
    ),
  },
  {
    id: 4,
    fact: 'PluginManager passes the loaded RushConfiguration in memory to plugin.apply(pluginSession, this.#rushConfiguration)',
    holds: ({ bundle }) => bundle.includes('plugin.apply(pluginSession, this.#rushConfiguration)'),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'plugin.apply(pluginSession, this.#rushConfiguration)',
        'plugin.apply(pluginSession)',
      ),
    ),
  },
  {
    id: 5,
    fact: 'RushConfiguration exposes rushJsonFolder, commonRushConfigFolder, repositoryDefaultFullyQualifiedRemoteBranch, and projects',
    holds: ({ dts }) => {
      const cfg = bodyOf(dts, /class RushConfiguration\b/);
      return (
        has(cfg, /readonly rushJsonFolder: string;/) &&
        has(cfg, /readonly commonRushConfigFolder: string;/) &&
        has(cfg, /get repositoryDefaultFullyQualifiedRemoteBranch\(\): string;/) &&
        has(cfg, /get projects\(\): RushConfigurationProject\[\];/)
      );
    },
    remove: dtsOnly((dts) =>
      dts.replaceAll('readonly rushJsonFolder: string;', 'readonly workspaceRootFolder: string;'),
    ),
  },
  {
    id: 6,
    fact: 'RushConfigurationProject exposes packageName, projectFolder, projectRelativeFolder, dependencyProjects, consumingProjects, tags, and packageJson',
    holds: ({ dts }) => {
      const proj = bodyOf(dts, /class RushConfigurationProject\b/);
      return (
        has(proj, /readonly packageName: string;/) &&
        has(proj, /readonly projectFolder: string;/) &&
        has(proj, /readonly projectRelativeFolder: string;/) &&
        has(proj, /readonly tags: ReadonlySet<string>;/) &&
        has(proj, /get packageJson\(\): IPackageJson;/) &&
        has(proj, /get dependencyProjects\(\): ReadonlySet<RushConfigurationProject>;/) &&
        has(proj, /get consumingProjects\(\): ReadonlySet<RushConfigurationProject>;/)
      );
    },
    remove: dtsOnly((dts) =>
      dts.replaceAll(
        'get consumingProjects(): ReadonlySet<RushConfigurationProject>;',
        'get dependentProjects(): ReadonlySet<RushConfigurationProject>;',
      ),
    ),
  },
  {
    id: 7,
    fact: 'Rush preserves non-zero integer process.exitCode when AlreadyReportedError is thrown',
    holds: ({ bundle }) =>
      /if \(!\(error instanceof [\w$.]*AlreadyReportedError\)\)/.test(bundle) &&
      /const configuredExitCode = process\.exitCode;\s*const numericExitCode = Number\(configuredExitCode\);/.test(
        bundle,
      ),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'const configuredExitCode = process.exitCode;',
        'const configuredExitCode = 1;',
      ),
    ),
  },
];

const brokenFacts = (text: RushLibText): number[] =>
  FACTS.filter(({ holds }) => !holds(text)).map(({ id }) => id);

describe(`rush-lib ${rushVersion} impact contract`, () => {
  it('is installed by the checked-in installer', () => {
    expect(
      fs.existsSync(rushLib),
      `run node common/scripts/install-run-rush.js once so ${rushLib} exists`,
    ).toBe(true);
  });

  const text = readRushLib();

  it.each(FACTS)('holds: $fact', ({ holds }) => {
    expect(holds(text)).toBe(true);
  });

  it.each(FACTS)('fails without its fact: $fact', ({ id, remove }) => {
    expect(brokenFacts(remove(text))).toEqual([id]);
  });
});
