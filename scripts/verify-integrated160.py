"""Verify the alpha.19 Windows build or its alpha.18 control."""
import argparse
import json
from pathlib import Path
import re
import runpy
import stat

HERE = Path(__file__).resolve().parent
VERIFY = runpy.run_path(str(HERE / 'verify-cef160-patches.py'))


def integrated_recipe(*, alpha18=False):
    pins = json.loads((HERE / 'integrated160.json').read_bytes())
    base = VERIFY['RECIPE_PATH']
    if VERIFY['sha256_lf'](base) != pins['recipe_sha256']:
        raise SystemExit('Unexpected base recipe for the integrated build')
    recipe = json.loads(base.read_bytes())
    report = VERIFY['check_manifest'](recipe)

    # 0035 for settings is in the base recipe. The separate extension
    # series also begins at 0035. 0044 is a virtual display test only.
    patches = pins['extension_patches_in_order']
    numbers = [*range(35, 44), *range(45, 56)]
    if len(patches) != len(numbers):
        raise SystemExit('Expected extension patches 0035–0043 and 0045–0055')
    for i, entry in zip(numbers, patches):
        name = entry['patch']
        if not re.fullmatch(rf'{i:04d}-[a-z0-9-]+\.patch', name):
            raise SystemExit(f'Unexpected extension patch: {name}')
        path = base.parent / 'experimental' / name
        if not path.is_file() or VERIFY['sha256_lf'](path) != entry['sha256']:
            raise SystemExit(f'Missing or modified extension patch: {name}')
    research = HERE.parent / 'docs/research'
    store = json.loads((research / 'webstore160.json').read_bytes())
    control = json.loads((research / 'release18.json').read_bytes())
    release = json.loads((research / 'release19.json').read_bytes())
    count = numbers.index(51) + 1
    if control['engine'] != store['engine'] or patches[count - 1]['sha256'] != store['patch_sha256']:
        raise SystemExit('Expected the verified D094 Web Store engine')
    engine = control['engine']
    stages = ('integrity', 'writes', 'guards', 'ui')
    for stage, patch in zip(stages, patches[count:], strict=True):
        proof = json.loads((HERE / f'extension-{stage}160.json').read_bytes())
        if (proof['base_engine'] != engine or proof['engine'] == engine or
                patch != {'patch': proof['patch'], 'sha256': proof['patch_sha256']} or
                any(proof[k] != control[k] for k in ('resources', 'shell'))):
            raise SystemExit(f'Unexpected extension build: {stage}')
        engine = proof['engine']
    settings = base.parent / '0035-shell-settings-redesign-ux.patch'
    if (pins['engine'] != engine or VERIFY['sha256_lf'](settings) != release['patch_sha256'] or
            any(release[k] != control[k] for k in ('patch_sha256', 'resources', 'settings')) or
            any(pins[k] != release[k] for k in ('resources', 'settings', 'engine', 'shell'))):
        raise SystemExit('Expected the verified alpha.19 engine, shell and settings')
    if not re.fullmatch('[0-9a-f]{64}', pins['shell']) or pins['shell'] in (
            control['shell'], store['shell'], '0' * 64):
        raise SystemExit('Expected a pinned release shell')
    report['extension_patches'] = count if alpha18 else len(patches)
    if alpha18:
        pins = control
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
    parser.add_argument('--alpha18', action='store_true', help='Check the previous Windows release')
    args = parser.parse_args()
    recipe, report = integrated_recipe(alpha18=args.alpha18)
    if args.runtime:
        check_layout(args.runtime, recipe['local_candidate_pins']['files'])
        checked = VERIFY['check_runtime'](recipe, args.runtime)
        report.update(files=len(checked), shell=checked['chrominimum.dll'])
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
