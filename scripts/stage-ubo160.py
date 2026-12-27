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


def check_dll(path: Path, *, engine=True):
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
        # HIGH_ENTROPY_VA, DYNAMIC_BASE, NX_COMPAT. CEF also has GUARD_CF.
        required = 0x4160 if engine else 0x0160
        if flags & required != required:
            raise ValueError('Missing expected DLL characteristics')
    return flags


def stage(original: Path, dll: Path, digest: str, target: Path,
          shell: Path | None = None, shell_sha256: str | None = None,
          resources: Path | None = None, resources_sha256: str | None = None):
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
    replacements = {'libcef.dll': (dll, digest)}
    if (shell is None) != (shell_sha256 is None):
        raise ValueError('Supply --shell and --shell-sha256 together')
    if shell is not None:
        shell = shell.resolve(strict=True)
        if not re.fullmatch('[a-f0-9]{64}', shell_sha256) or SHA256(shell) != shell_sha256:
            raise ValueError('Experimental chrominimum.dll does not match the build log')
        shell_flags = check_dll(shell, engine=False)
        if check_dll(original / 'chrominimum.dll', engine=False) != shell_flags:
            raise ValueError('Different shell DLL characteristics')
        replacements['chrominimum.dll'] = (shell, shell_sha256)
    if (resources is None) != (resources_sha256 is None):
        raise ValueError('Supply --resources and --resources-sha256 together')
    if resources is not None:
        resources = resources.resolve(strict=True)
        if not re.fullmatch('[a-f0-9]{64}', resources_sha256) or SHA256(resources) != resources_sha256:
            raise ValueError('Experimental resources.pak does not match the build log')
        replacements['resources.pak'] = (resources, resources_sha256)
    target.mkdir()
    for name in control:
        dest = target / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(replacements[name][0] if name in replacements else original / name, dest)
    # Only adjust the in-memory copy. Never modify the shipping recipe.
    for name, (_, pin) in replacements.items():
        recipe['local_candidate_pins']['files'][name] = pin
    checked = VERIFY['check_runtime'](recipe, target)
    if {p for p in target.rglob('*') if p.is_file()} != {target / name for name in checked}:
        raise ValueError('Unexpected runtime files')
    changed = [name for name in control if control[name] != checked[name]]
    if set(changed) != replacements.keys():
        raise ValueError(f'Unexpected differences: {changed}')
    result = dict(manifest=manifest, files=len(checked), changed=changed, flags=hex(flags),
                  control=control['libcef.dll'], experiment=checked['libcef.dll'])
    if shell is not None:
        result['shell'] = dict(flags=hex(shell_flags), control=control['chrominimum.dll'],
                               experiment=checked['chrominimum.dll'])
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('original', type=Path)
    parser.add_argument('dll', type=Path)
    parser.add_argument('sha256')
    parser.add_argument('target', type=Path)
    parser.add_argument('--shell', type=Path)
    parser.add_argument('--shell-sha256')
    parser.add_argument('--resources', type=Path)
    parser.add_argument('--resources-sha256')
    args = parser.parse_args()
    print(json.dumps(stage(args.original, args.dll, args.sha256, args.target,
                           args.shell, args.shell_sha256, args.resources, args.resources_sha256), indent=2))
