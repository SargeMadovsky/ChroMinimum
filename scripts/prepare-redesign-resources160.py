"""Reproduce the D084 or alpha.18 settings overlay in a new file."""
import argparse
import hashlib
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
RECIPE = HERE.parent / 'patches/chromium/cef160/recipe.json'
SHARED = 18437  # IDR_SETTINGS_SHARED_ROLLUP_JS in this CEF 160 build.


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('chromium_src', type=Path, help='Pinned Chromium checkout with GRIT')
    parser.add_argument('base', type=Path, help='Original branded resources.pak')
    parser.add_argument('settings', type=Path, help='gen/chrome/settings_resources.pak built with 0035')
    parser.add_argument('output', type=Path, help='New resources.pak outside either build')
    parser.add_argument('--alpha18', action='store_true', help='Use the alpha.18 settings build')
    args = parser.parse_args()
    manifest = (HERE.parent / 'docs/research/release18.json' if args.alpha18
                else HERE / 'redesign-install160.json')
    pins = json.loads(manifest.read_bytes())
    base = args.base.read_bytes()
    settings = args.settings.read_bytes()
    recipe = json.loads(RECIPE.read_bytes())
    if hashlib.sha256(base).hexdigest() != recipe['local_candidate_pins']['files']['resources.pak']:
        raise SystemExit('Base pack does not match the CEF 160 recipe')
    if hashlib.sha256(settings).hexdigest() != pins['settings']:
        raise SystemExit('Unexpected settings build for the selected version')

    sys.path.insert(0, str(args.chromium_src.resolve(strict=True) / 'tools/grit'))
    from grit.format import data_pack
    original = data_pack.ReadDataPackFromString(base)
    updated = data_pack.ReadDataPackFromString(settings).resources
    if {k for k, value in updated.items() if original.resources.get(k) != value} != {SHARED}:
        raise SystemExit('Expected a change to the shared settings bundle only')
    resources = dict(original.resources)
    resources[SHARED] = updated[SHARED]
    output = data_pack.WriteDataPackToString(resources, original.encoding)
    if (hashlib.sha256(output).hexdigest() != pins['resources'] or
            data_pack.ReadDataPackFromString(output).resources != resources):
        raise SystemExit('Unexpected resource pack for the selected version')
    with args.output.open('xb') as file:
        file.write(output)
    print(pins['resources'])


if __name__ == '__main__':
    main()
