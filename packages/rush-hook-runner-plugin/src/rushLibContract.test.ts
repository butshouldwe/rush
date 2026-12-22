/**
 * Contract tests against the rush-lib this repo runs: the copy the checked-in installer
 * (`common/scripts/install-run-rush.js`) places under `common/temp/install-run`.
 *
 * Failure class: a Rush upgrade changes `runGlobalCustomCommand`, `associatedCommands` lazy plugin
 * loading, `AutoinstallerPluginLoader` / `PluginLoaderBase` paths, or `AlreadyReportedError`
 * exit-code handling, breaking `rush pre-commit` / `rush pre-push` / `rush hook-run` or its
 * in-process sibling `globalPlugin` dispatcher while mocked unit tests still pass.
 *
 * Each check is driven into failure on a copy of rush-lib with its fact removed.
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
      dts.replaceAll('readonly runGlobalCustomCommand:', 'readonly runGlobalCommand:'),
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
    fact: 'CustomCommand.runAsync invokes runGlobalCustomCommand.get(this.actionName) and skips shell execution when setHandled() was called',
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
    fact: 'PluginManager initializes only unassociated plugins and plugins whose associatedCommands includes the active commandName',
    holds: ({ bundle }) =>
      /return !pluginLoader\.pluginManifest\.associatedCommands;/.test(bundle) &&
      /return pluginLoader\.pluginManifest\.associatedCommands\?\.includes\(commandName\);/.test(
        bundle,
      ),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'return pluginLoader.pluginManifest.associatedCommands?.includes(commandName);',
        'return true;',
      ),
    ),
  },
  {
    id: 5,
    fact: 'AutoinstallerPluginLoader resolves <autoinstaller>/node_modules/<packageName> and PluginLoaderBase reads <rushPluginOptionsFolder>/<pluginName>.json into new pluginPackage(options)',
    holds: ({ bundle }) =>
      /this\.packageFolder = [\w$.]+\.join\(this\.autoinstaller\.folderFullPath, 'node_modules', this\.packageName\);/.test(
        bundle,
      ) &&
      /this\._rushConfiguration\.rushPluginOptionsFolder, `\$\{this\.pluginName\}\.json`/.test(
        bundle,
      ) &&
      bundle.includes('const plugin = new pluginPackage(options);'),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'const plugin = new pluginPackage(options);',
        'const plugin = pluginPackage.create(options);',
      ),
    ),
  },
  {
    id: 6,
    fact: 'RushConfiguration exposes rushJsonFolder, commonRushConfigFolder, rushPluginOptionsFolder, and repositoryDefaultFullyQualifiedRemoteBranch',
    holds: ({ dts }) => {
      const cfg = bodyOf(dts, /class RushConfiguration\b/);
      return (
        has(cfg, /readonly rushJsonFolder: string;/) &&
        has(cfg, /readonly commonRushConfigFolder: string;/) &&
        has(cfg, /get rushPluginOptionsFolder\(\): string;/) &&
        has(cfg, /get repositoryDefaultFullyQualifiedRemoteBranch\(\): string;/)
      );
    },
    remove: dtsOnly((dts) =>
      dts.replaceAll('get rushPluginOptionsFolder(): string;', 'get pluginOptionsDir(): string;'),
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

describe(`rush-lib ${rushVersion} hook-runner contract`, () => {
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
