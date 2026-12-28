"""Generate inert local MV3 CRX3 fixtures with ephemeral test keys. Requires cryptography."""
import hashlib
import io
import json
from pathlib import Path
import struct
import sys
import zipfile

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa


def field(number, value):
    # A length-delimited protobuf field.
    def varint(n):
        return bytes([n]) if n < 128 else bytes([(n & 127) | 128]) + varint(n >> 7)
    return varint(number * 8 + 2) + varint(len(value)) + value


def sample(folder, key, version, name, title="CM permission check"):
    public = key.public_key().public_bytes(serialization.Encoding.DER,
                                           serialization.PublicFormat.SubjectPublicKeyInfo)
    identifier = hashlib.sha256(public).digest()[:16]
    manifest = {"manifest_version": 3, "name": title, "version": version,
                "permissions": ["storage"], "action": {}}
    if version == "2.0":
        manifest["permissions"].append("bookmarks")
        manifest["host_permissions"] = ["https://example.org/*"]
    raw = io.BytesIO()
    with zipfile.ZipFile(raw, "w") as archive:
        archive.writestr("manifest.json", json.dumps(manifest))
    payload = raw.getvalue()
    signed = field(1, identifier)
    data = b"CRX3 SignedData\0" + struct.pack("<I", len(signed)) + signed + payload
    proof = key.sign(data, padding.PKCS1v15(), hashes.SHA256())
    header = field(2, field(1, public) + field(2, proof)) + field(10000, signed)
    with (folder / ("probe-" + name + ".crx")).open("xb") as file:
        file.write(b"Cr24" + struct.pack("<II", 3, len(header)) + header + payload)
    return "".join(chr(97 + int(c, 16)) for c in identifier.hex())


if __name__ == "__main__":
    root = Path(sys.argv[1]).resolve(strict=True)
    first = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    extension_id = sample(root, first, "1.0", "1")
    updated_id = sample(root, first, "2.0", "2")
    other_id = sample(root, other, "2.0", "other")
    assert updated_id == extension_id != other_id
    result = dict(name="CM permission check", id=extension_id, mv=3)
    if "--panel" in sys.argv[2:]:
        result["panel"] = []
        for label, title in (("reader", "Reader"), ("notes", "Page notes and highlights for long articles")):
            key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            identifier = sample(root, key, "1.0", label, title)
            result["panel"].append(dict(name=title, id=identifier, mv=3, version="1.0", label=label))
    print(json.dumps(result))
