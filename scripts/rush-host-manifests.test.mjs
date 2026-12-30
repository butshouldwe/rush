// Every plugin's rush-plugin-manifest.json and command-line.json load in each Rush the family
// supports, checked by that Rush's own code.
//
// Failure prevented: Rush validates both files at startup, so a field or value the host's schema
// does not know makes every `rush` command in a consumer repository fail, `rush install`
// included. Two ways in: a manifest field that only a later Rush knows, and
// `commandKind: "globalPlugin"` on a Rush older than 5.172.0.
//
// The supported range is the integration matrix in .github/workflows/ci.yml: its lowest pinned
// Rush is the floor and its highest the latest. For each, the repository's own Rush selects and
// installs that version (into the Rush global folder, ~/.rush unless RUSH_GLOBAL_FOLDER says
// otherwise), then:
// 1. In-process, rush-lib's own calls take every plugin's files: the manifest through
//    `JsonFile.loadAndValidate` with `PluginLoaderBase._jsonSchema`, and command-line.json
//    through `CommandLineConfiguration.tryLoadFromFile`. No schema is copied into this repo.
// 2. A sandbox repository registers each plugin that loads only for its own commands, with its
//    files where `rush update` caches them (`AutoinstallerPluginLoader`), and real Rush runs:
//    `rush -h` must list every command (command-line.json loaded), and `rush list` must exit 0
//    (Rush throws a deferred manifest error there; help does not). A plugin with no
//    `associatedCommands` loads on every command, so Rush would install and load it; step 1
//    covers its manifest.
//
// Controls: Rush 5.171.0, the release before `globalPlugin`, refuses every command-line.json
// that uses it, both in-process and as real Rush; and an unknown manifest field fails at the
// floor, in-process and in the sandbox's `rush list`.
//
// Run: node --test scripts/rush-host-manifests.test.mjs (it needs network once per Rush version;
// the installs are cached in the Rush global folder).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseJsonc } from './version-bump.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The newest Rush without the "globalPlugin" command kind (apps/rush CHANGELOG: 5.172.0 added it).
const BELOW_FLOOR = '5.171.0';
const SANDBOXES = path.join(ROOT, 'common', 'temp', 'rush-host-check');

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const compareVersions = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

/** The Rush versions the integration matrix pins, lowest first. */
function matrixRushVersions(ciYaml) {
  const versions = [...ciYaml.matchAll(/^\s*rush-version:\s*'(\d+\.\d+\.\d+)'\s*$/gm)].map(
    (m) => m[1],
  );
  return [...new Set(versions)].sort(compareVersions);
}

const rushJson = parseJsonc(fs.readFileSync(path.join(ROOT, 'rush.json'), 'utf8'));
const hosts = matrixRushVersions(
  fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8'),
);
const FLOOR = hosts[0];
const LATEST = hosts[hosts.length - 1];

/** Every published plugin: its package name and each plugin entry with resolved files. */
const plugins = rushJson.projects
  .filter((p) => p.shouldPublish === true)
  .map((p) => path.join(ROOT, p.projectFolder))
  .filter((folder) => fs.existsSync(path.join(folder, 'rush-plugin-manifest.json')))
  .map((folder) => {
    const manifestPath = path.join(folder, 'rush-plugin-manifest.json');
    const manifest = readJson(manifestPath);
    return {
      packageName: readJson(path.join(folder, 'package.json')).name,
      manifestPath,
      manifest,
      entries: manifest.plugins.map((entry) => ({
        ...entry,
        commandLinePath:
          entry.commandLineJsonFilePath && path.join(folder, entry.commandLineJsonFilePath),
      })),
    };
  });
const withCommandLine = plugins.flatMap((p) =>
  p.entries.filter((e) => e.commandLinePath).map((e) => ({ ...p, entry: e })),
);
const usesGlobalPlugin = (file) =>
  readJson(file).commands.some((c) => c.commandKind === 'globalPlugin');

