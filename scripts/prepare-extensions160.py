"""Unpack the two pinned, already downloaded CRX3 inputs into a new local lab.
Only these exact bytes are accepted. This is not a general CRX installer.
"""
import argparse
import hashlib
import io
import os
import stat
import struct
import zipfile
from pathlib import Path

PACKAGES = {
    'ubo': ('uBlock0_1.78.2.chromium.crx',
            'c72ff916ad89b734a95c9b958306a2433c70456dacc0665036939904e7815590'),
    'tampermonkey': ('tampermonkey.chrome.crx',
                     'b5167937817e636adeba462ed9bf9b32ff01c2888f78a9afc6aa4f8e655fe872'),
}


def open_pinned(folder, name):
    filename, digest = PACKAGES[name]
    data = (folder / filename).read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f'{filename}: different package, see docs/research/extensions160.md')
    magic, version, size = struct.unpack_from('<4sII', data)
    if magic != b'Cr24' or version != 3:
        raise ValueError('Expected CRX3')
    return zipfile.ZipFile(io.BytesIO(data[12 + size:]))


def unpack(folder, name, target):
    with open_pinned(folder, name) as archive:
        target.mkdir()
        for item in archive.infolist():
            file = target / item.filename
            if not file.resolve().is_relative_to(target):
                raise ValueError('Unsafe filename')
            archive.extract(item, target)
        print(name, len(archive.infolist()), PACKAGES[name][1])


def check_ubo(folder, target):
    # Reject redirection, changed payloads and extra files, including before
    # restarting a profile whose developer-mode extension is already installed.
    if target.resolve(strict=True) != target:
        raise ValueError('Redirected uBO directory')
    with open_pinned(folder, 'ubo') as archive:
        expected = {i.filename for i in archive.infolist() if not i.is_dir()}
        for parent, dirs, files in os.walk(target, onerror=raise_error):
            for name in dirs + files:
                file = Path(parent) / name
                meta = file.lstat()
                if (stat.S_ISLNK(meta.st_mode) or
                        getattr(meta, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                    raise ValueError('Redirected uBO file')
            for name in files:
                file = Path(parent) / name
                rel = file.relative_to(target).as_posix()
                if rel not in expected or file.read_bytes() != archive.read(rel):
                    raise ValueError('Unexpected or modified uBO file')
                expected.remove(rel)
        if expected:
            raise ValueError('Incomplete uBO directory')


def raise_error(error):
    raise error


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--stage-ubo', type=Path)
    mode.add_argument('--check-ubo', type=Path)
    args = parser.parse_args()
    root = args.folder.resolve(strict=True)
    if args.stage_ubo:
        unpack(root, 'ubo', args.stage_ubo.absolute())
        check_ubo(root, args.stage_ubo.absolute())
    elif args.check_ubo:
        check_ubo(root, args.check_ubo.absolute())
    else:
        for package in PACKAGES:
            unpack(root, package, root / package)
