"""Check anonymised CM 160 measurements and re-compute paired results, offline."""
import csv
from math import ceil, isfinite
from pathlib import Path
from statistics import mean, median

DATA = Path(__file__).resolve().parents[1] / "docs" / "research"
ORDERS = ("ab", "ba", "ba", "ab", "ab", "ba")
N = 50
CORES = 16


def check(condition, message):
    if not condition:
        raise ValueError(message)


def read(name):
    with (DATA / name).open(encoding="utf-8", newline="") as stream:
        for row in csv.DictReader(stream):
            result = {}
            for column, value in row.items():
                if column in ("arm", "order"):
                    result[column] = value
                else:
                    result[column] = float(value)
                    check(isfinite(result[column]), f"{name}: nonfinite {column}")
            yield result


def summarise(key, run, links):
    pair, arm = key
    check(run["order"] == ORDERS[pair - 1], f"Wrong order {key}")
    check(run["initial_docs"] == run["early_hold"] == N, f"Missing pages {key}")
    check(not run["focus_losses"] and run["n_disabled"] == (arm == "b"),
          f"Invalid test window or flag {key}")
    check(len(links) == N, f"Incomplete links {key}")
    check([r["tab"] for r in links] == list(range(1, N + 1)), f"Tab order {key}")
    for i, row in enumerate(links):
        hint = (i + pair - 1) % 2 == 0
        check(row["hint"] == row["speculative"] == row["prefetch"] == hint,
              f"Prefetch mismatch {key}, tab {i+1}")
        check((row["sent_before_click_beacon_ms"] > 0) == hint,
              f"Unexpected response before click {key}, tab {i+1}")
        check(row["prerendering"] == row["activations"] == row["activation_ms"] == 0,
              f"Unexpected prerender {key}, tab {i+1}")
        check(0 < row["eval_ms"] <= row["fcp_ms"] and row["load_ms"] > 0,
              f"Invalid document timing {key}, tab {i+1}")
        check(row["lead_ms"] >= 399 and row["server_ms"] >= 59,
              f"Missing test delay {key}, tab {i+1}")
    out = {}
    last = 0
    for stage in ("plain", "hint", "nav0", "end"):
        check(run[stage + "_s"] > last, f"Unordered snapshots {key}")
        last = run[stage + "_s"]
        check(run[stage + "_renderers"] >= N, f"Missing renderers {key}")
        for field in ("own", "commit", "renderer_own"):
            name = stage + "_" + field
            check(run[name] > 0, f"Invalid memory {key}")
            out[name] = run[name]
    for field in ("own", "commit"):
        out["hint_minus_plain_" + field] = run["hint_" + field] - run["plain_" + field]
        out["end_minus_hint_" + field] = run["end_" + field] - run["hint_" + field]
    out["cpu_before_hints_ms"] = run["plain_cpu"]
    out["cpu_hints_ms"] = run["hint_cpu"] - run["plain_cpu"]
    out["cpu_nav_ms"] = run["nav0_cpu"] - run["hint_cpu"]
    out["cpu_to_end_ms"] = run["end_cpu"]
    out["nav_seconds"] = run["nav0_s"] - run["hint_s"]
    out["cpu_nav_pct"] = out["cpu_nav_ms"] / (10 * CORES * out["nav_seconds"])
    out["nav_billion_cycles"] = run["nav_cycles"] / 1e9
    out["system_nav_pct"] = run["system_nav_pct"]
    for expected, name in ((1, "hint"), (0, "plain")):
        rows = [r for r in links if r["hint"] == expected]
        for field in ("load_ms", "fcp_ms"):
            times = sorted(r[field] for r in rows)
            out[f"{name}_{field}_p50"] = median(times)
            out[f"{name}_{field}_p95"] = times[ceil(.95 * len(times)) - 1]
            out[f"{name}_{field}_mean"] = mean(times)
    return out


def main():
    runs = list(read("prerender160.csv"))
    links = list(read("prerender160-links.csv"))
    keys = [(i, a) for i, order in enumerate(ORDERS, 1) for a in order]
    check([(r["pair"], r["arm"]) for r in runs] == keys, "Missing or reordered runs")
    check(len(links) == N * len(keys), "Unexpected link count")
    values = {}
    for key, run in zip(keys, runs):
        rows = [r for r in links if (r["pair"], r["arm"]) == key]
        values[key] = summarise(key, run, rows)
    print(f"Verified {len(runs)} runs, {len(links)} links, "
          f"{sum(r['prefetch'] for r in links):.0f} prefetch hits, 0 activations")
    print(f"{'Metric':28s} {'A':>11s} {'B':>11s} {'paired B-A':>11s} "
          f"{'min':>11s} {'max':>11s} {'B-A %':>10s}")
    for field in values[keys[0]]:
        pairs = [(values[i, 'a'][field], values[i, 'b'][field])
                 for i in range(1, len(ORDERS) + 1)]
        diffs = [b - a for a, b in pairs]
        stats = [median(a for a, b in pairs), median(b for a, b in pairs),
                 median(diffs), min(diffs), max(diffs)]
        relative = ""
        if "_minus_" not in field and all(a > 0 for a, b in pairs):
            relative = f"{median(100*(b-a)/a for a,b in pairs):10.3f}"
        print(f"{field:28s}", *(f"{x:11.4f}" for x in stats), relative)


if __name__ == "__main__":
    main()
