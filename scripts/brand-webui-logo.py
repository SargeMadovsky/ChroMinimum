"""Put the ChroMinimum logo into Chromium's WebUI toolbars (CEF 158).

cr-toolbar (downloads, settings, passwords, history, ...) shows
//resources/images/chrome_logo_dark.svg in the dark theme and
chrome://theme/current-channel-logo (IDR_PRODUCT_LOGO_32) in the light one.
Replaces exactly these three resources; every other resource stays byte-equal.
Never alters DLLs or the input packs. Usage:
  brand-webui-logo.py --chromium-src DIR --input-dir DIR --output-dir NEW_DIR
"""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import sys

DARK_SVG = 52272       # IDR_WEBUI_IMAGES_CHROME_LOGO_DARK_SVG
PRODUCT_LOGO_32 = 15304  # IDR_PRODUCT_LOGO_32 (current-channel-logo)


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
    plan = {
        'resources.pak': (DARK_SVG, gzip.compress(svg, compresslevel=9, mtime=0)),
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
        if rid == DARK_SVG and b'<svg' not in gzip.decompress(old):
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
