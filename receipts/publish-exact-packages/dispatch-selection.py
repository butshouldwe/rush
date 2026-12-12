#!/usr/bin/env python3
"""Run publish.yml's dispatch selection and pack steps over one workflow file.

The workflow is YAML, so this reads it with PyYAML, the parser that format
needs; the shell steps then run exactly as written, through /bin/bash, from the
current directory. `node` is replaced by a recorder placed first on PATH, so no
package is built, packed or published: the claim is which directories the shell
hands the packer.

Subject: the workflow in this tree, or the commit named by
PACKAGE_SELECTION_WORKFLOW (the receipt's red command uses this).
Control: the same workflow at the branch point, where a wildcard dispatch
reaches the packer with every directory it matched; the run is only green when
the control fails on the marked claim.

Exit: 0 subject passes and control fails on the marker, 1 a claim failed,
2 cannot test.
"""

import os
import subprocess
import sys
import tempfile
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover - reported, never a pass
    print('CANNOT: PyYAML is not importable by this python3; no claim made', file=sys.stderr)
    raise SystemExit(2)


def cannot(message):
    """Report an input this probe cannot test, as exit 2, never a pass."""
    print(f'CANNOT: {message}', file=sys.stderr)
    raise SystemExit(2)

PLAN = ('plan', 'Select packages')
PACK = ('build', 'Pack and record exact release bytes')
WILDCARD = 'packages/rush-*'
EXACT = 'packages/rush-sbom-plugin'
BASE = 'dacbbc318df310f40268ed9453b531cd766acdad'
WORKFLOW = '.github/workflows/publish.yml'
MARKER = 'the wildcard dispatch packed packages the operator did not name'

PACKER = """#!/bin/sh
set -eu
printf '%s\\n' "$@" > "$BSW_PACKER_ARGS"
mkdir -p "$(dirname "$BSW_PACKER_MANIFEST")"
printf '{"packages": []}\\n' > "$BSW_PACKER_MANIFEST"
"""


def fixture_bytes(fixture):
    """The workflow text: a path in this tree, or rev:<commit>:<path>."""
    if fixture.startswith('rev:'):
        _, rev, path = fixture.split(':', 2)
        shown = subprocess.run(
            ['/usr/bin/git', 'show', f'{rev}:{path}'], capture_output=True, text=True
        )
        if shown.returncode != 0:
            cannot(f'cannot read {path} at {rev}: {shown.stderr.strip()}')
        return shown.stdout.encode()
    return Path(fixture).read_bytes()


def step_script(workflow, job, name):
    """The run: script of the one step called name, from the parsed workflow."""
    try:
        steps = workflow['jobs'][job]['steps']
    except (KeyError, TypeError):
        cannot(f'workflow has no jobs.{job}.steps')
    found = [step for step in steps if step.get('name') == name]
    if len(found) != 1:
        cannot(f'{job} has {len(found)} steps named {name!r}')
    script = found[0].get('run')
    if not isinstance(script, str) or not script.strip():
        cannot(f'{job}/{name} has no run script')
    return script


def clean_env(**extra):
    """The caller's environment minus credentials, as publish.yml expects."""
    env = {
        key: value
        for key, value in os.environ.items()
        if not (
            key.startswith(('NODE_AUTH_TOKEN', 'NPM_TOKEN', 'NPM_AUTH_TOKEN'))
            or key.lower().endswith('authtoken')
            or key.startswith('npm_config_')
        )
    }
    env.update(extra)
    return env


def harness(tmp):
    """A temp PATH with a recording node, and the environment both steps read."""
    (tmp / 'bin').mkdir()
    node = tmp / 'bin' / 'node'
    node.write_text(PACKER)
    node.chmod(0o755)
    args, manifest = tmp / 'packer-args', tmp / 'release' / 'manifest.json'
    (tmp / 'output').write_text('')
    env = clean_env(
        PATH=f'{tmp / "bin"}{os.pathsep}{os.environ["PATH"]}',
        BSW_PACKER_ARGS=str(args),
        BSW_PACKER_MANIFEST=str(manifest),
        GITHUB_OUTPUT=str(tmp / 'output'),
        GITHUB_STEP_SUMMARY=str(tmp / 'summary'),
        GITHUB_REPOSITORY='butshouldwe/rush',
        RUNNER_TEMP=str(tmp),
        EVENT='workflow_dispatch',
    )
    return env, args


