import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPluginOptions, parsePluginOptions, PLUGIN_OPTIONS_FILE } from './pluginOptions.js';
import { UsageError } from './stages.js';
import { realTmpDir } from './testing/realTmpDir.js';

let tmp: string;
beforeEach(() => {
  tmp = realTmpDir('worktree-options-');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeOptions(contents: string): void {
  const file = path.join(tmp, PLUGIN_OPTIONS_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

// Failure class: an opt-in that is misspelled, mistyped or unreadable must
// never silently turn into "copy" or "don't copy". Defaults are the only
// answer for a missing file; everything else is parsed strictly.
describe('loadPluginOptions', () => {
  it('defaults to the sibling layout and copies nothing when no file exists', () => {
    expect(loadPluginOptions(tmp)).toEqual({
      layout: 'sibling',
      claude: { seedKeys: [], copySettingsLocal: false },
      base: { fetch: true, fetchMaxAgeSeconds: 600, fetchTimeoutSeconds: 10 },
      hydrate: { enabled: false, refresh: 'background' },
      install: { timeoutSeconds: 1200, hints: {} },
      preCreate: { timeoutSeconds: 60 },
      postCreate: { timeoutSeconds: 600 },
      share: {},
    });
  });

  it('reads the share targets as given, absolute or relative', () => {
    writeOptions(
      JSON.stringify({
        share: { pnpmStore: '/var/cache/pnpm-store', buildCache: '../caches/build-cache' },
      }),
    );
    expect(loadPluginOptions(tmp).share).toEqual({
      pnpmStore: '/var/cache/pnpm-store',
      buildCache: '../caches/build-cache',
    });
    writeOptions(JSON.stringify({ share: { buildCache: 'build-cache' } }));
    expect(loadPluginOptions(tmp).share).toEqual({ buildCache: 'build-cache' });
    writeOptions(JSON.stringify({ share: {} }));
    expect(loadPluginOptions(tmp).share).toEqual({});
  });

  it('resolves per-platform share maps for darwin, linux and win32, and validates every OS key', () => {
    const doc = {
      share: {
        buildCache: {
          darwin: '~/Library/Caches/repo-build-cache',
          linux: '~/.cache/repo-build-cache',
        },
        pnpmStore: '~/pnpm-store',
      },
    };
    writeOptions(JSON.stringify(doc));
    expect(loadPluginOptions(tmp, { platform: 'darwin', homedir: '/Users/dev' }).share).toEqual({
      buildCache: path.join('/Users/dev', '/Library/Caches/repo-build-cache'),
      pnpmStore: path.join('/Users/dev', '/pnpm-store'),
    });
    expect(loadPluginOptions(tmp, { platform: 'linux', homedir: '/home/agent' }).share).toEqual({
      buildCache: path.join('/home/agent', '/.cache/repo-build-cache'),
      pnpmStore: path.join('/home/agent', '/pnpm-store'),
    });
    // Omitted platform leaves that share key unset instead of pointing at macOS ~/Library/Caches.
    expect(loadPluginOptions(tmp, { platform: 'win32', homedir: '/Users/dev' }).share).toEqual({
      pnpmStore: path.join('/Users/dev', '/pnpm-store'),
    });

    for (const [bad, message] of [
      [{ buildCache: {} }, /buildCache: expected at least one platform key/],
      [{ buildCache: { freebsd: '/cache' } }, /buildCache: unknown key "freebsd"/],
      [
        { buildCache: { darwin: '~/Library/Caches/ok', linux: '~other/bad' } },
        /buildCache\.linux: only a leading "~\//,
      ],
      [{ buildCache: { darwin: '   ' } }, /buildCache\.darwin: expected a non-empty path/],
      [{ buildCache: ['a'] }, /buildCache: expected a non-empty path string or a platform map/],
    ] as const) {
      expect(() => parsePluginOptions({ share: bad }, 'f', { platform: 'darwin' })).toThrow(
        UsageError,
      );
      expect(() => parsePluginOptions({ share: bad }, 'f', { platform: 'darwin' })).toThrow(
        message,
      );
    }
  });

  it('reads the pre-create check as given, beside a post-create command', () => {
    writeOptions(
      JSON.stringify({
        preCreate: { command: ['node', 'scripts/check-registry.mjs', 'two words'] },
        postCreate: { command: ['node', 'scripts/setup.mjs'], timeoutSeconds: 90 },
      }),
    );
    const options = loadPluginOptions(tmp);
    expect(options.preCreate).toEqual({
      command: ['node', 'scripts/check-registry.mjs', 'two words'],
      timeoutSeconds: 60,
    });
    expect(options.postCreate).toEqual({
      command: ['node', 'scripts/setup.mjs'],
      timeoutSeconds: 90,
    });
  });

  // The two sections share one parser: each rule holds for preCreate too, and
  // each message names the section it is about.
  it.each([
    [{ command: 'node scripts/check.mjs' }, /preCreate\.command: expected an array of 1 to 64/],
    [{ command: [] }, /preCreate\.command: expected an array/],
    [{ command: ['node', true] }, /preCreate\.command: expected an array/],
    [
      { command: ['', 'check.mjs'] },
      /preCreate\.command: the first element, the program, is empty/,
    ],
    [
      { command: ['node'], timeoutSeconds: 1.5 },
      /preCreate\.timeoutSeconds: expected a whole number/,
    ],
    [
      { command: ['node'], timeoutSeconds: 86_401 },
      /preCreate\.timeoutSeconds: expected a whole number from 1 to 86400/,
    ],
    [{ command: ['node'], env: { A: 'b' } }, /preCreate: unknown key "env"/],
    ['node scripts/check.mjs', /preCreate: expected an object/],
  ])('rejects the pre-create section %j', (preCreate, message) => {
    writeOptions(JSON.stringify({ preCreate }));
    expect(() => loadPluginOptions(tmp)).toThrow(UsageError);
    expect(() => loadPluginOptions(tmp)).toThrow(message);
  });

  it('reads the post-create command as given, each argument its own string', () => {
    writeOptions(
      JSON.stringify({
        postCreate: { command: ['node', 'scripts/setup.mjs', 'two words', ''], timeoutSeconds: 90 },
      }),
    );
    expect(loadPluginOptions(tmp).postCreate).toEqual({
      command: ['node', 'scripts/setup.mjs', 'two words', ''],
      timeoutSeconds: 90,
    });
  });

  it.each([
    [
      { command: 'node scripts/setup.mjs' },
      /postCreate\.command: expected an array of 1 to 64 strings/,
    ],
    [{ command: [] }, /postCreate\.command: expected an array/],
    [{ command: ['node', 3] }, /postCreate\.command: expected an array/],
    [{ command: Array.from({ length: 65 }, () => 'x') }, /postCreate\.command: expected an array/],
    [{ command: ['node', 'a\u0000b'] }, /postCreate\.command: expected an array/],
    [{ command: ['  '] }, /postCreate\.command: the first element, the program, is empty/],
    [
      { command: ['node'], timeoutSeconds: 0 },
      /postCreate\.timeoutSeconds: expected a whole number/,
    ],
    [{ command: ['node'], shell: true }, /postCreate: unknown key "shell"/],
  ])('rejects the post-create section %j', (postCreate, message) => {
    writeOptions(JSON.stringify({ postCreate }));
    expect(() => loadPluginOptions(tmp)).toThrow(UsageError);
    expect(() => loadPluginOptions(tmp)).toThrow(message);
  });

  it('reads the install options', () => {
    writeOptions(
      JSON.stringify({
        install: { timeoutSeconds: 600, hints: { 'registry-auth': 'Run `rush registry-login`.' } },
      }),
    );
    expect(loadPluginOptions(tmp).install).toEqual({
      timeoutSeconds: 600,
      hints: { 'registry-auth': 'Run `rush registry-login`.' },
    });
    writeOptions(JSON.stringify({ install: {} }));
    expect(loadPluginOptions(tmp).install).toEqual({ timeoutSeconds: 1200, hints: {} });
    // Every failure class takes a hint, the store and trust classes too.
    const hints = { store: 'Ask the build team.', trust: 'Ask the dependency owners.' };
    writeOptions(JSON.stringify({ install: { hints } }));
    expect(loadPluginOptions(tmp).install.hints).toEqual(hints);
  });

  it('rejects an install section it cannot honour, naming the key', () => {
    const cases: Array<[unknown, string]> = [
      [{ timeoutSeconds: 0 }, 'install.timeoutSeconds: expected a whole number from 1 to 86400'],
      [
        { timeoutSeconds: 86_401 },
        'install.timeoutSeconds: expected a whole number from 1 to 86400',
      ],
      [{ timeoutSeconds: '60' }, 'install.timeoutSeconds'],
      [{ retries: 1 }, 'unknown key "retries"'],
      [{ hints: { auth: 'x' } }, 'unknown key "auth" (allowed: timeout, store-path'],
      [{ hints: { network: '' } }, 'install.hints.network: expected a non-empty string'],
      [{ hints: { network: 'x'.repeat(501) } }, 'at most 500 characters'],
      [{ hints: ['x'] }, 'install.hints: expected an object'],
    ];
    for (const [install, message] of cases) {
      expect(() => parsePluginOptions({ install }, 'f')).toThrow(UsageError);
      expect(() => parsePluginOptions({ install }, 'f')).toThrow(message);
    }
  });

  it('reads the hydrate options', () => {
    writeOptions(JSON.stringify({ hydrate: { enabled: true, refresh: 'manual' } }));
    expect(loadPluginOptions(tmp).hydrate).toEqual({ enabled: true, refresh: 'manual' });
    writeOptions(JSON.stringify({ hydrate: {} }));
    expect(loadPluginOptions(tmp).hydrate).toEqual({ enabled: false, refresh: 'background' });
  });

  it('reads the base policy', () => {
    writeOptions(
      JSON.stringify({
        base: {
          ref: 'upstream/develop',
          fetch: false,
          fetchMaxAgeSeconds: 0,
          fetchTimeoutSeconds: 30,
        },
      }),
    );
    expect(loadPluginOptions(tmp).base).toEqual({
      ref: 'upstream/develop',
      fetch: false,
      fetchMaxAgeSeconds: 0,
      fetchTimeoutSeconds: 30,
    });
  });

  it('reads layout and the claude opt-ins, normalizing key order and duplicates', () => {
    writeOptions(
      JSON.stringify({
        $schema: 'ignored',
        layout: 'in-repo',
        claude: {
          seedKeys: ['allowedTools', 'hasTrustDialogAccepted', 'allowedTools'],
          copySettingsLocal: true,
        },
      }),
    );
    const options = loadPluginOptions(tmp);
    expect(options.layout).toBe('in-repo');
    expect(options.claude).toEqual({
      seedKeys: ['hasTrustDialogAccepted', 'allowedTools'],
      copySettingsLocal: true,
    });
    expect(options.source).toBe(path.join(tmp, PLUGIN_OPTIONS_FILE));
  });

  it.each([
    ['invalid JSON', '{ "layout": "in-repo", }', /not valid JSON/],
    ['a non-object document', '[]', /expected a JSON object/],
    ['an unknown top-level key', '{"layuot":"in-repo"}', /unknown key "layuot"/],
    ['an unknown layout', '{"layout":"nested"}', /layout must be one of sibling, in-repo/],
    ['an unknown claude key', '{"claude":{"seed":["allowedTools"]}}', /unknown key "seed"/],
    [
      'a key outside the seedable set',
      '{"claude":{"seedKeys":["projectOnboardingSeenCount"]}}',
      /not a seedable key/,
    ],
    [
      'seedKeys that is not an array',
      '{"claude":{"seedKeys":"allowedTools"}}',
      /expected an array/,
    ],
    [
      'a non-boolean copySettingsLocal',
      '{"claude":{"copySettingsLocal":"yes"}}',
      /expected true or false/,
    ],
    ['an unknown base key', '{"base":{"remote":"origin"}}', /unknown key "remote"/],
    ['a non-object base', '{"base":"origin/main"}', /base: expected an object/],
    ['an empty base ref', '{"base":{"ref":""}}', /base\.ref: expected a non-empty/],
    ['a non-boolean base fetch', '{"base":{"fetch":"no"}}', /base\.fetch: expected true or false/],
    [
      'a negative fetchMaxAgeSeconds',
      '{"base":{"fetchMaxAgeSeconds":-1}}',
      /fetchMaxAgeSeconds: expected a whole number/,
    ],
    [
      'a zero fetchTimeoutSeconds',
      '{"base":{"fetchTimeoutSeconds":0}}',
      /fetchTimeoutSeconds: expected a whole number from 1/,
    ],
    [
      'a fractional fetchTimeoutSeconds',
      '{"base":{"fetchTimeoutSeconds":1.5}}',
      /fetchTimeoutSeconds: expected a whole number/,
    ],
    ['a hydrate that is not an object', '{"hydrate":true}', /→ hydrate: expected an object/],
    [
      'a string hydrate.enabled',
      '{"hydrate":{"enabled":"yes"}}',
      /hydrate.enabled: expected true or false/,
    ],
    [
      'an unknown refresh mode',
      '{"hydrate":{"refresh":"nightly"}}',
      /refresh: expected one of background, manual/,
    ],
    ['an unknown hydrate key', '{"hydrate":{"enable":true}}', /unknown key "enable"/],
    ['a share that is not an object', '{"share":"/cache"}', /→ share: expected an object/],
    [
      'an unknown share key',
      '{"share":{"cache":"/cache"}}',
      /share: unknown key "cache" \(allowed: pnpmStore, buildCache\)/,
    ],
    [
      'a share target that is not a string',
      '{"share":{"pnpmStore":true}}',
      /share\.pnpmStore: expected a non-empty path/,
    ],
    [
      'an empty share target',
      '{"share":{"buildCache":"  "}}',
      /share\.buildCache: expected a non-empty path/,
    ],
    [
      "a share target naming another user's home",
      '{"share":{"buildCache":"~other/.cache/build-cache"}}',
      /share\.buildCache: only a leading "~\/" \(the home folder\) is expanded/,
    ],
  ])('refuses %s with a usage error', (_label, contents, message) => {
    writeOptions(contents);
    expect(() => loadPluginOptions(tmp)).toThrow(UsageError);
    expect(() => loadPluginOptions(tmp)).toThrow(message);
  });

  it('expands a leading ~/ in a share target to the home folder', () => {
    writeOptions('{"share":{"buildCache":"~/.cache/build-cache","pnpmStore":"~"}}');
    expect(loadPluginOptions(tmp).share).toEqual({
      buildCache: path.join(os.homedir(), '.cache/build-cache'),
      pnpmStore: os.homedir(),
    });
  });

  it('parsePluginOptions names where the problem is', () => {
    expect(() => parsePluginOptions({ claude: [] }, 'x.json')).toThrow('x.json → claude');
  });
});
