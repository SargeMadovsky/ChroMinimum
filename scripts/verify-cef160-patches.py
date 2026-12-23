"""Verify the pinned CEF 160 patch recipe and optional local candidate runtime."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
RECIPE_PATH = ROOT / 'patches/chromium/cef160/recipe.json'


def sha256_lf(path: Path) -> str:
    return hashlib.sha256(path.read_bytes().replace(b'\r\n', b'\n')).hexdigest()


def sha256_raw(path: Path) -> str:
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def check_manifest(recipe: dict) -> dict:
    patch_dir = ROOT / 'patches/chromium/cef160'
    listed = []
    for entry in recipe['patches_in_order']:
        patch = ROOT / entry['patch']
        if not patch.is_file():
            raise SystemExit(f'Missing patch: {entry["patch"]}')
        actual = sha256_lf(patch)
        if actual != entry['sha256']:
            raise SystemExit(f'Patch SHA-256 mismatch for {entry["patch"]}: {actual} != {entry["sha256"]}')
        listed.append(patch.name)
    on_disk = sorted(p.name for p in patch_dir.glob('*.patch'))
    if sorted(listed) != on_disk:
        raise SystemExit(f'Patch directory mismatch: listed={sorted(listed)} on_disk={on_disk}')
    args_file = ROOT / recipe['args_file']
    if sha256_lf(args_file) != recipe['args_sha256']:
        raise SystemExit(f'args.gn SHA-256 mismatch: {args_file}')
    branding = ROOT / recipe['webui_branding']['script']
    if not branding.is_file():
        raise SystemExit(f'Missing branding script: {branding}')
    return {'patches': len(listed), 'args_sha256': recipe['args_sha256']}


def check_runtime(recipe: dict, runtime: Path) -> dict:
    runtime = runtime.resolve(strict=True)
    pins = recipe['local_candidate_pins']['files']
    if not pins:
        raise SystemExit('No pinned build yet')
    checked = {}
    for name, expected in pins.items():
        path = runtime / name
        if not path.is_file():
            raise SystemExit(f'Missing candidate runtime file: {path}')
        actual = sha256_raw(path)
        if actual != expected:
            raise SystemExit(f'Candidate runtime SHA-256 mismatch for {name}: {actual} != {expected}')
        checked[name] = {'bytes': path.stat().st_size, 'sha256': actual}
    credits = runtime / 'CREDITS.html'
    if not credits.is_file() or credits.stat().st_size < 100_000:
        raise SystemExit(f'Full CREDITS.html required in runtime: {credits}')
    return checked


def check_source(recipe: dict, source: Path) -> dict:
    source = source.resolve(strict=True)
    def rev(cwd: Path) -> str:
        return subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=cwd).decode().strip()
    if rev(source) != recipe['chromium_commit']:
        raise SystemExit(f'Chromium commit mismatch in {source}')
    if rev(source / 'cef') != recipe['cef_commit']:
        raise SystemExit(f'CEF commit mismatch in {source / "cef"}')
    return {'chromium_commit': recipe['chromium_commit'], 'cef_commit': recipe['cef_commit']}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runtime', type=Path, help='Verify a CEF 160 runtime against recipe pins')
    parser.add_argument('--source', type=Path, help='Verify pinned Chromium/CEF commits in a source checkout')
    args = parser.parse_args()
    recipe = json.loads(RECIPE_PATH.read_text(encoding='utf-8'))
    report = {'status': 'ok', 'manifest': check_manifest(recipe)}
    if args.runtime:
        report['runtime'] = check_runtime(recipe, args.runtime)
    if args.source:
        report['source'] = check_source(recipe, args.source)
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
