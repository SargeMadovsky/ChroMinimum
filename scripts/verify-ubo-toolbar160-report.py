"""Check the published uBO toolbar observations without a browser or network."""
from hashlib import sha256
import json
from pathlib import Path
from statistics import median
import sys

ROOT = Path(__file__).resolve().parents[1]
PATCHES = ROOT / "patches/chromium/cef160/experimental"
REPORT = ROOT / "docs/research/ubo-toolbar160-results.json"
ALLOW = ["allow-data", "allow.js"]
ALL = ALLOW + ["deny-data", "deny.js"]
A, B = "127.0.0.1", "127.0.0.2"


def check(condition, label):
    if not condition:
        raise ValueError(f"Unexpected observation: {label}")


def run(record, active):
    check(record["optIn"] is active and record["pinnedPackage"], "lab selection")
    check(record["exit"] == 0 and record["shutdown"], "clean exit")
    life = record["lifecycle"]
    check(life["deferred"] == life["resumed"], "resumed navigations")
    check(not any(life[k] for k in ("timeouts", "parserTimeouts", "infoTimeouts")), "timeouts")
    check(record["earlyStyleErrors"] == 0, "early document style")
    if "manifest" in record:
        check(record["manifest"] == {"name": "uBlock Origin", "version": "1.78.2", "mv": 2}, "package")
        state = record["ready"]
        check(state["init"] and state["ready"] and state["listener"], "request listener")


def page(row, enabled):
    label = row["phase"]
    check(row["received"] == (ALLOW if enabled else ALL), (label, "server"))
    if "failures" in row:
        errors = row["failures"]
        check(sorted(v["asset"] for v in errors) == (ALL[2:] if enabled else []), label)
        check(all(v["error"] == "net::ERR_BLOCKED_BY_CLIENT" for v in errors), label)
    check(row["executed"] == (["allow"] if enabled else ["allow", "deny"]), label)
    check(row["replies"] == ["allow", "TypeError" if enabled else "deny"], label)
    if "completed" in row:
        check(row["completed"] == len(row["received"]), (label, "displayed count"))
    check(row["initial"] is enabled and row["late"] is enabled, (label, "set"))
    check(row["gated"] is not enabled and row["sibling"], (label, "remove-class"))
    check(row["parsed"] == ({"cmLabKeep": 1} if enabled else {"cmLabKeep": 1, "cmLabDrop": 2}), label)
    check(row["unmatched"] == {"cmLabDrop": 2}, (label, "prune control"))
    visible = {"display": "block", "rects": 1}
    check(row["control"] == visible, (label, "visible control"))
    check(row["target"] == ({"display": "none", "rects": 0} if enabled else visible), (label, "cosmetic"))


def panel(record, label, hostname, tab_count, blocked):
    row, = [p for p in record["panels"] if p["label"] == label]
    state = row["before"]
    check(row["active"] and row["tabs"] == tab_count and row["id"] == row["tabId"] > 0, label)
    check(row["popupPath"] == "/popup-fenix.html" and not state["inTab"], label)
    check(state["host"] == row["hostname"] == hostname, label)
    check(state["count"] == 1 and state["visible"] and state["off"] is (blocked == 0), label)
    check(int(state["counter"].split()[0]) == row["blocked"] == blocked, label)
    check(row["badge"] == (str(blocked) if blocked else ""), label)
    check(row["title"] == f"uBlock Origin ({blocked or 'off'})", label)
    view, = [v for v in record["ui"] if v.get("frame") == label]
    check(view["titles"] == [row["title"]], (label, "actual action title"))
    (bx, by, bw, bh), = view["buttons"]
    (px, py, pw, ph), = view["windows"]
    check(px < bx + bw and px + pw > bx and by <= py < by + 3 * bh and ph > bh, (label, "anchor"))
    if label in ("primary", "saved"):
        off = label == "primary"
        check(row["trusted"] == ([A] if off else []), "saved site")
        check(row["after"]["off"] is off and row["after"]["host"] == A, "power switch")
        check(row["reloadedBadge"] == ("" if off else "2"), "extension reload")
        page(row["reload"], not off)
    return row["id"]