def run_step(script, env):
    return subprocess.run(
        ['/bin/bash', '-c', script],
        cwd=Path.cwd(),
        env=env,
        capture_output=True,
        text=True,
    )


def packed_by(args):
    """The package directories the shell handed the packer, in order."""
    if not args.exists():
        return []
    return [word for word in args.read_text().splitlines() if word.startswith('packages/')]


def read_output(path):
    """The GITHUB_OUTPUT key=value pairs, as the step wrote them."""
    pairs = {}
    for line in Path(path).read_text().splitlines():
        if '=' in line:
            key, value = line.split('=', 1)
            pairs[key] = value
    return pairs


def dispatch(plan, pack, selector):
    """The plan step, then the pack step fed its own output: one dispatch."""
    with tempfile.TemporaryDirectory() as raw:
        env, args = harness(Path(raw))
        planned = run_step(plan, {**env, 'INPUT_PACKAGES': selector})
        if planned.returncode != 0:
            return {'exit': planned.returncode, 'packed': [], 'stderr': planned.stderr.strip()}
        selected = read_output(Path(env['GITHUB_OUTPUT'])).get('packages')
        if selected is None:
            return {'exit': 0, 'packed': [], 'stderr': 'no packages output'}
        packed = run_step(pack, {**env, 'RELEASE_PACKAGES': selected})
        return {'exit': packed.returncode or 0, 'packed': packed_by(args), 'stderr': packed.stderr.strip()}


def pack_only(pack, selector):
    """The pack step run on a list that never came through the plan step."""
    with tempfile.TemporaryDirectory() as raw:
        env, args = harness(Path(raw))
        packed = run_step(pack, {**env, 'RELEASE_PACKAGES': selector})
        return {'exit': packed.returncode or 0, 'packed': packed_by(args), 'stderr': packed.stderr.strip()}


def verdicts(fixture):
    """The three claims, each as (label, k, detail) where k is 0 pass, 1 fail."""
    workflow = yaml.safe_load(fixture_bytes(fixture))
    plan, pack = step_script(workflow, *PLAN), step_script(workflow, *PACK)
    exact = dispatch(plan, pack, EXACT)
    wildcard = dispatch(plan, pack, WILDCARD)
    direct = pack_only(pack, WILDCARD)
    shown = ', '.join(wildcard['packed']) or 'nothing'
    return [
        (
            'one exact package name reaches the packer alone',
            exact['exit'] == 0 and exact['packed'] == [EXACT],
            f'exit={exact["exit"]} packed={exact["packed"]}',
        ),
        (
            MARKER,
            not wildcard['packed'] and wildcard['exit'] != 0 and 'no wildcards' in wildcard['stderr'],
            f'exit={wildcard["exit"]} packed={shown}',
        ),
        (
            'a wildcard list reaching the pack step packs nothing',
            not direct['packed'] and direct['exit'] != 0 and 'no wildcards' in direct['stderr'],
            f'exit={direct["exit"]} packed={", ".join(direct["packed"]) or "nothing"}',
        ),
    ]


def report(label, fixture):
    """Print one side's claims; return the failures."""
    claims = verdicts(fixture)
    for claim, ok, detail in claims:
        print(f'{"PASS" if ok else "FAIL"} {label}: {claim} ({detail})')
    return [(claim, detail) for claim, ok, detail in claims if not ok]


def main():
    subject = os.environ.get('PACKAGE_SELECTION_WORKFLOW', WORKFLOW)
    control = f'rev:{BASE}:{WORKFLOW}'
    subject_failures = report('subject', subject)
    if subject_failures:
        for claim, _ in subject_failures:
            print(f'FAILED: subject: {claim}')
        return 1
    control_failures = report('control', control)
    if not control_failures or control_failures[0][0] != MARKER:
        print(f'FAILED: the control did not fail first on {MARKER!r}')
        return 1
    print(f'PASS control fails first on the marked claim: {MARKER}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
