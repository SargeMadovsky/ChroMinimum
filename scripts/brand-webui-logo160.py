"""Put the ChroMinimum logo into Chromium's WebUI toolbars (CEF 160).

cr-toolbar (downloads, settings, passwords, history, ...) shows
//resources/images/chrome_logo_dark.svg in the dark theme and
chrome://theme/current-channel-logo (IDR_PRODUCT_LOGO_32) in the light one.
Replaces exactly these three resources; every other resource stays byte-equal.
Never alters DLLs or the input packs. Usage:
  brand-webui-logo160.py --chromium-src DIR --input-dir DIR --output-dir NEW_DIR
"""
import argparse
import subprocess
import hashlib
import io
import json
from pathlib import Path
import sys

def resource_id(directory, symbol, names):
    values = []
    for name in names:
        rows = (directory / (name + '.pak.info')).read_text(encoding='utf8').splitlines()
        matches = [int(row.split(',')[1]) for row in rows if row.startswith(symbol + ',')]
        if len(matches) != 1:
            raise ValueError(f'Missing or ambiguous {symbol} in {name}')
        values += matches
    if len(set(values)) != 1:
        raise ValueError(f'Inconsistent resource ids for {symbol}')
    return values[0]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def png(source, size):
    from PIL import Image
    out = io.BytesIO()
    Image.open(source).convert('RGBA').resize((size, size), Image.LANCZOS).save(out, 'PNG', optimize=True)
    return out.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chromium-src', type=Path, required=True)
    parser.add_argument('--input-dir', type=Path, required=True)
    parser.add_argument('--output-dir', type=Path, required=True)
    args = parser.parse_args()
    if args.output_dir.exists():
        raise ValueError('Output directory must be new')
    sys.path.insert(0, str(args.chromium_src / 'tools/grit'))
    from grit.format import data_pack
    repo = Path(__file__).resolve().parents[1]
    svg = (repo / 'assets/chrominimum.svg').read_bytes()
    big = repo / 'assets/chrominimum.png'
    DARK_SVG = resource_id(args.input_dir, 'IDR_WEBUI_IMAGES_CHROME_LOGO_DARK_SVG', ['resources'])
    PRODUCT_LOGO_32 = resource_id(args.input_dir, 'IDR_PRODUCT_LOGO_32', ['chrome_100_percent', 'chrome_200_percent'])
    from grit.node import zstd_util
    zstd = str(args.input_dir / 'zstd.exe')
    zstd_util.SetZstdCommand([zstd])
    def decode(blob):
        return subprocess.check_output([zstd, '-q', '-d', '-c'], input=blob)
    compressed = zstd_util.ZstdCompress(svg, zstd_util.ParseCompressLevel('zstd'))
    if decode(compressed) != svg:
        raise ValueError('SVG roundtrip failed')
    plan = {
        'resources.pak': (DARK_SVG, compressed),
        'chrome_100_percent.pak': (PRODUCT_LOGO_32, png(big, 32)),
        'chrome_200_percent.pak': (PRODUCT_LOGO_32, png(big, 64)),
    }
    args.output_dir.mkdir(parents=True)
    report = {'logo_svg_sha256': sha(svg), 'packs': {}}
    for name, (rid, data) in plan.items():
        original = (args.input_dir / name).read_bytes()
        pack = data_pack.ReadDataPackFromString(original)
        old = pack.resources[rid]
        # Identity checks: the slot holds what we expect to replace.
        if rid == DARK_SVG and b'<svg' not in decode(old):
            raise ValueError('Dark logo resource is not an SVG')
        if rid == PRODUCT_LOGO_32 and not old.startswith(b'\x89PNG'):
            raise ValueError(f'{name}: product logo is not a PNG')
        resources = dict(pack.resources)
        resources[rid] = data
        result = data_pack.WriteDataPackToString(resources, pack.encoding)
        checked = data_pack.ReadDataPackFromString(result)
        changed = [k for k in pack.resources if pack.resources[k] != checked.resources[k]]
        if set(pack.resources) != set(checked.resources) or changed != [rid]:
            raise ValueError(f'{name}: unexpected resource changes')
        (args.output_dir / name).write_bytes(result)
        report['packs'][name] = dict(resource_id=rid, input_sha256=sha(original), output_sha256=sha(result),
                                     size_delta_bytes=len(result) - len(original))
    (args.output_dir / 'branding.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report))


if __name__ == '__main__':
    main()
