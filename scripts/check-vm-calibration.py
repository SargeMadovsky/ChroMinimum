"""Check and summarize a 50-page CM calibration using only the published numeric tables."""
import csv
import re
from math import ceil, isclose, isfinite
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parents[1] / "docs/research"


def rows(name):
    with (ROOT / name).open(encoding="utf-8", newline="") as stream:
        return list(csv.DictReader(stream))


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def verify(runs, frames):
    check(len(runs) == len({r["run"] for r in runs}) == 12, "Expected 12 distinct runs")
    check(all(re.fullmatch("[a-f0-9]{64}", r["kit_sha256"]) for r in runs), "Invalid SHA-256")
    check(len({r["kit_sha256"] for r in runs}) == 1, "Different test kits")
    check([int(f["switch"]) for f in frames] == list(range(1, 601)), "Incomplete frame sequence")
    traces = {r["run"] for r in runs if r["kind"] == "trace"}
    check(set(frames[0]) == traces | {"switch"}, "Frame/run mismatch")
    for env in ("host", "vm"):
        for kind in ("raw", "trace"):
            group = [r for r in runs if r["env"] == env and r["kind"] == kind]
            check(len(group) == 3, f"{env}/{kind}: expected three runs")
    for r in runs:
        name = r["run"]
        check(r["pages"] == "50" and r["switches"] == "600", name)
        check(int(r["threads"]) == (16 if r["env"] == "host" else 4), name)
        check(int(r["frames"]) == (600 if name in traces else 0), name)
        cpu_ms, seconds = float(r["cpu600_ms"]), float(r["round_s"])
        low, high = (0.119, 0.128) if name in traces else (0.074, 0.083)
        check(low * 600 <= seconds <= high * 600, f"{name}: pacing")
        check(float(r["free_min_MiB"]) > 3100 and float(r["system_pct"]) < 60, f"{name}: load")
        expected = {
            "growth_MiB": float(r["ram600_MiB"]) - float(r["ram0_MiB"]),
            "ms_per_switch": cpu_ms / 600,
            "cpu_pct": cpu_ms / (10 * seconds * int(r["threads"])),
            "one_core_pct": cpu_ms / (10 * seconds),
        }
        if name in traces:
            values = sorted(float(f[name]) for f in frames)
            check(all(isfinite(x) and x > 0 for x in values), f"{name}: invalid latency")
            expected.update(frame_ms=median(values), frame_max_ms=max(values),
                            over50=sum(x > 50 for x in values))
            for p in (95, 99):
                expected[f"frame_p{p}_ms"] = values[ceil(len(values) * p / 100) - 1]
        for key, value in expected.items():
            check(isclose(float(r[key]), value, abs_tol=0.00001), f"{name}: {key}")


def main():
    runs = rows("vm-calibration.csv")
    verify(runs, rows("vm-frames.csv"))
    print("metric,host,vm,vm_minus_host")
    for kind, metrics in [
        ("all", "start_ms ram3_MiB cpu3_ms ram_loaded_MiB ram_ready_MiB"),
        ("raw", "ram0_MiB ram600_MiB growth_MiB commit0_MiB commit600_MiB cpu600_ms "
                "ms_per_switch cpu_pct one_core_pct round_s reply_ms"),
        ("trace", "frame_ms frame_p95_ms frame_p99_ms"),
    ]:
        for key in metrics.split():
            host, vm = (median(float(r[key]) for r in runs if r["env"] == env
                               and (kind == "all" or r["kind"] == kind)) for env in ("host", "vm"))
            print(f"{key},{host:.3f},{vm:.3f},{vm - host:.3f}")


if __name__ == "__main__":
    main()
