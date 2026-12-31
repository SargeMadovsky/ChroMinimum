"""Verify the Windows extension patches and runtime on top of alpha.18."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import runpy
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
BASE = runpy.run_path(str(HERE / 'verify-integrated160.py'))
VERIFY = BASE['VERIFY']
PATCHES = VERIFY['RECIPE_PATH'].parent / 'experimental'
RECOVERY = ('extension-integrity160.json', '0052-local-extension-integrity.patch')
WRITES = ('extension-writes160.json', '0053-check-extension-writes.patch')
GUARD = ('extension-guards160.json', '0054-protect-web-worker-requests.patch')
UI = ('extension-ui160.json', '0055-report-extension-save-errors.patch')


def verify_sources(source, names):
    # Copy only the affected sources. Leave the supplied checkout untouched,
    # including its Git index. New headers are created by the series itself.
    source = source.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix='cm-extensions-proof-') as tmp:
        work = Path(tmp).resolve()
        env = dict(os.environ, GIT_CEILING_DIRECTORIES=str(work.parent))
        for key in ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'):
            env.pop(key, None)
        paths = set()
        for name in names:
            patch = PATCHES / name
            affected = re.findall(r'^\+\+\+ b/([a-zA-Z0-9_./-]+)$',
                                  patch.read_text(encoding='utf-8'), re.M)
            if not affected:
                raise ValueError(f'Missing source names in {name}')
            for item in affected:
                if ('..' in PurePosixPath(item).parts or item.startswith('/') or
                        not item.endswith(('.cc', '.h'))):
                    raise ValueError(f'Unexpected source {item}')
                if item in paths:
                    continue
                paths.add(item)
                target = work / item
                target.parent.mkdir(parents=True, exist_ok=True)
                if (source / item).is_file():
                    shutil.copyfile(source / item, target)
            subprocess.run(['git', '-c', 'core.autocrlf=false', 'apply',
                            '--no-index', '--whitespace=error-all', str(patch)],
                           check=True, cwd=work, env=env)
        return {item: hashlib.sha256((work / item).read_bytes()).hexdigest()
                for item in sorted(paths)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.set_defaults(last=RECOVERY)
    versions = parser.add_mutually_exclusive_group()
    versions.add_argument('--check-writes', action='store_const', dest='last',
                          const=WRITES,
                          help='Include checked saves after the original recovery build')
    versions.add_argument('--check-guards', action='store_const', dest='last',
                          const=GUARD,
                          help='Include checked saves and the worker request guard')
    versions.add_argument('--development', action='store_const', dest='last',
                          const=UI,
                          help='Check all patches, including the user-facing save errors')
    parser.add_argument('--runtime', type=Path)
    parser.add_argument('--source', type=Path, help='Chromium src before the extension series')
    args = parser.parse_args()
    recipe, report = BASE['integrated_recipe'](alpha18=True)
    baseline = json.loads((HERE.parent / 'docs/research/release18.json').read_bytes())
    pins = baseline
    steps = json.loads((HERE / 'integrated160.json').read_bytes())['extension_patches_in_order']
    names = [row['patch'] for row in steps[:report['extension_patches']]]
    series = [RECOVERY, WRITES, GUARD, UI]
    for manifest, patch in series[:series.index(args.last) + 1]:
        parent = pins
        pins = json.loads((HERE / manifest).read_bytes())
        if (pins['base_engine'] != parent['engine'] or
                pins['engine'] in (parent['engine'], baseline['engine'], '0' * 64) or
                pins['shell'] != baseline['shell'] or pins['resources'] != baseline['resources'] or
                not re.fullmatch('[0-9a-f]{64}', pins['engine']) or pins['patch'] != patch or
                VERIFY['sha256_lf'](PATCHES / patch) != pins['patch_sha256']):
            raise SystemExit(f'Unexpected engine, shell, resources or patch in {manifest}')
        names.append(patch)
    report['extension_patches'] = len(names)
    report['extension_engine'] = pins['engine']
    if args.source:
        report.update(VERIFY['check_source'](recipe, args.source))
        actual = verify_sources(args.source, names)
        if actual != pins['sources']:
            raise SystemExit('Applied sources differ from the tested extension build')
        report['checked_sources'] = len(actual)
    if args.runtime:
        files = recipe['local_candidate_pins']['files']
        files['libcef.dll'] = pins['engine']
        BASE['check_layout'](args.runtime, files)
        runtime = VERIFY['check_runtime'](recipe, args.runtime)
        report['runtime_files'] = len(runtime)
        report['engine_bytes'] = runtime['libcef.dll']['bytes']
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
