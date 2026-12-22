/**
 * Contract tests against the rush-lib this repo runs: the copy the checked-in installer
 * (`common/scripts/install-run-rush.js`) places under `common/temp/install-run`.
 *
 * Failure class: a Rush upgrade changes `IRushPlugin`, `RushSession.hooks.runGlobalCustomCommand`,
 * `IGlobalCommand`, `RushConfiguration`'s eager `rushConfigurationJson` vs lazy `projects`
 * initialization, plugin options loading, or `AlreadyReportedError` exit-code preservation while
 * synthetic unit tests keep passing.
 *
 * Each fact is checked on the real installed `rush-lib` and also driven into failure on a copy
 * with that one fact removed, so a vacuous check fails immediately.
 *
 * `_phase:test` has the build cache disabled (`config/rush-project.json`) so a changed
 * `rushVersion` always re-runs this suite.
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
    fact: 'IRushPlugin.apply receives (rushSession: RushSession, rushConfiguration: RushConfiguration)',
    holds: ({ dts }) =>
      has(
        bodyOf(dts, /interface IRushPlugin\b/),
        /\bapply\(rushSession: RushSession, rushConfiguration: RushConfiguration\): void;/,
      ),
    remove: dtsOnly((dts) =>
      dts.replaceAll(
        'apply(rushSession: RushSession, rushConfiguration: RushConfiguration): void;',
        'apply(rushSession: RushSession): void;',
      ),
    ),
  },
  {
    id: 2,
    fact: 'RushSession exposes hooks.runGlobalCustomCommand HookMap and getLogger(name)',
    holds: ({ dts }) =>
      has(bodyOf(dts, /class RushSession\b/), /\breadonly hooks: RushLifecycleHooks;/) &&
      has(bodyOf(dts, /class RushSession\b/), /\bgetLogger\(name: string\): ILogger;/) &&
      has(
        bodyOf(dts, /class RushLifecycleHooks\b/),
        /\breadonly runGlobalCustomCommand: HookMap<AsyncSeriesHook<IGlobalCommand>>;/,
      ),
    remove: dtsOnly((dts) =>
      dts.replaceAll(
        'readonly runGlobalCustomCommand: HookMap<AsyncSeriesHook<IGlobalCommand>>;',
        'readonly runGlobalCustomCommand: AsyncSeriesHook<IGlobalCommand>;',
      ),
    ),
  },
  {
    id: 3,
    fact: 'IGlobalCommand has setHandled() and getCustomParametersByLongName(longName) which skips shell execution when handled',
    holds: ({ dts, bundle }) =>
      has(
        bodyOf(dts, /interface IGlobalCommand\b/),
        /\bgetCustomParametersByLongName<TParameter extends CommandLineParameter>\(longName: string\): TParameter;/,
      ) &&
      has(bodyOf(dts, /interface IGlobalCommand\b/), /\bsetHandled\(\): void;/) &&
      /if \(this\.#isHandled\) \{\s*return;\s*\}/.test(bundle),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll('if (this.#isHandled) {', 'if (this.#neverHandled) {'),
    ),
  },
  {
    id: 4,
    fact: 'getCustomParametersByLongName throws when asked for an undeclared parameter name',
    holds: ({ bundle }) =>
      has(
        bodyOf(bundle, /getCustomParametersByLongName\(longName\)/),
        /if \(!parameter\) \{\s*throw new Error\(`The command "\$\{this\.actionName\}" does not have a custom parameter with long name "\$\{longName\}"\.`\);/,
      ),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'does not have a custom parameter with long name',
        'returned undefined for parameter',
      ),
    ),
  },
  {
    id: 5,
    fact: 'RushConfiguration eagerly exposes rushJsonFolder and rushConfigurationJson while lazily initializing projects and projectsByName',
    holds: ({ dts, bundle }) => {
      const rushCfg = bodyOf(dts, /class RushConfiguration\b/);
      return (
        has(rushCfg, /\breadonly rushJsonFolder: string;/) &&
        has(rushCfg, /\breadonly rushConfigurationJson: IRushConfigurationJson;/) &&
        has(rushCfg, /\bget projectsByName\(\): ReadonlyMap<string, RushConfigurationProject>;/) &&
        /this\.rushConfigurationJson = rushConfigurationJson;/.test(bundle) &&
        /get projectsByName\(\) \{\s*if \(!this\.#projectsByName\) \{\s*this\.#initializeAndValidateLocalProjects\(\);/.test(
          bundle,
        )
      );
    },
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'this.rushConfigurationJson = rushConfigurationJson;',
        'this._rawRushConfig = rushConfigurationJson;',
      ),
    ),
  },
  {
    id: 6,
    fact: 'RushConfigurationProject exposes packageName, projectFolder, projectRelativeFolder, reviewCategory, shouldPublish, and packageJson',
    holds: ({ dts }) => {
      const proj = bodyOf(dts, /class RushConfigurationProject\b/);
      return (
        has(proj, /\breadonly packageName: string;/) &&
        has(proj, /\breadonly projectFolder: string;/) &&
        has(proj, /\breadonly projectRelativeFolder: string;/) &&
        has(proj, /\breadonly reviewCategory: string \| undefined;/) &&
        has(proj, /\bget shouldPublish\(\): boolean;/) &&
        has(proj, /\bget packageJson\(\): IPackageJson;/)
      );
    },
    remove: dtsOnly((dts) =>
      dts.replaceAll('readonly projectRelativeFolder: string;', 'readonly relativeFolder: string;'),
    ),
  },
  {
    id: 7,
    fact: 'AutoinstallerPluginLoader returns {} when options file is absent and manifest omits optionsSchema',
    holds: ({ bundle }) =>
      /if \([\w$.]+FileSystem\.isFileDoesNotExistError\(e\)\) \{\s*if \(optionsSchema\) \{[\s\S]{0,250}?\}[\s\S]{0,40}?else \{\s*return \{\};\s*\}/.test(
        bundle,
      ) &&
      /_getPluginOptionsJsonFilePath\(\) \{\s*return [\w$.]+join\(this\._rushConfiguration\.rushPluginOptionsFolder, `\$\{this\.pluginName\}\.json`\);/.test(
        bundle,
      ),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll('${this.pluginName}.json', '${this.packageName}.json'),
    ),
  },
  {
    id: 8,
    fact: 'Rush resets process.exitCode to 0 on normal return and preserves process.exitCode without extra ERROR: output on AlreadyReportedError',
    holds: ({ bundle }) =>
      /process\.exitCode = 0;\s*\}\s*catch \(error\) \{\s*this\.#reportErrorAndSetExitCode\(error\);/.test(
        bundle,
      ) &&
      /if \(!\(error instanceof [\w$.]+AlreadyReportedError\)\) \{\s*const prefix = 'ERROR: ';/.test(
        bundle,
      ),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll("const prefix = 'ERROR: ';", "const prefix = 'FATAL: ';"),
    ),
  },
];

const brokenFacts = (text: RushLibText): number[] =>
  FACTS.filter(({ holds }) => !holds(text)).map(({ id }) => id);

describe(`rush-lib ${rushVersion} manifest-lint contract`, () => {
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
