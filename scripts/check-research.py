"""Check the project journal against available local results. No network access."""
import argparse
import csv
import hashlib
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
INDEX = ROOT / "docs/research/index.csv"
LAB = ROOT / ".local"
HEADER = ["series", "report", "sha256", "archive", "archive_sha256"]


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inspect(name):
    folder = LAB / name
    report = folder / "REPORT.md"
    if not report.is_file():
        report = folder / "interpretation.md"
    archives = sorted(folder.glob("*.zip"))
    if len(archives) > 1:
        raise ValueError(f"{name}: select one summary archive")
    archive = archives[0] if archives else None
    return [name, report.name, digest(report), archive.name if archive else "",
            digest(archive) if archive else ""]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--record", nargs="+", default=[], metavar="cm-NAME",
                        help="Record only the named series after reviewing their results")
    parser.add_argument("--require-local", action="store_true",
                        help="Also require reports absent from this checkout")
    args = parser.parse_args()
    journal = (ROOT / "docs/RESEARCH.md").read_text(encoding="utf-8")
    documented = set(re.findall(r"\x60(cm-[a-z0-9_-]+)\x60", journal))
    records = {}
    if INDEX.exists():
        with INDEX.open(encoding="utf-8", newline="") as stream:
            reader = csv.reader(stream)
            if next(reader, []) != HEADER:
                parser.error("Unexpected index header")
            for row in reader:
                name, report, sha, archive, sha_zip = row
                if name in records or not re.fullmatch(r"cm-[a-z0-9_-]+", name):
                    parser.error(f"Invalid or duplicate series: {name}")
                if report not in ("REPORT.md", "interpretation.md") or not re.fullmatch("[a-f0-9]{64}", sha):
                    parser.error(f"Invalid report entry: {name}")
                if (archive or sha_zip) and not (archive.endswith(".zip") and re.fullmatch("[a-f0-9]{64}", sha_zip)):
                    parser.error(f"Invalid archive entry: {name}")
                records[name] = row
    found = {p.parent.name for mask in ("cm-*/REPORT.md", "cm-*/interpretation.md")
             for p in LAB.glob(mask)}
    local = {name: inspect(name) for name in sorted(found)}
    for name in args.record:
        if name not in documented or name not in local:
            parser.error(f"{name} needs both a journal entry and a local report")
        if name in records and records[name][3] and not local[name][3]:
            parser.error(f"{name}: previous archive missing")
        records[name] = local[name]
    errors = []
    for name in sorted(found | records.keys() | documented):
        if name not in documented:
            errors.append(f"{name}: missing from docs/RESEARCH.md")
        if name not in records:
            errors.append(f"{name}: missing from index.csv")
        elif name in local and records[name] != local[name]:
            errors.append(f"{name}: report or archive changed, review before recording")
        elif name not in local and (args.require_local or (LAB / name).exists()):
            errors.append(f"{name}: missing local report")
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    if args.record:
        with INDEX.open("w", encoding="utf-8", newline="") as stream:
            writer = csv.writer(stream, lineterminator="\n")
            writer.writerow(HEADER)
            writer.writerows(records[name] for name in sorted(records))
    print(f"Journal: {len(records)} series. Local reports checked: {len(local)}. "
          f"Local archives checked: {sum(bool(r[3]) for r in local.values())}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
