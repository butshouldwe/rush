import { describe, expect, it } from 'vitest';
import {
  classifyInstallFailure,
  EVIDENCE_MAX,
  formatInstallFailure,
  INSTALL_FAILURE_CLASSES,
  stripAnsi,
} from './installFailure.js';

/** Rush's closing lines after a failed `pnpm install`, as Rush 5.181 prints
 * them (colour codes included). */
const RUSH_TAIL = [
  'The command failed:',
  ' /repo/common/temp/pnpm-local/node_modules/.bin/pnpm install --store /repo/common/temp/pnpm-store --recursive',
  '\u001B[31mERROR: Error: Process exited with code 1\u001B[39m',
  'Giving up after 1 attempts',
  '',
  '',
  '\u001B[31mERROR: Process exited with code 1\u001B[39m',
  '',
].join('\n');

/** The shape of each failure as Rush 5.181 with pnpm 11.29.0 printed it in a
 * new worktree; paths shortened, every registry host replaced. */
const LOGS = {
  authPnpm11: [
    'Running "pnpm install" in /repo/common/temp',
    '',
    '? Verifying lockfile against supply-chain policies (1 entry)...',
    '✗ Lockfile failed supply-chain policy check (1 entry in 14ms)',
    '\u001B[31m[ERR_PNPM_FETCH_403]\u001B[39m GET https://registry.example.com/picocolors: Forbidden - 403',
    '',
    'No authorization header was set for the request.',
    'These authorization settings were found:',
    '//registry.example.com/:_authToken=abcd[hidden]',
    RUSH_TAIL,
  ].join('\n'),
  authPnpm10: [
    ' ERR_PNPM_FETCH_401  GET https://registry.example.com/@scope%2Fpkg: Unauthorized - 401',
    '',
    'An authorization header was used: Bearer abcd[hidden]',
    RUSH_TAIL,
  ].join('\n'),
  authNpm: [
    'npm error code E403',
    'npm error 403 403 Forbidden - GET https://registry.example.com/@microsoft%2frush - Forbidden',
  ].join('\n'),
  releaseAge: [
    '? Verifying lockfile against supply-chain policies (1 entry)...',
    '✗ Lockfile failed supply-chain policy check (1 entry in 87ms)',
    '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:',
    '  picocolors@1.1.1 was published at 2024-10-16T18:20:03.921Z, within the minimumReleaseAge cutoff (2024-10-17T00:00:00.000Z)',
    '',
    'The lockfile contains entries that the active policies reject.',
    RUSH_TAIL,
  ].join('\n'),
  storePath: [
    '\u001B[31mERROR: Current PNPM store path does not match the last one used. This may cause inconsistency in your builds.',
    '',
    'If you wish to install with the new store path, please run "rush install --purge"',
    '',
    'Old Path: /stores/a',
    'New Path: /stores/b\u001B[39m',
  ].join('\n'),
  storePathFromGlobal: [
    'Current PNPM store path does not match the last one used. This may cause inconsistency in your builds.',
    'Old Path: <global>',
    'New Path: /stores/b',
  ].join('\n'),
  // As Rush 5.181 printed it to a log: wrapped at 80 columns, each line
  // coloured on its own, a long path on the line under its label.
  storePathWrapped: [
    'Checking installation in "/home/dev/work/.worktrees/repo/feat-x/common/temp"',
    '',
    '\u001B[31mERROR: Current PNPM store path does not match the last one used. This may cause\u001B[39m',
    '\u001B[31minconsistency in your builds.\u001B[39m',
    '\u001B[31m\u001B[39m',
    '\u001B[31mIf you wish to install with the new store path, please run "rush install\u001B[39m',
    '\u001B[31m--purge"\u001B[39m',
    '\u001B[31m\u001B[39m',
    '\u001B[31mOld Path:\u001B[39m',
    '\u001B[31m/home/dev/work/.worktrees/repo/feat-x/common/temp/pnpm-store-from-the-first-create\u001B[39m',
    '\u001B[31mNew Path:\u001B[39m',
    '\u001B[31m/home/dev/work/.worktrees/repo/feat-x/common/temp/pnpm-store-from-a-second-shell\u001B[39m',
  ].join('\n'),
  lockfile: [
    '\u001B[31mThe shrinkwrap file (pnpm-lock.yaml) is out of date. You need to run "rush update".\u001B[39m',
  ].join('\n'),
  network: [
    '[WARN] GET https://registry.example.com/picocolors error (unknown). Will retry in 10 seconds. 2 retries left.',
    '✗ Lockfile failed supply-chain policy check (1 entry in 3m 30s)',
    '[ERR_PNPM_META_FETCH_FAIL] GET https://registry.example.com/picocolors: fetch failed',
    RUSH_TAIL,
  ].join('\n'),
};

