"""Verify the integrated Windows build with the D094 engine and alpha.18 WebUI."""
import argparse
import json
from pathlib import Path
import re
import runpy
import stat

HERE = Path(__file__).resolve().parent
VERIFY = runpy.run_path(str(HERE / 'verify-cef160-patches.py'))


def integrated_recipe():
    pins = json.loads((HERE / 'integrated160.json').read_bytes())
    base = VERIFY['RECIPE_PATH']
    if VERIFY['sha256_lf'](base) != pins['recipe_sha256']:
        raise SystemExit('Unexpected base recipe for the integrated build')
    recipe = json.loads(base.read_bytes())
    report = VERIFY['check_manifest'](recipe)

    # 0035 for settings is in the base recipe. The separate extension
    # series also begins at 0035. 0044 is a virtual display test only.
    patches = pins['extension_patches_in_order']
    numbers = [*range(35, 44), *range(45, 52)]
    if len(patches) != len(numbers):
        raise SystemExit('Expected extension patches 0035–0043 and 0045–0051')
    for i, entry in zip(numbers, patches):
        name = entry['patch']
        if not re.fullmatch(rf'{i:04d}-[a-z0-9-]+\.patch', name):
            raise SystemExit(f'Unexpected extension patch: {name}')
        path = base.parent / 'experimental' / name
        if not path.is_file() or VERIFY['sha256_lf'](path) != entry['sha256']:
            raise SystemExit(f'Missing or modified extension patch: {name}')
    report['extension_patches'] = len(patches)

    previous = json.loads((HERE / 'extension-windows160.json').read_bytes())
    research = HERE.parent / 'docs/research'
    store = json.loads((research / 'webstore160.json').read_bytes())
    release = json.loads((research / 'release18.json').read_bytes())
    if pins['engine'] != store['engine'] or patches[-1]['sha256'] != store['patch_sha256']:
        raise SystemExit('Expected the verified D094 Web Store engine')
    settings = base.parent / '0035-shell-settings-redesign-ux.patch'
    if (VERIFY['sha256_lf'](settings) != release['patch_sha256'] or
            any(pins[k] != release[k] for k in ('resources', 'settings', 'engine', 'shell'))):
        raise SystemExit('Expected the verified alpha.18 shell and settings')
    if not re.fullmatch('[0-9a-f]{64}', pins['shell']) or pins['shell'] in (
            previous['shell'], store['shell'], '0' * 64):
        raise SystemExit('Expected a pinned release shell')
    files = recipe['local_candidate_pins']['files']
    files.update({'libcef.dll': pins['engine'], 'resources.pak': pins['resources'],
                  'chrominimum.dll': pins['shell']})
    if len(files) != 236:
        raise SystemExit('Expected 236 runtime files')
    return recipe, report


def check_layout(runtime, files):
    # Do not descend into any other directory, including a browser profile.
    def inspect(path):
        info = path.lstat()
        if (stat.S_ISLNK(info.st_mode) or
                getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise SystemExit(f'Unexpected link: {path}')
        return info

    seen = set()
    for directory in (runtime, runtime / 'locales'):
        inspect(directory)
        for path in directory.iterdir():
            info = inspect(path)
            name = path.relative_to(runtime).as_posix()
            if name == 'locales' and stat.S_ISDIR(info.st_mode):
                continue
            if stat.S_ISREG(info.st_mode):
                if name == 'core-running.lock' and not info.st_size:
                    continue
                if name in files:
                    seen.add(name)
                    continue
            raise SystemExit(f'Unexpected entry in runtime: {name}')
    if seen != files.keys():
        raise SystemExit(f'Missing runtime files: {sorted(files.keys() - seen)}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runtime', type=Path, help='Check a clean portable directory before launch')
    args = parser.parse_args()
    recipe, report = integrated_recipe()
    if args.runtime:
        check_layout(args.runtime, recipe['local_candidate_pins']['files'])
        checked = VERIFY['check_runtime'](recipe, args.runtime)
        report.update(files=len(checked), shell=checked['chrominimum.dll'])
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
