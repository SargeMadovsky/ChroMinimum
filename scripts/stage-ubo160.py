"""Assemble a private CM 160 test directory, never an installer or an update."""
import argparse
import json
from pathlib import Path
import re
import runpy
import shutil
import struct

VERIFY = runpy.run_path(str(Path(__file__).with_name('verify-cef160-patches.py')))
SHA256 = VERIFY['sha256_raw']


def check_dll(path: Path):
    with path.open('rb') as stream:
        if stream.read(2) != b'MZ':
            raise ValueError('Expected a PE image')
        stream.seek(60)
        offset, = struct.unpack('<I', stream.read(4))
        stream.seek(offset)
        if stream.read(6) != b'PE\0\0\x64\x86':
            raise ValueError('Expected AMD64')
        optional = offset + 24
        stream.seek(optional)
        if stream.read(2) != b'\x0b\x02':
            raise ValueError('Expected PE32+')
        stream.seek(optional + 70)
        flags, = struct.unpack('<H', stream.read(2))
        # HIGH_ENTROPY_VA, DYNAMIC_BASE, NX_COMPAT, GUARD_CF.
        if flags & 0x4160 != 0x4160:
            raise ValueError('Missing expected DLL characteristics')
    return flags


def stage(original: Path, dll: Path, digest: str, target: Path):
    original = original.resolve(strict=True)
    dll = dll.resolve(strict=True)
    target = target.resolve()
    if target.is_relative_to(original) or target.exists():
        raise ValueError('Use a new directory outside the control build')
    recipe = json.loads(VERIFY['RECIPE_PATH'].read_text(encoding='utf-8'))
    manifest = VERIFY['check_manifest'](recipe)
    control = VERIFY['check_runtime'](recipe, original)
    if not re.fullmatch('[a-f0-9]{64}', digest) or SHA256(dll) != digest:
        raise ValueError('Experimental libcef.dll does not match the build log')
    if digest == control['libcef.dll']['sha256']:
        raise ValueError('Expected a different libcef.dll')
    flags = check_dll(dll)
    if check_dll(original / 'libcef.dll') != flags:
        raise ValueError('Different DLL characteristics')
    target.mkdir()
    for name in control:
        dest = target / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(dll if name == 'libcef.dll' else original / name, dest)
    # Only adjust this copy of the manifest in memory. Keep the shipping
    # recipe and all non-engine files exactly as they were.
    recipe['local_candidate_pins']['files']['libcef.dll'] = digest
    checked = VERIFY['check_runtime'](recipe, target)
    changed = [name for name in control if control[name] != checked[name]]
    if changed != ['libcef.dll']:
        raise ValueError(f'Unexpected differences: {changed}')
    return dict(manifest=manifest, files=len(checked), changed=changed, flags=hex(flags),
                control=control['libcef.dll'], experiment=checked['libcef.dll'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('original', type=Path)
    parser.add_argument('dll', type=Path)
    parser.add_argument('sha256')
    parser.add_argument('target', type=Path)
    args = parser.parse_args()
    print(json.dumps(stage(args.original, args.dll, args.sha256, args.target), indent=2))
