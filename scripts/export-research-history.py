"""Extract selected numeric results from the original Windows benchmarks."""
from collections import defaultdict
import csv
from io import StringIO
import json
from pathlib import Path
from statistics import median
import math
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[1]
LAB = ROOT / ".local"
OUT = ROOT / "docs/research/history-samples.csv"
BROWSERS = ("CM13", "CM14", "Chrome", "UC", "Edge", "Brave", "Firefox", "Helium")


def read(series, name):
    return json.loads((LAB / series / name).read_text(encoding="utf-8-sig"))


def measurements():
    series = "bench-win-20261217"
    with zipfile.ZipFile(LAB / series / "browser-data.zip") as archive:
        for row in csv.DictReader(archive.read("metrics.csv").decode("utf-8-sig").splitlines()):
            if row["file"].startswith("long-"):
                continue
            browser = "CM13" if row["browser"] == "CM" else row["browser"]
            if browser not in BROWSERS:
                raise ValueError("Unexpected browser")
            if row["scenario"] in ("empty", "tabs5", "tabs20", "tabs50", "after"):
                yield series, "full", browser, row["scenario"] + ".private", float(row["private_MiB"])

    series = "minimize-live-20261217"
    runs = read(series, "verified.json")
    for variant in ("ref", "candidate"):
        for run in ("4", "5"):
            for state in ("idleMin", "videoMin"):
                yield series, state, variant, "cpu", runs[variant + run]["samples"][state]["tree"]

    series = "tabs-lab-20261217"
    tabs = read(series, "metrics.json")
    for variant in ("ref", "cache", "fast", "chromium"):
        for run in tabs[variant]["runs"].values():
            for key in ("ms", "switch5", "switch20", "switch50", "raf50"):
                yield series, "tabs", variant, key, run[key]

    series = "net-lab-20261217"
    for name, run in read(series, "metrics.json")["runs"].items():
        variant = name.rstrip("0123456789")
        if variant not in ("ref", "stock", "chromium", "once"):
            raise ValueError("Unexpected network variant")
        for key in ("tiny", "fetchSVG", "imgPNG", "dataPNG", "hotPNG"):
            yield series, "net", variant, key + ".total", run[key]["total"]

    series = "pgo-control-20261218"
    pgo = read(series, "summary.json")
    for key in ("start.ready", "full.open50", "full.tabs50.private", "full.background.cpu",
                "tabs.ms", "tabs.switch50", "tabs.raf50"):
        group, metric = key.split(".", 1)
        for variant, stat in (("off", "baseline"), ("pgo", "experiment")):
            samples = pgo[key][variant]
            if len(samples) != pgo[key]["pairs"] or not math.isclose(median(samples), pgo[key][stat]):
                raise ValueError(key)
            for value in samples:
                yield series, group, variant, metric, value

    series = "alpha14-bench"
    fields = {
        "start": ("ready", "frame"),
        "full": ("open50", "switch50", "tabs50.private", "after.private"),
        "long": ("background.cpu",),
        "warmnet": ("tiny.total", "fetchSVG.total", "imgPNG.total", "dataPNG.total", "hotPNG.total"),
        "warm": ("ms", "req", "raf50"),
        "restore": ("start", "initial", "again", "first", "five"),
        **{f"memory{n}": ("privateWS", "renderers") for n in (1, 10, 50)},
        **{f"heavy{n}": ("pws", "stall", "cpu") for n in (1, 10)},
    }
    for run in read(series, "runs.json")["measurements"]:
        if not run["used"]:
            continue
        browser, group = run["browser"], run["group"]
        if browser not in BROWSERS:
            raise ValueError("Unexpected browser")
        for key in fields.get(group, ()):
            value = run["metrics"]
            for part in key.split("."):
                value = value[part]
            yield series, group, browser, key, value


def export():
    grouped = defaultdict(list)
    for *key, value in measurements():
        if type(value) not in (int, float) or not math.isfinite(value):
            raise ValueError(key)
        grouped[tuple(key)].append(value)
    reference = read("alpha14-bench", "metrics.json")
    stream = StringIO()
    writer = csv.writer(stream, lineterminator="\n")
    width = max(map(len, grouped.values()))
    writer.writerow(["series", "scenario", "variant", "metric", "unit", "n", "min", "median", "max",
                     *[f"sample_{i+1}" for i in range(width)]])
    for key, samples in sorted(grouped.items()):
        series, group, variant, metric = key
        if series == "alpha14-bench":
            expected = reference[group][variant][metric]
            if len(samples) != expected["n"] or not math.isclose(median(samples), expected["median"]):
                raise ValueError(key)
        unit = {"private": "MiB", "privateWS": "MiB", "pws": "MiB", "first": "MiB", "five": "MiB",
                "cpu": "percent", "renderers": "count"}.get(metric.split(".")[-1], "ms")
        values = [min(samples), median(samples), max(samples), *samples]
        writer.writerow([*key, unit, len(samples), *[round(x, 6) for x in values],
                         *([""] * (width - len(samples)))])
    return stream.getvalue()


if __name__ == "__main__":
    result = export()
    if sys.argv[1:] == ["--check"]:
        if OUT.read_text(encoding="utf-8") != result:
            sys.exit("Historical samples differ from the local results")
    elif not sys.argv[1:]:
        OUT.write_text(result, encoding="utf-8", newline="\n")
    else:
        sys.exit("Expected no arguments or --check")
    print(f"{OUT.name}: {len(result.splitlines()) - 1} metrics.")
