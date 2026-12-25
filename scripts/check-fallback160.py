"""Validate and summarise the isolated CEF 160 fallback prefetch experiment."""
import csv
from math import ceil, isfinite
from pathlib import Path
from statistics import mean, median

DATA = Path(__file__).resolve().parents[1] / "docs" / "research"
ORDER = ("ab", "ba", "ba", "ab", "ab", "ba")
N, CORES = 50, 16
GROUPS = ("doc", "hold", "target", "extra", "all")
FIELDS = ("requests", "req_bytes", "resp_bytes", "body_bytes", "http_bytes")


def check(ok, message):
    if not ok:
        raise ValueError(message)


def read(name):
    with (DATA / name).open(encoding="utf-8", newline="") as stream:
        for row in csv.DictReader(stream):
            for field in row:
                if field not in ("arm", "order"):
                    row[field] = float(row[field])
                    check(isfinite(row[field]), (name, field))
            yield row


def traffic(run, links):
    """Count site GETs only. In particular, POST /log never enters these sums."""
    out = {f"{g}_{k}": run[f"{g}_{k}"] for g in GROUPS for k in FIELDS}
    for g in GROUPS:
        requests, sent, received, body, total = [out[f"{g}_{k}"] for k in FIELDS]
        check(total == sent + received, f"Inconsistent HTTP count in {g}")
        check((requests > 0 and sent > 0 and received > body > 0)
              or requests == sent == received == body == 0, f"Inconsistent sizes in {g}")
    for field in FIELDS:
        check(out["extra_" + field] == out["hold_" + field] + out["target_" + field],
              f"Wrong extra {field}")
        check(out["all_" + field] == out["doc_" + field] + out["extra_" + field],
              f"Wrong total {field}")
    for field in ("req_bytes", "resp_bytes", "body_bytes"):
        check(out["target_" + field] == sum(l[field] for l in links), f"Wrong target {field}")
    check(run["initial_docs"] == out["doc_requests"] == out["target_requests"] == N,
          "Wrong number of documents")
    check(run["early_hold"] == out["hold_requests"] == (N if run["arm"] == "a" else 0),
          "Unexpected unused requests")
    check(run["hold_bytes"] == out["hold_body_bytes"], "Unused HTML mismatch")
    return out


def summarise(key, run, links):
    pair, arm = key
    check(run["order"] == ORDER[pair - 1], (key, "order"))
    check(run["focus_losses"] == 0 and run["n_disabled"] == (arm == "b"), (key, "window or flag"))
    check(run["obs_processes"] == N + 5 and run["ps_exited_nav"] == 0, (key, "processes"))
    check(run["post_count"] == 6 * N, (key, "measurement events"))
    check(0 < run["system_nav_pct"] <= 15 and 0 < run["peak_system_nav_pct"] <= 50,
          (key, "interference during navigation"))
    check([l["tab"] for l in links] == list(range(1, N + 1)), (key, "tab list"))
    for i, link in enumerate(links):
        hint = (i + pair - 1) % 2 == 0
        early = hint and arm == "a"
        check(link["hint"] == hint and link["speculative"] == link["prefetch"] == early,
              (key, i + 1, "speculation state"))
        check((link["sent_before_click_beacon_ms"] > 0) == early, (key, i + 1, "response timing"))
        check(link["prerendering"] == link["activations"] == link["activation_ms"] == 0,
              (key, i + 1, "prerender"))
        check(0 < link["eval_ms"] <= link["fcp_ms"] and link["load_ms"] > 0,
              (key, i + 1, "navigation timing"))
        check(link["lead_ms"] >= 399 and link["server_ms"] >= 59, (key, i + 1, "delays"))
    out = traffic(run, links)
    last = 0
    for stage in ("plain", "hint", "nav0", "end"):
        check(run[stage + "_s"] > last and run[stage + "_renderers"] == N + 1, (key, stage))
        last = run[stage + "_s"]
        for field in ("own", "commit", "renderer_own"):
            k = f"{stage}_{field}"
            check(run[k] > 0, (key, k))
            out[k] = run[k]
    for field in ("own", "commit"):
        for before, after in (("plain", "hint"), ("plain", "end"), ("hint", "end")):
            out[f"{after}_minus_{before}_{field}"] = run[f"{after}_{field}"] - run[f"{before}_{field}"]
    for name, start, finish in (("hints", "plain", "hint"), ("nav", "hint", "nav0"),
                                ("combined", "plain", "nav0")):
        dt = run[finish + "_s"] - run[start + "_s"]
        cpu = run[finish + "_cpu"] - run[start + "_cpu"]
        out[name + "_seconds"] = dt
        out["cpu_" + name + "_ms"] = cpu
        out["cpu_" + name + "_pct"] = cpu / (10 * CORES * dt)
    out["cpu_to_end_ms"] = run["end_cpu"]
    out["nav_billion_cycles"] = run["nav_cycles"] / 1e9
    out["hint_billion_cycles"] = run["hint_cycles"] / 1e9
    out["combined_billion_cycles"] = (run["nav_cycles"] + run["hint_cycles"]) / 1e9
    out["system_nav_pct"] = run["system_nav_pct"]
    for hint, group in ((True, "hint"), (False, "plain")):
        rows = [l for l in links if l["hint"] == hint]
        for field in ("load_ms", "fcp_ms"):
            times = sorted(l[field] for l in rows)
            out[f"{group}_{field}_p50"] = median(times)
            out[f"{group}_{field}_p95"] = times[ceil(.95 * len(times)) - 1]
            out[f"{group}_{field}_mean"] = mean(times)
    out["all_fcp_ms_mean"] = mean(l["fcp_ms"] for l in links)
    return out


def main():
    runs = list(read("fallback160.csv"))
    links = list(read("fallback160-links.csv"))
    keys = [(i, arm) for i, order in enumerate(ORDER, 1) for arm in order]
    check([(r["pair"], r["arm"]) for r in runs] == keys, "Missing or reordered runs")
    check(len(links) == N * len(keys), "Unexpected link count")
    values = {}
    for key, run in zip(keys, runs):
        rows = [l for l in links if (l["pair"], l["arm"]) == key]
        values[key] = summarise(key, run, rows)
    for i in range(1, len(ORDER) + 1):
        check(len({r["attempt"] for r in runs if r["pair"] == i}) == 1, (i, "attempt"))
        for field in ("target_body_bytes", "doc_body_bytes"):
            check(values[i, "a"][field] == values[i, "b"][field], (i, field))
    print(f"Verified {len(runs)} runs, {len(links)} links, "
          f"{sum(l['prefetch'] for l in links):.0f} prefetch hits, 0 activations")
    print(f"{'Metric':28s} {'A':>12s} {'B':>12s} {'paired B-A':>12s} "
          f"{'min':>12s} {'max':>12s} {'B-A %':>10s}")
    for field in values[keys[0]]:
        pairs = [(values[i, 'a'][field], values[i, 'b'][field])
                 for i in range(1, len(ORDER) + 1)]
        diffs = [b - a for a, b in pairs]
        stats = [median(a for a, b in pairs), median(b for a, b in pairs),
                 median(diffs), min(diffs), max(diffs)]
        relative = ""
        if "_minus_" not in field and all(a > 0 for a, b in pairs):
            relative = f"{median(100*(b-a)/a for a,b in pairs):10.3f}"
        print(f"{field:28s}", *(f"{x:12.4f}" for x in stats), relative)


if __name__ == "__main__":
    main()
