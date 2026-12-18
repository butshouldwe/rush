import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRE_CREATE_LOG_DIR, preCreateLogFor } from './preCreate.js';

describe('preCreateLogFor', () => {
  const root = path.join(path.sep, 'repo');

  it('names the log after the branch, with "/" as "~"', () => {
    expect(preCreateLogFor(root, 'feat/x')).toBe(path.join(root, PRE_CREATE_LOG_DIR, 'feat~x.log'));
  });

  it("keeps a detached worktree's log in a folder apart from the branches'", () => {
    expect(preCreateLogFor(root, 'feat/x', true)).toBe(
      path.join(root, PRE_CREATE_LOG_DIR, 'detached', 'feat~x.log'),
    );
  });

  it('keeps a long branch under the file-name limit, and apart from its neighbours', () => {
    // git accepts it, and each path segment fits; joined into one name it would not.
    const long = `${'a'.repeat(200)}/${'b'.repeat(100)}`;
    const other = `${'a'.repeat(200)}/${'b'.repeat(99)}c`;

    const name = path.basename(preCreateLogFor(root, long));

    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
    expect(name).toMatch(/^a+-[0-9a-f]{16}\.log$/);
    expect(path.dirname(preCreateLogFor(root, long))).toBe(path.join(root, PRE_CREATE_LOG_DIR));
    expect(path.basename(preCreateLogFor(root, other))).not.toBe(name);
  });

  it('never splits a character when it shortens a name', () => {
    const name = path.basename(preCreateLogFor(root, `feat/${'é'.repeat(150)}`));

    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
    expect(name).toMatch(/^feat~é+-[0-9a-f]{16}\.log$/);
  });
});