/** Real Rush, as the repository runs it, in `cwd`. The version selector picks the version. */
function rush(cwd, args) {
  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, 'common', 'scripts', 'install-run-rush.js'), ...args],
    {
      cwd,
      encoding: 'utf8',
      timeout: 300_000,
      // The version selector's bin starts with `#!/usr/bin/env node`: put this Node first so the
      // install lands in the global folder for process.version, where rushLib() looks.
      env: {
        ...process.env,
        PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
      },
    },
  );
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

/**
 * A sandbox Rush repository at `version`. Each plugin in `registered` is laid out the way
 * `rush update` caches it: common/autoinstallers/<autoinstaller>/rush-plugins/<package>/
 * rush-plugin-manifest.json and .../<package>/<plugin>/command-line.json. `editManifest`
 * changes the cached manifest copy (controls only).
 */
function sandbox(name, version, registered = [], editManifest = (m) => m) {
  const root = path.join(SANDBOXES, name);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'common', 'config', 'rush'), { recursive: true });
  const rushConfig = { rushVersion: version, pnpmVersion: rushJson.pnpmVersion, projects: [] };
  fs.writeFileSync(path.join(root, 'rush.json'), `${JSON.stringify(rushConfig, null, 2)}\n`);
  const autoinstaller = path.join(root, 'common', 'autoinstallers', 'rush-plugins');
  fs.mkdirSync(autoinstaller, { recursive: true });
  fs.writeFileSync(
    path.join(autoinstaller, 'package.json'),
    `${JSON.stringify({ name: 'rush-plugins', version: '1.0.0', private: true }, null, 2)}\n`,
  );
  const registrations = [];
  for (const { packageName, manifest, entry } of registered) {
    registrations.push({
      packageName,
      pluginName: entry.pluginName,
      autoinstallerName: 'rush-plugins',
    });
    const store = path.join(autoinstaller, 'rush-plugins', packageName);
    fs.mkdirSync(path.join(store, entry.pluginName), { recursive: true });
    fs.writeFileSync(
      path.join(store, 'rush-plugin-manifest.json'),
      `${JSON.stringify(editManifest(manifest), null, 2)}\n`,
    );
    fs.copyFileSync(entry.commandLinePath, path.join(store, entry.pluginName, 'command-line.json'));
  }
  fs.writeFileSync(
    path.join(root, 'common', 'config', 'rush', 'rush-plugins.json'),
    `${JSON.stringify({ plugins: registrations }, null, 2)}\n`,
  );
  return root;
}

/**
 * rush-lib's own loaders from the Rush `version` that `install-run-rush.js` ran:
 * `common/temp/install-run` when `version` matches the outer repo's `rushVersion`
 * (no selector hop needed), or the Rush global folder when the selector installed it.
 */
function rushLib(version) {
  const installRunFolder = path.join(
    ROOT,
    'common',
    'temp',
    'install-run',
    `@microsoft+rush@${version}`,
    'node_modules',
    '@microsoft',
    'rush-lib',
  );
  const globalFolder = process.env.RUSH_GLOBAL_FOLDER ?? path.join(os.homedir(), '.rush');
  const selectorFolder = path.join(
    globalFolder,
    `node-${process.version}`,
    `rush-${version}`,
    'node_modules',
    '@microsoft',
    'rush-lib',
  );
  const folder = fs.existsSync(path.join(installRunFolder, 'package.json'))
    ? installRunFolder
    : selectorFolder;
  assert.ok(
    fs.existsSync(path.join(folder, 'package.json')),
    `rush-lib ${version} is not installed at ${installRunFolder} or ${selectorFolder}`,
  );
  const load = createRequire(path.join(folder, 'package.json'));
  assert.equal(load('./package.json').version, version, `${folder} is not rush-lib ${version}`);
  const { PluginLoaderBase } = load(
    './lib-commonjs/pluginFramework/PluginLoader/PluginLoaderBase.js',
  );
  const { CommandLineConfiguration } = load('./lib-commonjs/api/CommandLineConfiguration.js');
  const { JsonFile } = load('@rushstack/node-core-library');
  return {
    loadManifest: (file) => JsonFile.loadAndValidate(file, PluginLoaderBase._jsonSchema),
    loadCommandLine: (file) => CommandLineConfiguration.tryLoadFromFile(file),
  };
}

