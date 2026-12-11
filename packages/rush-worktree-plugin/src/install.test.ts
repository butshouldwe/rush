import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { INSTALL_LOG, runRushInstall, type InstallPolicy } from './install.js';
import type { ProcessRunner } from './stages.js';
import { realTmpDir } from './testing/realTmpDir.js';

let checkout: string;
beforeEach(() => {
  checkout = realTmpDir('install-run-');
});
afterEach(() => fs.rmSync(checkout, { recursive: true, force: true }));

const POLICY: InstallPolicy = { timeoutSeconds: 60, hints: {} };

function printing(text: string, status = 1): ProcessRunner {
  return (_bin, _args, _cwd, options) => {
    fs.writeSync(options!.outputFd!, text);
    return { status, stdout: '', stderr: '' };
  };
}

describe('runRushInstall', () => {
  it('a second install of the same create adds to the log instead of starting it over', () => {
    const first = runRushInstall(
      checkout,
      checkout,
      [],
      undefined,
      printing('first try\n'),
      POLICY,
    );
    const second = runRushInstall(checkout, checkout, [], undefined, printing('second try\n', 0), {
      ...POLICY,
      appendLog: true,
    });
    expect(first.outcome.ok).toBe(false);
    expect(second.outcome.ok).toBe(true);
    const text = fs.readFileSync(path.join(checkout, INSTALL_LOG), 'utf8');
    expect(text).toContain('first try\n');
    expect(text).toContain('second try\n');
    expect(text.match(/^# .* rush-worktree-plugin: /gm)).toHaveLength(2);
  });

  it('a later create starts the log over', () => {
    runRushInstall(checkout, checkout, [], undefined, printing('old run\n'), POLICY);
    runRushInstall(checkout, checkout, [], undefined, printing('new run\n'), POLICY);
    const text = fs.readFileSync(path.join(checkout, INSTALL_LOG), 'utf8');
    expect(text).not.toContain('old run');
    expect(text).toContain('new run');
  });

  it('classifies from the end of the log, whatever the runner printed first', () => {
    const noise = 'progress\n'.repeat(1000);
    const run = runRushInstall(
      checkout,
      checkout,
      [],
      undefined,
      printing(
        `${noise}[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n  picocolors@1.1.1 was published at 2026-12-11T00:00:00.000Z, within the minimumReleaseAge cutoff (2026-12-10T00:00:00.000Z)\n`,
      ),
      POLICY,
    );
    expect(run.report.failure?.class).toBe('release-age');
    expect(run.outcome.detail).toContain('picocolors@1.1.1 (published 2026-12-11T00:00:00.000Z)');
  });

  it('cannot write the log: fails before running anything, and says why', () => {
    // A file where the log's directory must go.
    fs.mkdirSync(path.join(checkout, 'common'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'common', 'temp'), 'not a directory');
    let ran = false;
    const run = runRushInstall(
      checkout,
      checkout,
      [],
      undefined,
      () => {
        ran = true;
        return { status: 0, stdout: '', stderr: '' };
      },
      POLICY,
    );
    expect(ran).toBe(false);
    expect(run.outcome.ok).toBe(false);
    expect(run.outcome.detail).toMatch(/^cannot write the install log .*install\.log: /);
  });
});