def suite(rows, locale):
    check(len(rows) == 4 and all(r["locale"] == locale for r in rows), locale)
    check(all(r["manifest"]["version"] == "1.78.2" for r in rows[:3]), "full uBO")
    check(rows[0]["domains"] == ["", A, B], "uBO hostname labels")
    for i, (record, states) in enumerate(zip(rows, ([True], [True, True, False, True],
                                                       [False, True, False, True], [False]))):
        run(record, i != 3)
        check(len(record["pages"]) == len(states), "page count")
        for p, enabled in zip(record["pages"], states):
            page(p, enabled)
        check(len(record.get("panels", [])) == [1, 5, 3, 0][i], "openings")
        check(not record["ui"][-1]["windows"], "popup dismissed")
    views = [v for r in rows for v in r["ui"]]
    check(sum(v["action"] == "escape" for v in views) == 7, "Escape")
    check(sum(v["action"] == "click" for v in views) == 10, "toolbar clicks")
    check(sum(v["action"] == "link" for v in views) == 1, "background link")
    frames = {v["frame"]: v for v in views if "frame" in v}
    baseline = frames["before-install"]["address"][0]
    for key in ("before-install", "disabled", "no-opt-in"):
        check(not frames[key]["buttons"] and frames[key]["address"][0] == baseline, key)
    for key in ("installed", "restored"):
        view = frames[key]
        scale = view["dpi"] / 96
        check(abs((baseline - view["address"][0]) / scale - 36) <= 2, "address width")
        box, = view["buttons"]
        check(all(abs(v / scale - 32) <= 2 for v in box[2:]), "button size")
    panel(rows[0], "first", A, 1, 2)
    b = panel(rows[1], "second", B, 2, 2)
    a = panel(rows[1], "primary", A, 2, 2)
    check(len({p["window"] for p in rows[1]["panels"]}) == 1 and a != b, "distinct tabs")
    check(panel(rows[1], "allowed", A, 2, 0) == a, "trusted tab")
    check(panel(rows[1], "unaffected", B, 2, 2) == b, "unaffected tab")
    check(panel(rows[1], "survivor", B, 1, 2) == b, "closed first tab")
    check(panel(rows[2], "saved", A, 1, 0) == panel(rows[2], "enabled", A, 1, 2), "restart")
    panel(rows[2], "reloaded", B, 1, 2)
    print(locale, "10 pages + 2 popup reloads, 9 native panels")


def late(rows):
    check(len(rows) == 2, "late runs")
    for r in rows:
        run(r, True)
    x = rows[1]
    obs = x["late"]
    check(obs["before"]["badge"] == "2" and len(obs["events"]) == 3, "initial count")
    for i, event in enumerate(obs["events"], 3):
        check(event["store"]["blocked"] == i and not event["store"]["pending"], i)
        check(event["badge"] == str(i) and event["title"] == f"uBlock Origin ({i})", i)
    calls = obs["frame"]["calls"]
    check([c[0] for c in calls] == ["first", "same", "next"], "cancelled frame")
    check(0 < calls[0][1] == calls[1][1] < calls[2][1] <= obs["frame"]["timeline"], "timestamps")
    a = panel(x, "late-panel", A, 1, 5)
    b = panel(x, "still-second-panel", B, 2, 2)
    check(a != b and panel(x, "back-to-first", A, 2, 6) == a, "background tab")
    for key, count, tab in (("back", 6, a), ("front", 2, b)):
        row = obs["hidden"][key]
        check(row["id"] == tab and row["badge"] == str(count), key)
        check(row["store"]["blocked"] == count and not row["store"]["pending"], key)
    check(obs["hidden"]["front"]["activeTitle"] == "uBlock Origin (2)", "active tab stable")
    check(not x["lateRequestsAtServer"], "denied delayed requests")

def navigation(records):
    check(len(records) == 9, "navigation process count")
    count = 0
    active = {"filtered", "stream-short", "stream-long", "restart", "after-restart",
              "boot-active", "host-access-restored", "opt-in-again"}
    for n, record in enumerate(records):
        run(record, n != 5)
        for p in record["pages"]:
            phase = p["phase"]
            allowed = phase in active or phase.startswith("head-target-")
            page(p, allowed)
            if phase.startswith("head-"):
                check(p["head"]["flag"] is allowed and p["head"]["parsed"] == p["parsed"], phase)
            count += 1
    check(count == 53, "navigation page count")

def negative(earlier):
    controls = earlier["control-final-a"]
    check(len(controls) == 2 and len(earlier["older-engine-b"]) == 2, "old engine controls")
    for record in controls + earlier["older-engine-b"]:
        run(record, True)
        for p in record["pages"]:
            page(p, True)
        check(not record.get("panels") and not any(t["buttons"] for t in record["ui"]), "no native integration")
    for key in ("late-control-a", "late-b1-recheck"):
        case = earlier[key]
        events = case["late"]["events"]
        check(not case["requests"], "late server control")
        check([e["store"]["blocked"] for e in events] == [3, 4, 5], key)
        check(all(e["badge"] == "2" and e["store"]["pending"] for e in events), key)
        check(all("toolbar-after-" + step in case["failedChecks"] for step in ("one", "two", "three")), key)
    check(earlier["late-b1-recheck"]["late"]["frame"]["calls"] == [], "no original frame")