/** Built from the pnpm code that prints them (cited in installFailure.ts),
 * not captured from a failed install: pnpm 11 prints `[ERR_PNPM_X]` and
 * starts an import error with `[importPackage <dir>]`, pnpm 10 prints
 * ` ERR_PNPM_X `. pnpm's trust sentence goes on after the package; these
 * stop at it. */
const PKG_DIR = '/repo/common/temp/node_modules/.pnpm/picocolors@1.1.1/node_modules/picocolors';
const RENAME = `ENOTEMPTY: directory not empty, rename '${PKG_DIR}_tmp_4242_3' -> '${PKG_DIR}'`;
const withTail = (...lines: string[]): string => [...lines, RUSH_TAIL].join('\n');
const FROM_SOURCE = {
  enotemptyPnpm11: withTail(`[ERR_PNPM_ENOTEMPTY] [importPackage ${PKG_DIR}] ${RENAME}`),
  enotemptyPnpm10: withTail(` ERR_PNPM_ENOTEMPTY  ${RENAME}`),
  linkingPnpm11: withTail(
    `[ERR_PNPM_LINKING_FAILED] [importPackage ${PKG_DIR}] index file is not valid`,
  ),
  linkingPnpm10: withTail(' ERR_PNPM_LINKING_FAILED  index file is not valid'),
  trustPnpm10: withTail(
    ' ERR_PNPM_TRUST_DOWNGRADE  High-risk trust downgrade for "picocolors@1.1.2"',
  ),
  // pnpm 11's lockfile verification, every refused entry with the one code.
  trustPnpm11: withTail(
    '[ERR_PNPM_TRUST_DOWNGRADE] 1 lockfile entries failed verification:',
    '  picocolors@1.1.2 High-risk trust downgrade for "picocolors@1.1.2"',
  ),
  // Entries refused for different reasons: one general code, each entry
  // tagged with its own.
  trustPnpm11Mixed: withTail(
    '[ERR_PNPM_LOCKFILE_RESOLUTION_VERIFICATION] 3 lockfile entries failed verification:',
    '  left-pad@1.3.1 [MINIMUM_RELEASE_AGE_VIOLATION] was published at 2026-12-17T00:00:00.000Z, within the minimumReleaseAge cutoff (2026-12-16T00:00:00.000Z)',
    '  picocolors@1.1.2 [TRUST_DOWNGRADE] High-risk trust downgrade for "picocolors@1.1.2"',
    '  tinyglobby@0.2.20 [TRUST_DOWNGRADE] High-risk trust downgrade for "tinyglobby@0.2.20"',
  ),
};

