"""Unpack the two pinned, already downloaded CRX3 inputs into a new local lab.
Only these exact bytes are accepted. This is not a general CRX installer.
"""
import hashlib
import io
import struct
import sys
import zipfile
from pathlib import Path

PACKAGES = {
    'ubo': ('uBlock0_1.78.2.chromium.crx',
            'c72ff916ad89b734a95c9b958306a2433c70456dacc0665036939904e7815590'),
    'tampermonkey': ('tampermonkey.chrome.crx',
                     'b5167937817e636adeba462ed9bf9b32ff01c2888f78a9afc6aa4f8e655fe872'),
}


def unpack(folder):
    for name, (filename, digest) in PACKAGES.items():
        data = (folder / filename).read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f'{filename}: different package, see docs/research/extensions160.md')
        magic, version, size = struct.unpack_from('<4sII', data)
        if magic != b'Cr24' or version != 3:
            raise ValueError('Expected CRX3')
        target = folder / name
        target.mkdir()
        with zipfile.ZipFile(io.BytesIO(data[12 + size:])) as archive:
            for item in archive.infolist():
                file = target / item.filename
                if not file.resolve().is_relative_to(target):
                    raise ValueError('Unsafe filename')
                archive.extract(item, target)
            print(name, len(archive.infolist()), digest)


if __name__ == '__main__':
    unpack(Path(sys.argv[1]).resolve(strict=True))