def measurements(data):
    rows = data["startup"]
    metrics = {}
    for name, series in rows.items():
        check(len(series) == 3 and name.startswith(("cost-a", "cost-b")), name)
        for i, v in enumerate(series):
            enabled = i < 2
            check(v["exit"] == 0 and v["shutdown"] and v["locale"] == "ru", name)
            check(v["optIn"] is enabled and v["received"] == (ALLOW if enabled else ALL), name)
            s = v["sample"]
            check(s["targetSeconds"] == 4 and 3.95 <= s["seconds"] <= 4.25, name)
            check(s["processes"] > 0 and v["firstLoadMs"] >= 0 and v["windowMs"] >= 0, name)
            metrics.setdefault((name[5], i), []).append([
                v["windowMs"], v["firstLoadMs"], s["privateBytes"] / 2**20, s["liveCpuSeconds"], s["processes"]])
    missing = data["incomplete"]["cost-a2"]
    check(missing["error"] == "Timeout: startup report" and missing["received"] == ALLOW, "cost-a2")
    check(missing["firstLoadMs"] > 4200 and missing["shutdown"], "late first document")
    for i in range(3):
        a, b = (metrics[(key, i)] for key in ("a", "b"))
        check(len(a) == len(b) >= 4, "startup repeats")
        for key, group in (("a", a), ("b", b)):
            result = [round(median(col), 5) for col in zip(*group)]
            check(result == data["medians"][key][i], "startup medians")
            print("startup", key, i, "ms, ms, MiB, CPU s, processes", *result)
    deltas = {True: [], False: []}
    for name, trial in data["warm"].items():
        run(trial["preview"], True)
        active = trial["interacted"]
        clicks = sum(x["action"] == "click" for x in trial["events"])
        check(clicks == (3 if active else 0), name)
        check(sum(x["action"] == "escape" for x in trial["events"]) == clicks, name)
        check(sum(bool(x["windows"]) for x in trial["events"] if x["action"] == "probe") == clicks, name)
        samples = trial["samples"]
        check(len(samples) == 9, name)
        for n in range(3):
            a, b, c = samples[3 * n:3 * n + 3]
            check([v["label"] for v in (a, b, c)] == [s + str(n) for s in ("idle", "popup", "dismissed")], name)
            check(4 < b["seconds"] - a["seconds"] < 6 and 9 < c["seconds"] - a["seconds"] < 11, name)
            deltas[active].append([(b["privateBytes"] - a["privateBytes"]) / 2**20,
                                   (c["privateBytes"] - a["privateBytes"]) / 2**20,
                                   b["liveCpuSeconds"] - a["liveCpuSeconds"],
                                   b["processes"] - a["processes"]])
    for key, group in deltas.items():
        check(len(group) >= 6, "warm repeats")
        print("toggled", key, len(group), "open MiB, closed MiB, CPU s, processes",
              *(round(median(col), 4) for col in zip(*group)))


def extended(data):
    check(data["exits"] == [0] * 9 and len(data["pages"]) == 62, "extended run")
    active = {"filtered", "stream-short", "stream-long", "restart", "after-restart",
              "boot-active", "host-access-restored", "opt-in-again", "site-restored", "both-restored"}
    for p in data["pages"]:
        page(p, p["phase"] in active or p["phase"].startswith("head-target-"))
    check(len(data["builtins"]) == 10, "default lists")
    for x in data["builtins"]:
        phase = x["phase"]
        second = phase.endswith("-peer")
        check(x["host"] == (B if second else A), phase)
        filtered = phase.removesuffix("-peer") in {"defaults", "filtered", "restart"} or phase == "site-allowed-peer"
        scripts = ["/cm-control-script.js"] + ([] if filtered else ["/admanager.js"])
        check(x["paths"] == sorted(scripts) and x["executed"] == scripts, phase)
        visible = 0 if filtered and second else 1
        check(x["control"] == 1 and x["slots"] == x["banners"] == [visible, visible], phase)
    check(len(data["policies"]) == 19, "modifiers")
    differences = []
    for p in data["policies"]:
        phase = p["phase"]
        filtered = phase in active or phase.startswith("from-trusted")
        query, = [v for v in p["received"] if "tracking" in v]
        check(p["query"] == "received" and query["content"] == "keep", phase)
        check(query["tracking"] == (None if filtered else "discard"), phase)
        check(p["serverPolicy"] is phase.startswith("origin-"), phase)
        blocked = p["pixel"] == "error"
        check(p["pixel"] in ("error", "loaded") and p.get("csp", blocked) is blocked, phase)
        check(p["directive"] == ("img-src" if blocked else None), phase)
        check(sum(bool(x.get("pixel")) for x in p["received"]) == int(not blocked), phase)
        if blocked != (filtered or p["serverPolicy"]):
            differences.append(phase + "-modifiers")
    expected = sorted(p + "-modifiers" for p in ("site-allowed", "site-allowed-held", "from-trusted", "from-trusted-held"))
    check(sorted(differences) == sorted(data["failedChecks"]) == expected, "known CSP differences")