describe('classifyInstallFailure', () => {
  it('names a registry 401/403 from pnpm 11, pnpm 10 and npm, quoting only the error line', () => {
    for (const log of [LOGS.authPnpm11, LOGS.authPnpm10, LOGS.authNpm]) {
      const failure = classifyInstallFailure(log);
      expect(failure.class).toBe('registry-auth');
      expect(failure.remedy).toContain('renew the token');
      // The settings pnpm lists after the error never reach the report.
      expect(failure.evidence).not.toContain('[hidden]');
      expect(failure.evidence).not.toContain('authToken');
    }
    expect(classifyInstallFailure(LOGS.authPnpm11).evidence).toBe(
      '[ERR_PNPM_FETCH_403] GET https://registry.example.com/picocolors: Forbidden - 403',
    );
  });

  it('names a version the minimumReleaseAge policy rejects, with the package', () => {
    const failure = classifyInstallFailure(LOGS.releaseAge);
    expect(failure.class).toBe('release-age');
    expect(failure.evidence).toContain('ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION');
    expect(failure.remedy).toContain('picocolors@1.1.1 (published 2024-10-16T18:20:03.921Z)');
    expect(failure.remedy).toContain('older than the policy');
  });

  it('names a store-path refusal and offers the recorded store before --purge', () => {
    const failure = classifyInstallFailure(LOGS.storePath);
    expect(failure.class).toBe('store-path');
    expect(failure.remedy).toContain('RUSH_PNPM_STORE_PATH=/stores/a');
    expect(failure.remedy).toContain('now /stores/b');
    expect(failure.remedy.indexOf('RUSH_PNPM_STORE_PATH=')).toBeLessThan(
      failure.remedy.indexOf('--purge'),
    );

    const fromGlobal = classifyInstallFailure(LOGS.storePathFromGlobal);
    expect(fromGlobal.class).toBe('store-path');
    expect(fromGlobal.remedy).toContain('without RUSH_PNPM_STORE_PATH');
    expect(fromGlobal.remedy).not.toContain('RUSH_PNPM_STORE_PATH=<global>');
  });

  it('reads a refusal Rush wrapped at the console width, sentence and paths whole', () => {
    const failure = classifyInstallFailure(LOGS.storePathWrapped);
    expect(failure.class).toBe('store-path');
    expect(failure.evidence).toBe(
      'ERROR: Current PNPM store path does not match the last one used. This may cause inconsistency in your builds.',
    );
    expect(failure.remedy).toContain(
      '(/home/dev/work/.worktrees/repo/feat-x/common/temp/pnpm-store-from-the-first-create, now /home/dev/work/.worktrees/repo/feat-x/common/temp/pnpm-store-from-a-second-shell)',
    );
    expect(failure.remedy).toContain(
      'RUSH_PNPM_STORE_PATH=/home/dev/work/.worktrees/repo/feat-x/common/temp/pnpm-store-from-the-first-create.',
    );
  });

  it('reads a lockfile message wrapped across two lines', () => {
    const failure = classifyInstallFailure(
      'The shrinkwrap file (pnpm-lock.yaml) is out of date. You need to run\n"rush update".\n',
    );
    expect(failure.class).toBe('lockfile');
    expect(failure.evidence).toBe(
      'The shrinkwrap file (pnpm-lock.yaml) is out of date. You need to run "rush update".',
    );
  });

  it('never joins a pnpm error with the lines under it', () => {
    const failure = classifyInstallFailure(
      [
        '[ERR_PNPM_FETCH_403] GET https://registry.example.com/picocolors: Forbidden - 403',
        'These authorization settings were found:',
        '//registry.example.com/:_authToken=abcd[hidden]',
      ].join('\n'),
    );
    expect(failure.evidence).toBe(
      '[ERR_PNPM_FETCH_403] GET https://registry.example.com/picocolors: Forbidden - 403',
    );
  });

  it('names an out-of-date lockfile', () => {
    const failure = classifyInstallFailure(LOGS.lockfile);
    expect(failure.class).toBe('lockfile');
    expect(failure.evidence).toBe(
      'The shrinkwrap file (pnpm-lock.yaml) is out of date. You need to run "rush update".',
    );
    expect(failure.remedy).toContain('rush update');
  });

  it('names an unreachable registry', () => {
    const failure = classifyInstallFailure(LOGS.network);
    expect(failure.class).toBe('network');
    expect(failure.evidence).toBe(
      '[ERR_PNPM_META_FETCH_FAIL] GET https://registry.example.com/picocolors: fetch failed',
    );
  });

  it('names a store fault from pnpm 11 and pnpm 10, quoting the error line', () => {
    const cases: Array<[string, string]> = [
      [FROM_SOURCE.enotemptyPnpm11, '[ERR_PNPM_ENOTEMPTY] [importPackage '],
      [FROM_SOURCE.enotemptyPnpm10, 'ERR_PNPM_ENOTEMPTY  ENOTEMPTY: directory not empty'],
      [FROM_SOURCE.linkingPnpm11, '[ERR_PNPM_LINKING_FAILED] [importPackage '],
      [FROM_SOURCE.linkingPnpm10, 'ERR_PNPM_LINKING_FAILED  index file is not valid'],
    ];
    for (const [log, start] of cases) {
      const failure = classifyInstallFailure(log);
      expect(failure.class).toBe('store');
      expect(failure.evidence.startsWith(start)).toBe(true);
      expect(failure.remedy).toContain(
        'run once more when at least a quarter of install.timeoutSeconds is left',
      );
    }
  });

  it('does not read a store fault out of an error with another code', () => {
    const failure = classifyInstallFailure(
      withTail(' ERR_PNPM_ENOTEMPTY_DIR  the directory is not empty', 'ENOTEMPTY'),
    );
    expect(failure.class).toBe('unknown');
  });

  it('names a trust refusal and the package, from pnpm 10 and pnpm 11', () => {
    for (const log of [FROM_SOURCE.trustPnpm10, FROM_SOURCE.trustPnpm11]) {
      const failure = classifyInstallFailure(log);
      expect(failure.class).toBe('trust');
      expect(failure.remedy).toContain("pnpm's trust policy refused picocolors@1.1.2:");
      expect(failure.remedy).toContain('Inspect the package and the lockfile change');
      // The remedy never offers a way around the check.
      expect(failure.remedy).not.toMatch(/trustPolicy|exclude|disable|turn/i);
    }
    expect(classifyInstallFailure(FROM_SOURCE.trustPnpm11).evidence).toBe(
      '[ERR_PNPM_TRUST_DOWNGRADE] 1 lockfile entries failed verification:',
    );
  });

  it('names a trust refusal in a lockfile report of mixed reasons', () => {
    const failure = classifyInstallFailure(FROM_SOURCE.trustPnpm11Mixed);
    expect(failure.class).toBe('trust');
    expect(failure.evidence).toBe(
      'picocolors@1.1.2 [TRUST_DOWNGRADE] High-risk trust downgrade for "picocolors@1.1.2"',
    );
    expect(failure.remedy).toContain('refused picocolors@1.1.2 and 1 more:');
  });

  it('tests the new classes in order against the others in the same log', () => {
    // pnpm's retry warning names an error code; the install then failed for
    // another reason.
    const retryWarning =
      '[WARN] GET https://registry.example.com/picocolors error (ETIMEDOUT). Will retry in 10 seconds. 2 retries left.';
    const cases: Array<[string, string]> = [
      // Rush refused to start: nothing pnpm printed counts.
      [`${FROM_SOURCE.enotemptyPnpm11}\n${LOGS.storePath}`, 'store-path'],
      // Without the registry's answer, no policy verdict is complete.
      [`${FROM_SOURCE.trustPnpm11}\n${LOGS.authPnpm11}`, 'registry-auth'],
      // Only the release-age refusal clears with time.
      [`${LOGS.releaseAge}\n${FROM_SOURCE.trustPnpm10}`, 'trust'],
      [`${FROM_SOURCE.enotemptyPnpm11}\n${LOGS.releaseAge}`, 'release-age'],
      [`${retryWarning}\n${FROM_SOURCE.linkingPnpm11}`, 'store'],
    ];
    for (const [log, kind] of cases) expect(classifyInstallFailure(log).class).toBe(kind);
  });

  it('a timeout wins over whatever the stopped install printed', () => {
    const failure = classifyInstallFailure(LOGS.network, { timedOut: true, timeoutSeconds: 30 });
    expect(failure.class).toBe('timeout');
    expect(failure.evidence).toBe('stopped after 30 s');
    expect(failure.remedy).toContain('install.timeoutSeconds (30 s)');
  });

  it('a refusal to start wins over registry signatures in the same log', () => {
    const failure = classifyInstallFailure(`${LOGS.authPnpm11}\n${LOGS.storePath}`);
    expect(failure.class).toBe('store-path');
  });

  it('an unknown failure quotes the last error lines above Rush closing lines', () => {
    const failure = classifyInstallFailure(
      ['progress 1', 'lib-a: postinstall: sh: some-tool: command not found', RUSH_TAIL].join('\n'),
    );
    expect(failure.class).toBe('unknown');
    expect(failure.evidence).toBe(
      'progress 1 | lib-a: postinstall: sh: some-tool: command not found',
    );
    expect(failure.remedy).toContain('the log holds the complete output');

    expect(classifyInstallFailure('').evidence).toBe(
      'the install printed nothing that names the failure',
    );
  });

  it('appends the repository hint for the class, and only for that class', () => {
    const hints = { 'registry-auth': 'Run `rush registry-login`.', network: 'Connect the VPN.' };
    expect(classifyInstallFailure(LOGS.authPnpm11, { hints }).remedy).toMatch(
      / Run `rush registry-login`\.$/,
    );
    expect(classifyInstallFailure(LOGS.lockfile, { hints }).remedy).not.toContain('VPN');

    const more = { store: 'Ask the build team.', trust: 'Ask the dependency owners.' };
    expect(classifyInstallFailure(FROM_SOURCE.enotemptyPnpm11, { hints: more }).remedy).toMatch(
      / Ask the build team\.$/,
    );
    expect(classifyInstallFailure(FROM_SOURCE.trustPnpm11, { hints: more }).remedy).toMatch(
      / Ask the dependency owners\.$/,
    );
  });

  it('drops credentials from URLs and caps the evidence', () => {
    const failure = classifyInstallFailure(
      `[ERR_PNPM_FETCH_401] GET https://user:secret@example.com/${'a'.repeat(400)}: Unauthorized - 401`,
    );
    expect(failure.evidence).not.toContain('secret');
    expect(failure.evidence.startsWith('[ERR_PNPM_FETCH_401] GET https://example.com/')).toBe(true);
    expect(failure.evidence.length).toBe(EVIDENCE_MAX);
  });

  it('does not read a 403 out of an unrelated number', () => {
    const failure = classifyInstallFailure(
      [
        'Progress: resolved 403, reused 403',
        'ERR_PNPM_PATCH_FAILED could not apply patch',
        RUSH_TAIL,
      ].join('\n'),
    );
    expect(failure.class).toBe('unknown');
  });

  it('formats class, evidence and remedy on one line', () => {
    expect(formatInstallFailure(classifyInstallFailure(LOGS.lockfile))).toMatch(
      /^lockfile: The shrinkwrap file .* · the lockfile at this commit/,
    );
  });

  it('lists every class it can return', () => {
    expect(INSTALL_FAILURE_CLASSES).toEqual([
      'timeout',
      'store-path',
      'lockfile',
      'registry-auth',
      'trust',
      'release-age',
      'store',
      'network',
      'unknown',
    ]);
    expect(stripAnsi('\u001B[31mred\u001B[39m')).toBe('red');
  });
});
