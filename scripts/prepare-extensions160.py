"""Unpack the two pinned, already downloaded CRX3 inputs into a new local lab.
Only these exact bytes are accepted. This is not a general CRX installer.
"""
import argparse
import base64
import hashlib
import io
import json
import os
import stat
import struct
import zipfile
from pathlib import Path

PACKAGES = {
    'ubo-previous': ('uBlock0_1.78.0.chromium.crx',
                     '5f2c1669a1307f2f9dbac6ff1473dab1f014ddf44cb0a460084a3dd006878d14'),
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


def diagnostic_traffic(data):
    """One pinned, unsigned test variant. Never change the CRX or original copy."""
    if hashlib.sha256(data).hexdigest() != '9598d9a668dc1fe31bcff54521df3858e4cbbe6e0a2d486110963ee55f6d3c9d':
        raise ValueError('Unexpected traffic.js input')
    # In 1.78.2 the tab still describes the previous document while response
    # headers are filtered. Apply the root request's existing trust decision.
    old = b'    if ( pageStore.isTrusted(fctxt) ) { return; }'
    new = '    if ( isRootDoc ? µb.isTrustedSite(fctxt.url) : pageStore.isTrusted(fctxt) ) { return; }'.encode('utf-8')
    changed = data.replace(old, new, 1)
    if hashlib.sha256(changed).hexdigest() != '9b2590732e231942d2645d1f8e11e6b221577af08c2b24269b6e56cb5d34c02b':
        raise ValueError('Unexpected diagnostic result')
    return changed


def check_ubo(folder, target, *, diagnostic=False, installed=False):
    # Reject redirection, changed payloads and extra files, including before
    # restarting a profile whose developer-mode extension is already installed.
    if target.resolve(strict=True) != target:
        raise ValueError('Redirected uBO directory')
    previous = installed and target.name.startswith('1.78.0_')
    metadata = None
    with open_pinned(folder, 'ubo-previous' if previous else 'ubo') as archive:
        expected = {i.filename for i in archive.infolist() if not i.is_dir()}
        hashes = {}
        transformed = []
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
                if installed and rel == '_metadata/computed_hashes.json' and rel not in expected:
                    metadata = file.read_bytes()
                    continue
                if rel not in expected:
                    raise ValueError('Unexpected or modified uBO file')
                payload = archive.read(rel)
                if diagnostic and rel == 'js/traffic.js':
                    payload = diagnostic_traffic(payload)
                content = file.read_bytes()
                if content != payload:
                    # Chromium rewrites its manifest, message catalogs and
                    # certain icons. Include their installed bytes in every
                    # snapshot, never allow this for an unpacked input.
                    if not installed or not (
                        rel == 'manifest.json' or rel.endswith('.png') or
                        rel.startswith('_locales/') and rel.endswith('/messages.json')
                    ):
                        raise ValueError(f'Unexpected or modified uBO file: {rel}')
                    transformed.append(rel)
                if installed:
                    hashes[rel] = hashlib.sha256(content).hexdigest()
                expected.remove(rel)
        if expected:
            raise ValueError('Incomplete uBO directory')
        if installed:
            digest = hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest()
            snapshot = dict(files=len(hashes), transformed=len(transformed), sha256=digest)
            if metadata is not None:
                # Check each block against the final bytes after Chromium's
                # manifest, locale and icon transformations. Never use paths
                # from the metadata before checking the exact file list.
                data = json.loads(metadata)
                entries = data['file_hashes']
                if (data['version'] != 2 or len(entries) != len(hashes)
                        or {entry['path'] for entry in entries} != set(hashes)):
                    raise ValueError('Invalid installed hash file list')
                for entry in entries:
                    size = entry['block_size']
                    if type(size) is not int or not 0 < size <= 2**24 or size % 1024:
                        raise ValueError('Invalid installed hash block size')
                    content = (target / entry['path']).read_bytes()
                    actual = [base64.b64encode(hashlib.sha256(content[i:i+size]).digest()).decode()
                              for i in range(0, max(1, len(content)), size)]
                    if entry['block_hashes'] != actual:
                        raise ValueError('Installed block mismatch: ' + entry['path'])
                snapshot['metadata'] = dict(files=len(entries), bytes=len(metadata),
                                            sha256=hashlib.sha256(metadata).hexdigest())
            return snapshot


def raise_error(error):
    raise error


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--stage-ubo', type=Path)
    mode.add_argument('--stage-tampermonkey', type=Path)
    mode.add_argument('--check-ubo', type=Path)
    mode.add_argument('--snapshot-installed-ubo', type=Path)
    mode.add_argument('--stage-ubo-diagnostic', type=Path)
    mode.add_argument('--check-ubo-diagnostic', type=Path)
    args = parser.parse_args()
    root = args.folder.resolve(strict=True)
    if args.stage_ubo:
        unpack(root, 'ubo', args.stage_ubo.absolute())
        check_ubo(root, args.stage_ubo.absolute())
    elif args.stage_tampermonkey:
        unpack(root, 'tampermonkey', args.stage_tampermonkey.absolute())
    elif args.check_ubo:
        check_ubo(root, args.check_ubo.absolute())
    elif args.snapshot_installed_ubo:
        print(json.dumps(check_ubo(root, args.snapshot_installed_ubo.absolute(), installed=True)))
    elif args.stage_ubo_diagnostic:
        target = args.stage_ubo_diagnostic.absolute()
        unpack(root, 'ubo', target)
        check_ubo(root, target)
        path = target / 'js/traffic.js'
        path.write_bytes(diagnostic_traffic(path.read_bytes()))
        check_ubo(root, target, diagnostic=True)
        print('Diagnostic copy only. Modified js/traffic.js, not the original uBO payload.')
    elif args.check_ubo_diagnostic:
        check_ubo(root, args.check_ubo_diagnostic.absolute(), diagnostic=True)
    else:
        for package in ('ubo', 'tampermonkey'):
            unpack(root, package, root / package)