def other(data):
    check([x["folder"] for x in data["setup"]] == ["mv2", "ubo", "mv3"], "other packages")
    check(all("unsupported manifest version" in x["result"] for x in data["setup"][:2]), "MV2 isolation")
    check(data["setup"][2]["result"] == "ok", "MV3 install")
    check(data["popup"] == "Browser window has no toolbar.", "general openPopup status")
    check([p["name"] for p in data["pages"]] == ["baseline", "first", "enabled", "restart", "revoked", "disabled"], "matrix")
    for i, p in enumerate(data["pages"]):
        check(p["requests"] == (["/allowed"] if i in range(1, 5) else ["/allowed", "/blocked"]), "DNR")
        check(p["user"] == ("ran" if i in (2, 3) else None), "userScripts")
    tm = data["tm"]
    check(tm["version"] == "5.5.1" and tm["dashboard"], "Tampermonkey dashboard")
    check([p["actual"] for p in tm["observations"]] == [None, None, "1", "2", None], "user script")


def main(report):
    data = json.loads(report.read_bytes())
    check(data["ubo"] == "1.78.2" and data["chromium"] == "160.0.8195.19", "versions")
    check(set(data["patches"]) == {"0035-ubo-mv2-lab.patch", "0036-ubo-mv2-lifecycle.patch",
                                    "0037-ubo-toolbar.patch", "0038-ubo-background-frame.patch"}, "patch list")
    check(set(data["images"]) == {"ubo-toolbar160.png", "ubo-toolbar160-allowed.png"}, "image list")
    for name, digest in data["patches"].items():
        check(sha256((PATCHES / name).read_bytes().replace(b"\r\n", b"\n")).hexdigest() == digest, name)
    for name, digest in data["images"].items():
        check(sha256((report.parent / name).read_bytes()).hexdigest() == digest, name)
    for key in ("baseline", "basePanel", "final"):
        build = data[key]
        check(build["files"] == 236 and build["changed"] == ["chrominimum.dll", "libcef.dll"], key)
    check(data["final"]["engine"]["sha256"] == data["build"]["engine"], "engine")
    launcher = (ROOT / "scripts/run-ubo-toolbar160.ps1").read_text(encoding="utf8")
    for item in ("engine", "shell"):
        check(data["final"][item]["sha256"] in launcher, "launcher pin " + item)
    check(data["final"]["shell"] == data["basePanel"]["shell"], "unchanged shell after 0037")
    check(data["baseBuild"]["argsSha256"] == data["build"]["argsSha256"], "same compiler options")
    check(data["uboCrxSha256"] == "c72ff916ad89b734a95c9b958306a2433c70456dacc0665036939904e7815590", "CRX digest")
    negative(data["early"])
    navigation(data["navigation"])
    extended(data["extended"])
    other(data["other"])
    suite(data["launcherRetest"], "ru")
    missed = data["warmIncomplete"]["warm-b2"]
    check(len(missed["samples"]) == 1 and not missed["events"][-1]["windows"], "incomplete popup trial")
    shell = data["shell"]
    check(all(item["shutdown"] for item in shell.values()), "shell exits")
    check(not shell["menu"]["shortcuts"]["printMenu"]["closedByEscape"], "first print failure")
    check(shell["menu-control"]["stopped"] == "preview ready on Ctrl+P", "print readiness failure")
    for name in ("menu-control-repeat", "menu-repeat"):
        keys = shell[name]["shortcuts"]
        check(keys["findMenu"] and keys["ctrlP"]["closedByEscape"] and keys["printMenu"]["closedByEscape"], name)
    for key, value in data["ui"].items():
        suite(value, key)
    check(set(data["ui"]) == {"ru", "en-US"}, "two locales")
    for rows in data["delayed"]:
        late(rows)
    check({rows[1]["locale"] for rows in data["delayed"]} == {"ru", "en-US"}, "delayed repetitions")
    demo = data["manual"]
    run(demo["preview"], True)
    check(demo["preview"]["previewSeconds"] == 600, "manual preview")
    check(sum(v["action"] == "click" for v in demo["events"]) == 2, "two native clicks")
    check(not demo["events"][0]["windows"] and demo["events"][-1]["windows"], "real windows")
    measurements(data)
    print("Consistent toolbar observations and control failures. No browser was launched.")


if __name__ == "__main__":
    main(Path(sys.argv[1]) if sys.argv[1:] else REPORT)
