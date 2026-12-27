"""Prepare offline domain snapshots. Never navigate to an entry or fetch in a build."""
import argparse
import hashlib
import json
import pathlib
import re
import struct
import time
import urllib.request
from email.utils import parsedate_to_datetime

DEST = pathlib.Path(__file__).resolve().parents[1] / "src" / "local_protection"
FEEDS = {
    "cert": ("https://hole.cert.pl/domains/v2/domains.txt", 50000, 450000),
    "malware": ("https://malware-filter.gitlab.io/urlhaus-filter/urlhaus-filter-domains-online.txt", 500, 100000),
}


class Direct(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("Redirect refused")


def snapshot(name, local):
    url, minimum, maximum = FEEDS[name]
    if local:
        data = (local / (name + ".txt")).read_bytes()
        meta = json.loads((local / (name + ".json")).read_bytes())
        if meta["url"] != url or meta["sha"] != hashlib.sha256(data).hexdigest():
            raise ValueError("Invalid input")
        modified = meta["last"]
    else:
        with urllib.request.build_opener(Direct).open(url, timeout=40) as response:
            if response.status != 200 or response.url != url:
                raise ValueError("Unexpected response")
            data = response.read(12 * 1024**2 + 1)
            modified = response.headers["Last-Modified"]
    version = int(parsedate_to_datetime(modified).timestamp())
    if len(data) > 12 * 1024**2 or not -300 <= time.time() - version < 7 * 86400:
        raise ValueError("Size or freshness")
    rules = set()
    for item in data.lower().splitlines():
        if item.startswith(b"#") and name == "malware":
            continue
        labels = item.split(b".")
        if (len(labels) < 2 or len(item) > 253 or
                not all(re.fullmatch(rb"[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?", label)
                        for label in labels)):
            raise ValueError("Malformed domain")
        rules.add(hashlib.sha256(item).digest()[:16])
    if not minimum <= len(rules) <= maximum:
        raise ValueError("Unexpected list size")
    body = struct.pack("<Q", version) + b"".join(sorted(rules))
    binary = hashlib.sha256(body).digest() + body
    path = DEST / (name + ".bin")
    if path.exists() and int.from_bytes(path.read_bytes()[32:40], "little") > version:
        raise ValueError("Refusing rollback")
    path.write_bytes(binary)
    return dict(url=url, modified=modified, count=len(rules),
                source_sha256=hashlib.sha256(data).hexdigest(),
                snapshot_sha256=hashlib.sha256(binary).hexdigest())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--local", type=pathlib.Path, help="Previously captured HTTPS inputs")
    args = parser.parse_args()
    manifest = {name: snapshot(name, args.local) for name in FEEDS}
    (DEST / "sources.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n")
