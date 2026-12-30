/**
 * Contract tests against the rush-lib this repo runs: the copy the checked-in installer
 * (`common/scripts/install-run-rush.js`) places under `common/temp/install-run`.
 *
 * Failure class: a Rush upgrade renames or moves a hook or `getStateHash()` (both `@alpha`), so the
 * plugin silently records nothing, or records a key that is not the one the build cache uses,
 * while every unit test still passes. The plugin depends on these facts, one check each:
 *   1. an execution record has `getStateHash(): string`;
 *   2. the operation graph has `configureIteration` and `beforeLog` hooks;
 *   3. a phased command has `onGraphCreatedAsync`, whose context carries `buildCacheConfiguration`,
 *      and Rush passes the context it created the operations with;
 *   4. the build cache configuration has `buildCacheEnabled` and `getCacheEntryId`, which takes a
 *      project name, a phase name and a state hash;
 *   5. Rush reads every record's state hash before it calls `configureIteration` with the records;
 *   6. Rush builds the telemetry entry from the same records, keyed by operation name;
 *   7. `beforeLog` runs on that entry before it is written;
 *   8. the build cache derives its entry ID with the same call the plugin makes: the project's
 *      package name, the phase name and `getStateHash()`, through `getCacheEntryId`;
 *   9. the build cache is used only when `buildCacheEnabled` is set, which is when the plugin
 *      records a cache entry ID;
 *  10. Rush determines per-operation cacheability from `runner.cacheable`, `projectConfigurations`,
 *      `inputsSnapshot` and `RushProjectConfiguration.getCacheDisabledReason`;
 *  11. a phased command calls `runAnyPhasedCommand` before creating its operations with
 *      `phaseSelection`, which scopes deliberate `Off:` warnings when `phases` is configured.
 *
 * Each check is first driven into its failing state, on a copy of the real files with that one
 * fact removed, so a pattern that stops matching fails here instead of passing everything.
 *
 * The rush-lib under test lives outside this package, so `_phase:test` has the build cache
 * disabled (config/rush-project.json): a cached pass would hide a changed rushVersion.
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

// An unrun check is not a pass: a missing rush-lib fails here instead of skipping.
const { rushVersion, rushLib } = findRushLib();

interface RushLibText {
  /** `dist/rush-lib.d.ts`: the public API, with its release tags. */
  readonly dts: string;
  /** Every `dist/*.js` bundle: rush-lib ships its code as webpack bundles. */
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

/** The body of the first declaration in `source` that matches `declaration`, braces balanced. */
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

