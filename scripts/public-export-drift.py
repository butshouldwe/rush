"""Offline consumer release/integrity gate. No Git, network or local-gates checkout.

The reviewed CI workflow supplies the exact approved release and manifest digest,
not values read from the manifest itself. An exact pin is stricter than a minimum:
new releases need an explicit pin update. Source ancestry is checked when syncing.
As with any repo-local CI code, a malicious PR changing CI itself needs review.
Filesystem inputs must remain quiescent. Diagnostics never echo untrusted bytes.
"""
import argparse
import hashlib
import os
from pathlib import Path
import re
import stat
import sys

FILES = {
    'public-export-check.sh': True,
    'public-export-corpus.json': False,
    'public-export-drift.py': False,
    'public-export.sh': True,
    'public_export.py': False,
    'test_shared_corpus.py': False,
}
UPDATE = ('Update from the approved merged local-gates release: '
          'python3 -B public-export/sync.py /path/to/consumer ; '
          'then update the CI --release and --manifest-sha256 pins printed by sync.')


def read_regular(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        mode = os.fstat(fd).st_mode
        if not stat.S_ISREG(mode):
            raise ValueError('unsafe managed file')
        with os.fdopen(fd, 'rb', closefd=False) as stream:
            return stream.read(), bool(mode & stat.S_IXUSR)
    finally:
        os.close(fd)


def check(repo, release, manifest_sha256):
    if not re.fullmatch('[0-9a-f]{40}', release) or not re.fullmatch('[0-9a-f]{64}', manifest_sha256):
        raise ValueError('invalid CI pin')
    root = repo.absolute()
    for path in (*reversed(root.parents), root, root / 'scripts'):
        if path.is_symlink() or not path.is_dir():
            raise ValueError('unsafe repository directory')
    manifest, _ = read_regular(root / '.public-export-source')
    # Check the named security floor before hashes: an old copy matching its
    # own old manifest must not be mistaken for an up-to-date release.
    lines = manifest.split(b'\n')
    if lines[0] != ('# local-gates ' + release).encode('ascii'):
        raise ValueError('pin does not name the approved minimum release (SubprocessEnv or later)')
    if hashlib.sha256(manifest).hexdigest() != manifest_sha256:
        raise ValueError('manifest differs from the reviewed CI pin')
    if len(lines) != len(FILES) + 2 or lines[-1] != b'':
        raise ValueError('invalid manifest')
    for line, (name, executable) in zip(lines[1:-1], FILES.items(), strict=True):
        if (not re.fullmatch(b'[0-9a-f]{64}', line[:64]) or
                line[64:] != b'  scripts/' + name.encode('ascii')):
            raise ValueError('invalid manifest')
        data, actual_executable = read_regular(root / 'scripts' / name)
        if hashlib.sha256(data).hexdigest().encode() != line[:64] or executable != actual_executable:
            raise ValueError('managed copy differs from the approved release')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', type=Path, default=Path.cwd())
    parser.add_argument('--release', required=True)
    parser.add_argument('--manifest-sha256', required=True)
    args = parser.parse_args()
    try:
        check(args.repo, args.release, args.manifest_sha256)
    except ValueError as error:
        print('public-export drift: ' + str(error) + '. ' + UPDATE, file=sys.stderr)
        return 1
    except OSError:
        print('public-export drift: managed file unreadable. ' + UPDATE, file=sys.stderr)
        return 1
    print('public-export drift: approved release and managed copies match')
    return 0


if __name__ == '__main__':
    sys.exit(main())
