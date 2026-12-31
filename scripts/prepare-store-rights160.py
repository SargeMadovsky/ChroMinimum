"""Check two pinned uBlock Origin Lite CRX3 files without unpacking or running them.

The Web Store URL is live. Fail closed when it starts serving another build.
Requires cryptography, as does signed-fixture160.py.
"""
import argparse
import hashlib
import io
import json
from pathlib import Path
import struct
import urllib.request
import zipfile

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa

EXTENSION = "ddkjiahejlhfcafbddmgiahcphecmpfh"
STORE_KEY = "61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf"
UPDATE = "https://clients2.google.com/service/update2/crx"
OLD = "2025.831.1814"
NEW = "2026.1228.1533"
PACKAGES = {
    OLD: ("ce9357ee4f3dac6b176b8d3603e40b3372f48df19365d88c809d857201a585de",
          "https://raw.githubusercontent.com/keremburakyilmaz/website-fingerprinting/"
          "aa28bb9673de0e2b53652d5127bd539665560522/website-calls/extensions/chromium-crx/"
          "ublock_origin_lite.crx"),
    NEW: ("20dfbe5ed712c41d0894a559b67fd03bd19afb004100f2f596c5d2e7a37b2ee0",
          f"{UPDATE}?response=redirect&prodversion=160.0.8195.19&acceptformat=crx3"
          f"&x=id%3D{EXTENSION}%26v%3D{OLD}%26uc"),
}


def varint(stream):
    value = 0
    for shift in range(0, 64, 7):
        byte, = stream.read(1)
        value |= (byte & 127) << shift
        if byte < 128:
            return value
    raise ValueError("Oversized varint")


def fields(data):
    # Only the length-delimited protobuf fields found in these pinned headers.
    result = {}
    stream = io.BytesIO(data)
    while stream.tell() < len(data):
        tag = varint(stream)
        size = varint(stream)
        if tag & 7 != 2 or size > len(data) - stream.tell():
            raise ValueError("Unexpected header field")
        result.setdefault(tag >> 3, []).append(stream.read(size))
    return result


def verify(raw, version):
    digest = hashlib.sha256(raw).hexdigest()
    if digest != PACKAGES[version][0]:
        raise ValueError(f"Unexpected SHA-256 for {version}: {digest}")
    magic, fmt, size = struct.unpack("<4sII", raw[:12])
    if (magic, fmt) != (b"Cr24", 3):
        raise ValueError("Expected CRX3")
    header = fields(raw[12:12+size])
    payload = raw[12+size:]
    signed, = header[10000]
    ident, = fields(signed)[1]
    if "".join(chr(97 + int(c, 16)) for c in ident.hex()) != EXTENSION:
        raise ValueError("Wrong extension")
    message = b"CRX3 SignedData\0" + struct.pack("<I", len(signed)) + signed + payload
    keys = []
    for kind in (2, 3):
        for proof in header[kind]:
            item = fields(proof)
            key, = item[1]
            signature, = item[2]
            public = serialization.load_der_public_key(key)
            if kind == 2 and isinstance(public, rsa.RSAPublicKey):
                public.verify(signature, message, padding.PKCS1v15(), hashes.SHA256())
            elif kind == 3 and isinstance(public, ec.EllipticCurvePublicKey):
                public.verify(signature, message, ec.ECDSA(hashes.SHA256()))
            else:
                raise ValueError("Wrong signature type")
            keys.append(hashlib.sha256(key).hexdigest())
    if STORE_KEY not in keys or not any(k.startswith(ident.hex()) for k in keys):
        raise ValueError("Missing publisher or extension signature")
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        if (archive.testzip() or manifest["version"] != version or manifest["manifest_version"] != 3
                or manifest["update_url"] != UPDATE or manifest["host_permissions"] != ["<all_urls>"]
                or manifest.get("optional_permissions") or manifest.get("optional_host_permissions")):
            raise ValueError("Unexpected package contents")
    return dict(version=version, sha256=digest, bytes=len(raw), keys=sorted(keys),
                permissions=sorted(manifest["permissions"]), hosts=manifest["host_permissions"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--download", action="store_true", help="fetch missing files only")
    args = parser.parse_args()
    pending = {}
    records = {}
    for version, (digest, url) in PACKAGES.items():
        file = args.directory / ((digest if version == OLD else version) + ".crx")
        if args.download and not file.exists():
            with urllib.request.urlopen(url, timeout=90) as response:
                raw = response.read(16 * 1024 * 1024)
            pending[file] = raw
        else:
            raw = file.read_bytes()
        records[version] = verify(raw, version)
    old, new = records.values()
    extra = {"alarms", "offscreen", "unlimitedStorage", "userScripts"}
    if old["keys"] != new["keys"] or set(new["permissions"]) != set(old["permissions"]) | extra:
        raise ValueError("The two packages do not match the test case")
    for file, raw in pending.items():
        file.parent.mkdir(parents=True, exist_ok=True)
        with file.open("xb") as output:
            output.write(raw)
    print(json.dumps(dict(id=EXTENSION, packages=records, added=sorted(extra)), indent=2))


if __name__ == "__main__":
    main()
