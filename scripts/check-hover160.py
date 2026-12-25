"""Validate anonymised hover timing and HTTP measurements for CEF 160."""
import csv
from math import ceil, isfinite
from pathlib import Path
from statistics import mean, median

DATA = Path(__file__).resolve().parents[1] / "docs" / "research"
ORDERS = ("ab", "ba", "ba", "ab", "ab", "ba")
KINDS = ("ordinary", "fast", "edge", "long")
GROUPS = ("doc", "hold", "target", "extra", "all")
FIELDS = ("requests", "req_bytes", "resp_bytes", "body_bytes", "http_bytes")


def check(ok, detail):
    if not ok:
        raise ValueError(detail)


def read(filename):
    with (DATA / filename).open(encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            for key, v in row.items():
                if key in ("arm", "order", "group", "hold"):
                    continue
                if not v and key in ("hold_from_move_ms", "hold_after_show_ms"):
                    row[key] = None
                else:
                    row[key] = float(v)
                    check(isfinite(row[key]), key)
            yield row


def traffic(run, links):
    values = {f"{g}_{k}": run[f"{g}_{k}"] for g in GROUPS for k in FIELDS}
    for g in GROUPS:
        n, tx, rx, html, total = [values[f"{g}_{k}"] for k in FIELDS]
        check(n > 0 and tx > 0 and rx > html > 0 and total == tx + rx, g)
    for field in FIELDS:
        check(values["extra_" + field] == values["hold_" + field] + values["target_" + field], field)
        check(values["all_" + field] == values["doc_" + field] + values["extra_" + field], field)
    for key in ("hold_requests", "hold_http_bytes", "target_requests", "target_req_bytes",
                "target_resp_bytes", "target_body_bytes"):
        check(values[key] == sum(x[key.removeprefix("target_")] for x in links), key)
    check(run["initial_docs"] == values["doc_requests"] == 50, "initial documents")
    check(run["early_hold"] == values["hold_requests"], "initial speculative response")
    check(run["hold_bytes"] == values["hold_body_bytes"], "unused HTML")
    return values


def summarise(key, run, links):
    pair, arm = key
    check(run["order"] == ORDERS[pair - 1] and run["n_enabled"] == (arm == "b"), key)
    check(not run["focus_losses"] and run["obs_processes"] == 55 and not run["ps_exited_nav"], key)
    check(0 < run["system_nav_pct"] <= 15 and 0 < run["peak_system_nav_pct"] <= 50, key)
    check([x["tab"] for x in links] == list(range(1, 51)), key)
    out = traffic(run, links)
    for i, x in enumerate(links):
        # The server alternates two layouts, starting with offset 0 in odd pairs.
        slot = (i + (pair - 1) % 2) % 10
        group = {0: "fast", 2: "long", 4: "edge", 6: "fast", 8: "long"}.get(slot, "ordinary")
        hold = {1: "short", 7: "linger"}.get(slot, "none")
        check(x["group"] == group and x["hold"] == hold and x["hint"] == (group != "ordinary"), (key, i))
        check(x["activation_ms"] == x["activations"] == x["prerendering"] == 0, (key, i, "activation"))
        check(x["requests"] >= 1 and x["server_ms"] >= 59, (key, i, "target"))
        check(x["from_move_ms"] > x["from_down_ms"], (key, i, "input order"))
        check(abs(x["sent_before_down_ms"] + x["server_ms"] + x["from_down_ms"]) < .0001,
              (key, i, "server clock"))
        check(x["requests"] == x["before_move"] + x["move_to_down"] + x["after_down"],
              (key, i, "request count"))
        check(0 < x["eval_ms"] <= x["fcp_ms"] and x["load_ms"] > 0, (key, i, "timing"))
        check(x["hold_requests"] == x["hold_speculative"], (key, i, "unused target"))
        check((x["hold_after_show_ms"] is not None) == bool(x["hold_requests"]), (key, i, "hold time"))
        check((x["hold_from_move_ms"] is not None) == (hold != "none" and x["hold_requests"] > 0),
              (key, i, "hover clock"))
        lo, hi = {"fast": (0, 175), "edge": (200, 300), "long": (320, 500),
                  "ordinary": (320, 500)}[group]
        check(lo < x["dwell_ms"] < hi, (key, i, "dwell time"))
        check((hold == "none" and x["hold_dwell_ms"] == 0)
              or (hold == "short" and 0 < x["hold_dwell_ms"] < 175)
              or (hold == "linger" and 320 < x["hold_dwell_ms"] < 500), (key, i, "unused hover"))
    for hold in ("none", "short", "linger"):
        subset = [x for x in links if x["hold"] == hold]
        out[f"hold_{hold}_requests"] = sum(x["hold_requests"] for x in subset)
    for group in KINDS:
        subset = [x for x in links if x["group"] == group]
        out[group + "_targets"] = len(subset)
        out[group + "_delivery_prefetch"] = sum(x["prefetch"] for x in subset)
        out[group + "_requests"] = sum(x["requests"] for x in subset)
        out[group + "_before_move"] = sum(x["before_move"] for x in subset)
        out[group + "_move_to_down"] = sum(x["move_to_down"] for x in subset)
        out[group + "_after_down"] = sum(x["after_down"] for x in subset)
        out[group + "_first_response_before_down"] = sum(x["sent_before_down_ms"] > 0 for x in subset)
        out[group + "_first_speculative"] = sum(x["speculative"] for x in subset)
        out[group + "_http_bytes"] = sum(x["req_bytes"] + x["resp_bytes"] for x in subset)
        check(out[group + "_requests"] == sum(out[group + "_" + phase] for phase in
                                               ("before_move", "move_to_down", "after_down")), group)
        out[f"hover_{group}_median_ms"] = median(x["dwell_ms"] for x in subset)
        durations = sorted(x["fcp_ms"] for x in subset)
        out[f"{group}_fcp_ms_p50"] = median(durations)
        out[f"{group}_fcp_ms_p95"] = durations[ceil(.95 * len(durations)) - 1]
        out[f"{group}_load_ms_p50"] = median(x["load_ms"] for x in subset)
    out["mean_fcp_ms"] = mean(x["fcp_ms"] for x in links)
    last = 0
    for stage in ("plain", "hint", "nav0", "end"):
        check(run[stage + "_s"] > last and run[stage + "_renderers"] == 51, (key, stage))
        last = run[stage + "_s"]
        for field in ("own", "commit"):
            k = f"{stage}_{field}"
            check(run[k] > 0, (key, k))
            out[k] = run[k]
            if stage != "plain":
                out[f"{stage}_minus_plain_{field}"] = run[k] - run["plain_" + field]
    for name, start, end in (("hints", "plain", "hint"), ("nav", "hint", "nav0"),
                             ("combined", "plain", "nav0")):
        wall = run[end + "_s"] - run[start + "_s"]
        cpu = run[end + "_cpu"] - run[start + "_cpu"]
        out[name + "_seconds"] = wall
        out["cpu_" + name + "_ms"] = cpu
        out["cpu_" + name + "_pct"] = cpu / (10 * 16 * wall)
    out["cpu_to_end_ms"] = run["end_cpu"]
    out["nav_billion_cycles"] = run["nav_cycles"] / 1e9
    out["combined_billion_cycles"] = (run["nav_cycles"] + run["hint_cycles"]) / 1e9
    return out


def main():
    runs = list(read("hover160.csv"))
    links = list(read("hover160-links.csv"))
    keys = [(i, arm) for i, order in enumerate(ORDERS, 1) for arm in order]
    check([(r["pair"], r["arm"]) for r in runs] == keys, "run order")
    check(len(links) == len(keys) * 50, "missing transitions")
    values = {}
    for key, run in zip(keys, runs):
        rows = [x for x in links if (x["pair"], x["arm"]) == key]
        values[key] = summarise(key, run, rows)
    for i in range(1, len(ORDERS) + 1):
        check(len({r["attempt"] for r in runs if r["pair"] == i}) == 1, (i, "attempt"))
        check(values[i, "a"]["doc_body_bytes"] == values[i, "b"]["doc_body_bytes"], i)
    print(f"Checked {len(keys)} runs and {len(links)} transitions")
    print(f"{'Metric':30s} {'A':>12s} {'B':>12s} {'paired B-A':>12s} "
          f"{'min':>12s} {'max':>12s} {'B-A %':>10s}")
    for name in values[keys[0]]:
        pairs = [(values[i, 'a'][name], values[i, 'b'][name]) for i in range(1, len(ORDERS) + 1)]
        diff = [b - a for a, b in pairs]
        stats = median(a for a, b in pairs), median(b for a, b in pairs), median(diff), min(diff), max(diff)
        pct = ""
        if name.endswith("_minus_plain_own"):
            stage = name.split("_")[0]
            pct = f"{median(100*d / values[i, 'a'][stage + '_own'] for i, d in enumerate(diff, 1)):10.3f}"
        elif "_minus_" not in name and all(a > 0 for a, b in pairs):
            pct = f"{median(100*(b-a)/a for a,b in pairs):10.3f}"
        print(f"{name:30s}", *(f"{x:12.4f}" for x in stats), pct)


if __name__ == "__main__":
    main()
