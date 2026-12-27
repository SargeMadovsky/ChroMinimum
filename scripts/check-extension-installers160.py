"""Negative installer tests. No writes to either runtime, no installer execution."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def reject(command, expected):
    completed = subprocess.run(command, capture_output=True, text=True, errors='replace')
    if not completed.returncode or expected not in completed.stderr + completed.stdout:
        raise RuntimeError((expected, completed.returncode, completed.stderr[-800:]))
    print('Rejected:', expected)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('base', type=Path)
    parser.add_argument('extensions', type=Path)
    parser.add_argument('iscc', type=Path)
    args = parser.parse_args()
    pair = json.loads((ROOT / 'installer/extensions-lab.json').read_text())
    with tempfile.TemporaryDirectory(prefix='cm-check-pair-') as temp:
        work = Path(temp)
        target = work / 'payload'
        stage = [sys.executable, '-B', ROOT / 'scripts/stage-installer.py',
                 '--launcher', work / 'unused.exe', '--output', target, '--runtime']
        reject([*stage, args.base, '--extensions-lab'], 'Runtime differs from reviewed installer baseline')
        reject([*stage, args.extensions], 'Runtime differs from reviewed installer baseline')
        for name, sha in pair['replace'].items():
            policy = json.loads((ROOT / 'installer/seed-baseline-alpha15.json').read_text())
            policy['files'][name] = sha
            path = work / 'mixed.json'
            path.write_text(json.dumps(policy))
            reject([*stage, args.extensions, '--baseline', path], 'regular baseline must pin both DLLs')
            reject([*stage, args.extensions, '--baseline', path, '--extensions-lab'],
                   'Custom baselines are not supported')
        if target.exists():
            raise RuntimeError('Unexpected partial payload')
        compiler = [args.iscc, '/DPayloadDir=' + str(work), '/DOutputDir=' + str(work)]
        source = ROOT / 'installer/windows.iss'
        reject([*compiler, '/DExtensionsLab=1', source], 'ExtensionsLab is test-only')
        reject([*compiler, '/DExtensionsLab=1', '/DTestInstall=1', source],
               'Expected a validated extension lab payload')
        (work / 'extensions-lab.flag').touch()
        reject([*compiler, source], 'Extension lab files must not ship')


if __name__ == '__main__':
    main()
