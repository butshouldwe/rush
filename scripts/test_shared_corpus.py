"""R1: shared escape regressions; R2: exception-message contract.

Runs unchanged in a consumer or against a historical exporter via --module.
Synthetic canaries are constructed at runtime, never real credentials.
"""
import argparse
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
MODULE = HERE / 'public_export.py'
CORPUS = HERE / 'public-export-corpus.json'
SELECT = None
CANARY = 'diagnostic-' + 'private-path-canary'


def clean_env():
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(('GIT_', 'GITLEAKS_', 'PUBLIC_EXPORT_'))}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
               GIT_AUTHOR_NAME='fixture', GIT_AUTHOR_EMAIL='fixture@example.org',
               GIT_COMMITTER_NAME='fixture', GIT_COMMITTER_EMAIL='fixture@example.org')
    return env


def git(root, *args):
    subprocess.run(['git', '-C', str(root), *args], env=clean_env(),
                   capture_output=True, check=True)


def worker(module, operation, target, error):
    """Exercise the actual __main__ boundary, including legacy inline handlers."""
    exceptions = {
        'RuntimeError': RuntimeError(CANARY),
        'ValueError': ValueError(CANARY),
        'OSError': OSError(13, CANARY, '/private/' + CANARY),
        'TarError': tarfile.TarError(CANARY),
    }
    with patch.object(sys, 'argv', [str(module), operation, str(target)]):
        if error:
            with patch('os.walk', side_effect=exceptions[error]):
                runpy.run_path(str(module), run_name='__main__')
        else:
            runpy.run_path(str(module), run_name='__main__')


class SharedCorpusTests(unittest.TestCase):
    def test_corpus(self):
        rows = json.loads(CORPUS.read_text())
        self.assertTrue(rows, 'corpus must not be empty')
        self.assertEqual(len({r['id'] for r in rows}), len(rows))
        selected = [r for r in rows if SELECT is None or r['id'] == SELECT]
        self.assertTrue(selected, 'case selector must match')
        for row in selected:
            with self.subTest(case=row['id']):
                with tempfile.TemporaryDirectory() as temp:
                    self.run_row(row, Path(temp))

    def run_row(self, row, root):
        tree = root / 'tree'
        tree.mkdir()
        (tree / 'document.txt').write_text('public example\n')
        spec = importlib.util.spec_from_file_location('export_under_test', MODULE)
        if spec is None or spec.loader is None:
            raise RuntimeError('exporter module could not be loaded')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        if row['family'] == 'address':
            for parts in row['input_parts']:
                text = ''.join(parts)
                (tree / 'document.txt').write_text(text + '\n')
                rejected = False
                with contextlib.redirect_stdout(io.StringIO()):
                    try:
                        module.check_tree(tree)
                    except ValueError:
                        rejected = True
                self.assertEqual(rejected, row['reject'], row['id'])
            return
        if row['family'] == 'environment':
            def inspect_environment(*args, **kwargs):
                self.assertNotIn(CANARY, repr(kwargs['env']), row['id'])
                self.assertNotIn(CANARY, str(kwargs['env']), row['id'])
                return subprocess.CompletedProcess(args, 0, b'', b'')
            with patch.dict(os.environ, {'PUBLIC_EXPORT_TEST_CANARY': CANARY}), patch.object(
                    module.subprocess, 'run', side_effect=inspect_environment):
                module.run_git(['status'])
            return
        if row['family'] == 'mapping':
            result = subprocess.run(
                [sys.executable, '-B', str(Path(__file__).resolve()), '--worker',
                 str(MODULE), 'check', str(tree), row['exception']],
                env=clean_env(), capture_output=True, timeout=20)
            self.assertEqual(result.returncode, 1, row['id'])
            self.assertNotIn(b'Traceback', result.stderr, row['id'])
            self.assertNotIn(CANARY.encode(), result.stderr + result.stdout, row['id'])
            self.assertIn(row['message'].encode(), result.stderr, row['id'])
            return
        if row['family'] == 'git-diagnostics':
            repo = root / 'repo'
            repo.mkdir()
            (repo / 'scripts').mkdir()
            candidate = repo / 'scripts' / 'public_export.py'
            shutil.copyfile(MODULE, candidate)
            (repo / '.public-export-exclude').write_text('scripts/\n')
            (repo / 'document.txt').write_text('public example\n')
            git(repo, 'init', '-q')
            git(repo, 'add', '.')
            git(repo, '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture')
            bindir = root / 'bin'
            bindir.mkdir()
            shim = bindir / 'git'
            shim.write_text('#!' + sys.executable + '\nimport os,sys\n'
                            'sys.stderr.write(' + repr(CANARY + '\n') + ')\n'
                            'os.execv(' + repr(shutil.which('git')) + ', ["git", *sys.argv[1:]])\n')
            shim.chmod(0o755)
            env = clean_env()
            env['PATH'] = str(bindir) + os.pathsep + env['PATH']
            result = subprocess.run([sys.executable, '-B', str(candidate), 'export', str(root / 'out')],
                                    env=env, capture_output=True, timeout=20)
            self.assertEqual(result.returncode, 0, row['id'])
            self.assertNotIn(CANARY.encode(), result.stdout + result.stderr, row['id'])
            self.assertIn(b'withheld', result.stderr, row['id'])
            return
        self.fail('unknown corpus family')


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--worker':
        worker(Path(sys.argv[2]), sys.argv[3], Path(sys.argv[4]), sys.argv[5] or None)
    else:
        parser = argparse.ArgumentParser()
        parser.add_argument('--module', type=Path, default=MODULE)
        parser.add_argument('--case')
        args = parser.parse_args()
        MODULE = args.module.resolve()
        SELECT = args.case
        unittest.main(argv=[sys.argv[0]], verbosity=2)