// Associated plugins only: see the header for why the others are not registered in a sandbox.
const sandboxed = withCommandLine.filter(({ entry }) => entry.associatedCommands);

test('the integration matrix pins a floor and a latest Rush, above the release before globalPlugin', () => {
  assert.ok(
    hosts.length >= 2,
    `expected at least two pinned Rush versions in ci.yml, got ${hosts}`,
  );
  assert.ok(
    compareVersions(BELOW_FLOOR, FLOOR) < 0,
    `${BELOW_FLOOR} must be below the floor ${FLOOR}`,
  );
  assert.equal(
    plugins.length,
    rushJson.projects.filter((p) => p.shouldPublish === true).length,
    'every published project is a Rush plugin with a rush-plugin-manifest.json',
  );
  assert.ok(
    sandboxed.length > 0 &&
      withCommandLine.some(({ entry }) => usesGlobalPlugin(entry.commandLinePath)),
  );
});

for (const version of [FLOOR, LATEST]) {
  test(`Rush ${version} loads every plugin's manifest and command-line.json`, async (t) => {
    const root = sandbox(version, version, sandboxed);
    const help = rush(root, ['-h']);
    assert.equal(help.status, 0, help.output);
    assert.match(
      help.output,
      new RegExp(`Rush Multi-Project Build Tool ${version.replaceAll('.', '\\.')}`),
    );

    const lib = rushLib(version);
    await t.test("in-process, with rush-lib's own loaders", () => {
      for (const { manifestPath } of plugins) lib.loadManifest(manifestPath);
      for (const { packageName, entry } of withCommandLine) {
        const loaded = lib.loadCommandLine(entry.commandLinePath);
        assert.ok(loaded, `${packageName}: ${entry.commandLinePath} did not load`);
        assert.equal(
          loaded.commands.size,
          readJson(entry.commandLinePath).commands.length,
          packageName,
        );
      }
    });

    await t.test('as real Rush: rush -h lists every command and rush list exits 0', () => {
      for (const { packageName, entry } of sandboxed) {
        for (const { name } of readJson(entry.commandLinePath).commands) {
          assert.match(
            help.output,
            new RegExp(`(^|[\\s,{])${name}([\\s,}]|$)`, 'm'),
            `${packageName}: rush -h lacks ${name}`,
          );
        }
      }
      const list = rush(root, ['list']);
      assert.equal(list.status, 0, list.output);
    });
  });
}

test(`control: Rush ${BELOW_FLOOR} refuses every command-line.json that uses globalPlugin`, () => {
  const refused = withCommandLine.filter(({ entry }) => usesGlobalPlugin(entry.commandLinePath));
  const root = sandbox(BELOW_FLOOR, BELOW_FLOOR, sandboxed);
  const help = rush(root, ['-h']);
  assert.notEqual(help.status, 0, 'the release before globalPlugin accepted the plugins');
  assert.match(help.output, /commandKind[\s\S]*must be equal to one of the allowed values/);
  const lib = rushLib(BELOW_FLOOR);
  for (const { packageName, entry } of refused) {
    assert.throws(() => lib.loadCommandLine(entry.commandLinePath), /commandKind/, packageName);
  }
});

test(`control: an unknown manifest field fails at the floor (Rush ${FLOOR})`, () => {
  const unknown = (manifest) => ({
    ...manifest,
    plugins: manifest.plugins.map((p) => ({ ...p, 'x-unknown-field': true })),
  });
  const [first] = sandboxed;
  const edited = path.join(SANDBOXES, 'unknown-field.json');
  fs.mkdirSync(SANDBOXES, { recursive: true });
  fs.writeFileSync(edited, JSON.stringify(unknown(first.manifest)));
  assert.throws(() => rushLib(FLOOR).loadManifest(edited), /must NOT have additional properties/);

  const root = sandbox(`${FLOOR}-unknown-field`, FLOOR, [first], unknown);
  const list = rush(root, ['list']);
  assert.notEqual(list.status, 0, 'rush list accepted a manifest with an unknown field');
  assert.match(list.output, /must NOT have additional properties: x-unknown-field/);
});