/** One fact the plugin relies on, as a check over rush-lib's text. */
interface Fact {
  readonly id: number;
  readonly fact: string;
  readonly holds: (text: RushLibText) => boolean;
  /** Removes the fact from a copy of the text, so the check can be driven into failure. */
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
    fact: 'an execution record has getStateHash(): string',
    holds: ({ dts }) =>
      has(bodyOf(dts, /interface IBaseOperationExecutionResult\b/), /\bgetStateHash\(\): string;/),
    remove: dtsOnly((dts) => dts.replaceAll('getStateHash(): string;', 'getStateHash2(): string;')),
  },
  {
    id: 2,
    fact: 'the operation graph has configureIteration and beforeLog hooks',
    holds: ({ dts }) => {
      const hooks = bodyOf(dts, /class OperationGraphHooks\b/);
      return (
        has(hooks, /readonly configureIteration: SyncHook<\[/) &&
        has(hooks, /readonly beforeLog: SyncHook<ITelemetryData/)
      );
    },
    remove: dtsOnly((dts) => dts.replaceAll('readonly beforeLog:', 'readonly beforeLogEntry:')),
  },
  {
    id: 3,
    fact: 'onGraphCreatedAsync gets the context Rush created the operations with, with buildCacheConfiguration',
    holds: ({ dts, bundle }) =>
      has(
        bodyOf(dts, /class PhasedCommandHooks\b/),
        /readonly onGraphCreatedAsync: AsyncSeriesHook<\[IOperationGraph, IOperationGraphContext\]>/,
      ) &&
      /interface IOperationGraphContext extends ICreateOperationsContext\b/.test(dts) &&
      has(
        bodyOf(dts, /interface ICreateOperationsContext\b/),
        /readonly buildCacheConfiguration: BuildCacheConfiguration \| undefined;/,
      ) &&
      /const createOperationsContext = \{\s*buildCacheConfiguration,/.test(bundle) &&
      /const graphContext = \{\s*\.\.\.createOperationsContext,[\s\S]{0,400}?hooks\.onGraphCreatedAsync\.promise\(graph, graphContext\)/.test(
        bundle,
      ),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'onGraphCreatedAsync.promise(graph, graphContext)',
        'onGraphCreatedAsync.promise(graph)',
      ),
    ),
  },
  {
    id: 4,
    fact: 'BuildCacheConfiguration has buildCacheEnabled and getCacheEntryId(projectName, phaseName, projectStateHash)',
    holds: ({ dts }) => {
      const config = bodyOf(dts, /class BuildCacheConfiguration\b/);
      const options = bodyOf(dts, /interface IGenerateCacheEntryIdOptions\b/);
      return (
        has(config, /readonly buildCacheEnabled: boolean;/) &&
        has(config, /readonly getCacheEntryId: GetCacheEntryIdFunction;/) &&
        /type GetCacheEntryIdFunction = \(options: IGenerateCacheEntryIdOptions\) => string;/.test(
          dts,
        ) &&
        has(options, /\bprojectName: string;/) &&
        has(options, /\bphaseName: string;/) &&
        has(options, /\bprojectStateHash: string;/)
      );
    },
    remove: dtsOnly((dts) =>
      dts.replaceAll('readonly getCacheEntryId:', 'readonly getCacheEntryIdAsync:'),
    ),
  },
  {
    id: 5,
    fact: 'Rush reads every state hash, then calls configureIteration with the records',
    holds: ({ bundle }) =>
      /for \(const record of executionRecords\.values\(\)\) \{\s*record\.getStateHash\(\);\s*\}\s*\}[\s\S]{0,300}?hooks\.configureIteration\.call\(executionRecords,/.test(
        bundle,
      ),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'hooks.configureIteration.call(executionRecords,',
        'hooks.configure(executionRecords,',
      ),
    ),
  },
  {
    id: 6,
    fact: 'the telemetry entry is built from the same records, keyed by operation name',
    holds: ({ bundle }) =>
      /records: executionRecords\s*\}\)/.test(bundle) &&
      has(
        bodyOf(bundle, /function createPhasedTelemetryData\(/),
        /for \(const \[operation, operationResult\] of records\)[\s\S]*?jsonOperationResults\[operation\.name\] = \{/,
      ) &&
      /operationResults: jsonOperationResults\s*\}/.test(bundle),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'jsonOperationResults[operation.name] =',
        'jsonOperationResults[operation.id] =',
      ),
    ),
  },
  {
    id: 7,
    fact: 'beforeLog runs on the telemetry entry before it is written',
    holds: ({ bundle }) =>
      /this\.hooks\.beforeLog\.call\(logEntry\);\s*\}\);\s*telemetry\.log\(logEntry\);/.test(
        bundle,
      ),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'this.hooks.beforeLog.call(logEntry);',
        'this.hooks.afterLog.call(logEntry);',
      ),
    ),
  },
  {
    id: 8,
    fact: "the build cache's entry ID comes from the same getCacheEntryId call the plugin makes",
    holds: ({ bundle }) => {
      const forOperation = bodyOf(bundle, /static forOperation\(executionResult, options\)/);
      return (
        has(forOperation, /project: executionResult\.operation\.associatedProject,/) &&
        has(forOperation, /phaseName: executionResult\.operation\.associatedPhase\.name,/) &&
        has(forOperation, /operationStateHash: executionResult\.getStateHash\(\),/) &&
        has(forOperation, /const cacheId = _getCacheId\(buildCacheOptions\);/) &&
        has(
          bodyOf(bundle, /function _getCacheId\(options\)/),
          /const \{ buildCacheConfiguration, project: \{ packageName \}, operationStateHash, phaseName \} = options;\s*return buildCacheConfiguration\.getCacheEntryId\(\{\s*projectName: packageName,\s*projectStateHash: operationStateHash,\s*phaseName\s*\}\);/,
        )
      );
    },
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'operationStateHash: executionResult.getStateHash(),',
        'operationStateHash: executionResult.getStateHashComponents().hash,',
      ),
    ),
  },
  {
    id: 9,
    fact: 'the build cache is used only when buildCacheEnabled is set',
    holds: ({ bundle }) =>
      /if \(buildCacheConfiguration\?\.buildCacheEnabled\) \{[\s\S]{0,200}?new [\w$.]*CacheableOperationPlugin\(\{/.test(
        bundle,
      ),
    remove: bundleOnly((bundle) =>
      bundle.replaceAll(
        'if (buildCacheConfiguration?.buildCacheEnabled) {',
        'if (buildCacheConfiguration) {',
      ),
    ),
  },
  {
    id: 10,
    fact: 'per-operation cacheability follows runner.cacheable, projectConfigurations, inputsSnapshot and getCacheDisabledReason / getCacheDisabledReasonForProject',
    holds: ({ dts, bundle }) => {
      const rushProjectCfg = bodyOf(dts, /class RushProjectConfiguration\b/);
      const legacyDirectCall =
        /projectConfiguration\.getCacheDisabledReason\(fileHashes\.keys\(\), phaseName, isNoOp\)/.test(
          bundle,
        );
      const v5183StaticCall =
        has(rushProjectCfg, /static getCacheDisabledReasonForProject\(options: \{/) &&
        /getCacheDisabledReasonForProject\(\{\s*projectConfiguration,\s*trackedFileNames: fileHashes\.keys\(\),\s*phaseName,\s*isNoOp: operation\.isNoOp,\s*project: operation\.associatedProject,\s*operationSettings: operation\.settings\s*\}\)/.test(
          bundle,
        ) &&
        /projectConfiguration\.getCacheDisabledReason\(trackedFileNames, phaseName, false\)/.test(
          bundle,
        ) &&
        /operationSettings\?\.operationName === phaseName[\s\S]{0,200}?operationSettings\.outputFolderNames\?\.length === 0/.test(
          bundle,
        );
      return (
        has(bodyOf(dts, /interface IOperationRunner\b/), /\bcacheable: boolean;/) &&
        has(bodyOf(dts, /class Operation\b/), /\brunner: IOperationRunner \| undefined;/) &&
        has(
          bodyOf(dts, /interface ICreateOperationsContext\b/),
          /readonly projectConfigurations: ReadonlyMap<RushConfigurationProject, RushProjectConfiguration>;/,
        ) &&
        has(
          rushProjectCfg,
          /getCacheDisabledReason\(trackedFileNames: Iterable<string>, phaseName: string, isNoOp: boolean\): string \| undefined;/,
        ) &&
        has(
          bodyOf(dts, /interface IOperationGraphIterationOptions\b/),
          /inputsSnapshot\?: IInputsSnapshot;/,
        ) &&
        has(
          bodyOf(dts, /interface IInputsSnapshot\b/),
          /getTrackedFileHashesForOperation\(project: IRushConfigurationProjectForSnapshot, operationName\?: string\): ReadonlyMap<string, string>;/,
        ) &&
        /!record\.operation\.runner\?\.cacheable \|\|\s*buildCacheContext\.cacheDisabledReason/.test(
          bundle,
        ) &&
        (legacyDirectCall || v5183StaticCall)
      );
    },
    remove: dtsOnly((dts) =>
      dts.replaceAll(
        'getCacheDisabledReason(trackedFileNames: Iterable<string>, phaseName: string, isNoOp: boolean): string | undefined;',
        'getCacheDisabledReason2(trackedFileNames: Iterable<string>, phaseName: string, isNoOp: boolean): string | undefined;',
      ),
    ),
  },
  {
    id: 11,
    fact: 'a phased command calls runAnyPhasedCommand before creating operations with phaseSelection',
    holds: ({ dts, bundle }) => {
      if (
        !has(
          bodyOf(dts, /interface ICreateOperationsContext\b/),
          /readonly phaseSelection: ReadonlySet<IPhase>;/,
        )
      ) {
        return false;
      }
      const runAny = bundle.indexOf('runAnyPhasedCommand.promise(this)');
      if (runAny < 0) return false;
      const create = /hooks\.createOperations(?:Async)?\.promise\(new Set\(\), ([\w$]+)\)/.exec(
        bundle.slice(runAny),
      );
      if (!create) return false;
      const [, contextName = ''] = create;
      const declared = new RegExp(`const ${contextName.replaceAll('$', '\\$')} = \\{`);
      return has(
        bodyOf(bundle.slice(runAny, runAny + create.index), declared),
        /\bphaseSelection: /,
      );
    },
    remove: bundleOnly((bundle) =>
      bundle.replaceAll('runAnyPhasedCommand.promise(this)', 'runPhasedCommand.promise(this)'),
    ),
  },
];

/** The facts that do not hold in `text`, by id. */
const brokenFacts = (text: RushLibText): number[] =>
  FACTS.filter(({ holds }) => !holds(text)).map(({ id }) => id);

describe(`rush-lib ${rushVersion} cache-key contract`, () => {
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

  // Each check fails on a copy of rush-lib without its fact, and only that check does, so a
  // pattern that matches nothing cannot pass, and one fact's change is named by its own check.
  it.each(FACTS)('fails without its fact: $fact', ({ id, remove }) => {
    expect(brokenFacts(remove(text))).toEqual([id]);
  });
});
