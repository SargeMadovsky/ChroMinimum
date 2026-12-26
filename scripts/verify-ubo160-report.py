"""Recompute the CEF 160 uBO experiment from its public, path-free report.

This checks the observations and the documented failures. It does not start
CEF, use a browser profile, require psutil or download the extension.
"""
from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path
from statistics import median
import sys

ROOT = Path(__file__).resolve().parents[1]
PATCHES = ROOT / "patches/chromium/cef160/experimental"
REPORT = ROOT / "docs/research/ubo160-results.json"
PIN = "c72ff916ad89b734a95c9b958306a2433c70456dacc0665036939904e7815590"
ACTIVE = {
    "filtered", "restart", "after-restart", "boot-active", "opt-in-again",
    "site-restored", "both-restored", "host-access-restored", "stream-short",
    "stream-long",
}
CSP_ERRORS = {
    "site-allowed", "site-allowed-held", "from-trusted", "from-trusted-held",
}


def check(condition, where):
    if not condition:
        raise ValueError(f"Inconsistent observation: {where}")


def page(row, phase, label):
    enabled = phase in ACTIVE or phase.startswith("head-target-")
    allowed = ["allow-data", "allow.js"]
    expected = allowed if enabled else allowed + ["deny-data", "deny.js"]
    check(row["received"] == expected, label + " server")
    check(row["executed"] == (["allow"] if enabled else ["allow", "deny"]), label + " js")
    check(row["replies"] == ["allow", "TypeError" if enabled else "deny"], label + " fetch")
    if "failures" in row:
        errors = {e["asset"]: e["error"] for e in row["failures"]}
        wanted = {key: "net::ERR_BLOCKED_BY_CLIENT" for key in ["deny-data", "deny.js"]}
        check(errors == (wanted if enabled else {}), label + " CDP")
    visible = {"display": "block", "rects": 1}
    hidden = {"display": "none", "rects": 0}
    check(row["target"] == (hidden if enabled else visible), label + " CSS")
    check(row["control"] == visible and row["sibling"], label + " control")
    check(row["gated"] is not enabled, label + " class")
    check(row["initial"] is enabled and row["late"] is enabled, label + " set")
    parsed = {"cmLabKeep": 1}
    if not enabled:
        parsed["cmLabDrop"] = 2
    check(row["parsed"] == parsed and row["unmatched"] == {"cmLabDrop": 2}, label + " JSON")
    if phase.startswith("head-"):
        check(row["head"] == {"flag": enabled, "parsed": parsed}, label + " first expression")
    if "-frame-" in phase:
        _, parent, child = phase.rsplit("-", 2)
        host = {"ip": "127.0.0.1", "dns": "localhost"}
        expected_frame = {"parent": host[parent], "child": host[child]}
        check(row["embedded"] == expected_frame, label + " frame")
    return int(enabled)


def modifiers(row, phase, label):
    filtered = phase in ACTIVE or phase.startswith("from-trusted")
    check(row["query"] == "received" and row["content"] == "keep", label + " query")
    check(row["tracking"] == (None if filtered else "discard"), label + " removeparam")
    check(row["serverPolicy"] is phase.startswith("origin-"), label + " response")
    blocked = row["pixel"] == "error"
    check(row["pixel"] in ("loaded", "error"), label + " pixel")
    check(row["pixelRequests"] == int(not blocked), label + " server")
    check(row["directive"] == ("img-src" if blocked else None), label + " violation")
    if "csp" in row:
        check(row["csp"] is blocked, label + " CSP")
    return blocked != (filtered or row["serverPolicy"])


def process(run, label):
    check(run["exit"] == 0 and run["shutdown"], label + " exit")
    life = run["lifecycle"]
    check(life["deferred"] == life["resumed"], label + " navigation")
    for key in ("timeouts", "parserTimeouts", "infoTimeouts"):
        check(life[key] == 0, label + " " + key)
    for token in run.get("tokens", []):
        renderer = token["Role"] == "renderer"
        flag = "Restricted" if renderer else "AppContainer"
        check(not token["Error"] and token[flag] and token["IntegrityRid"] <= 4096, label + " token")
    for trace in run.get("traces", []):
        check([e["name"] for e in trace["events"]] == ["Document", "BlockParser", "ParserAck"], label)
        marks = [e["us"] for e in trace.get("order", []) if e["name"] == "CMFirstInline"]
        check(len(marks) == 1, label + " missing or duplicate first script mark")
        check(marks[0] >= trace["events"][-1]["us"], label + " script before ACK")
    if "settings" in run:
        cfg = run["settings"]
        check(cfg["exactRules"] and not cfg["trusted"], label + " filters")
        check(cfg["badge"] is False and cfg["storage"]["showIconBadge"] is False, label + " badge")


def stock_list(row, phase, paint, where):
    peer = phase.endswith("-peer")
    active = phase.removesuffix("-peer") in ("defaults", "restart") or phase == "site-allowed-peer"
    requests = ["/cm-control-script.js"]
    if not active:
        requests.append("/admanager.js")
    check(row["paths"] == sorted(requests) and row["executed"] == requests, where + " defaults")
    check(row["host"] == ("127.0.0.2" if peer else "127.0.0.1"), where + " host")
    expected = [0, 0] if peer and active else [1, 1]
    check(row["slots"] == row["banners"] == expected and row["control"] == 1, where + " DOM")
    if paint is not None:
        check(paint["afterSlots"] == paint["afterBanners"] == expected, where + " post-capture")


def verify_trial(data, name, trial):
    runs = trial["runs"]
    official = trial["package"] == "original"
    check(official == ("diagnostic" not in name), name + " variant")
    pages, errors, timings = {}, set(), []
    stock, buttons, responses = set(), [], set()
    for i, run in enumerate(runs):
        where = f"{name} run {i+1}"
        process(run, where)
        if trial.get("guardedShell"):
            check(run["earlyStyleErrors"] == 0, where + " shell style error")
        if "canvas" in run:
            blank, site = run["canvas"]["blank"], run["canvas"]["website"]
            palettes = {"dark": "rgb(39, 39, 37)", "light": "rgb(255, 255, 255)"}
            check(blank["scheme"] in palettes and blank["background"] == palettes[blank["scheme"]], where)
            check(site == {"scheme": "", "background": ""}, where + " site style")
        for phase, ref in run.get("stockLists", {}).items():
            check(phase not in stock, where + " duplicate defaults")
            stock.add(phase)
            paint = run.get("stockPaint", {}).get(phase)
            stock_list(data["stockLists"][ref], phase, paint, where + " " + phase)
        for state in run.get("siteSwitch", []):
            off = state["turnOff"]
            buttons.append((state["hostname"], off))
            check(state["separateWindow"] and state["visible"], where + " panel")
            check(state["offBefore"] == state["allowedBefore"] == (not off), where + " old switch")
            check(state["offAfter"] == state["allowedAfter"] == off, where + " new switch")
        check(run["pinnedPackage"] is official, where + " package")
        if not official:
            check(run["verifiedDiagnosticCopy"], where + " modified copy")
        for phase, ref in run["pages"].items():
            check(phase not in pages, where + " duplicate page")
            pages[phase] = page(data["pages"][ref], phase, where + " " + phase)
        for phase, ref in run.get("responseAndQuery", {}).items():
            check(phase not in responses, where + " duplicate response")
            responses.add(phase)
            if modifiers(data["responseAndQuery"][ref], phase, where + " " + phase):
                errors.add(phase)
        if "sample" in run:
            s = run["sample"]
            if trial["build"] == "0036-with-frames":
                scheduled = s.get("method") == "scheduled"
                check(scheduled == ("-clock-" in name), where + " method")
                if name == "five-ru-measure-a" and run["startup"] == "boot-active":
                    # Retain the original late reading as a rejected observation.
                    check(not scheduled and s["seconds"] == 4.518, where + " excluded reading")
                else:
                    check(s["targetSeconds"] == 4.0 and 3.95 <= s["seconds"] <= 4.25, where + " sample time")
            timings.append((run["startup"], run["windowMs"], run["firstLoadMs"],
                            s["privateBytes"] / 2**20, s["liveCpuSeconds"], s["processes"], s["seconds"]))
    known = CSP_ERRORS if "site-allowed" in pages and official else set()
    if "site-allowed" in pages:
        check(len(responses) == 19, name + " responses")
        check(buttons == [(host, off) for host in ["127.0.0.1", "127.0.0.2"] for off in (True, False)],
              name + " site switches")
        expected = {"baseline", "defaults", "restart", "site-allowed", "disabled"}
        check(stock == expected | {p + "-peer" for p in expected}, name + " stock list coverage")
    check(errors == known, name + " trust transitions")
    check(sorted(trial["failedChecks"]) == sorted(p + "-modifiers" for p in errors), name + " failures")
    if trial["mode"] == "ubo":
        check([e["result"] == "ok" for e in runs[0]["install"]] == [False, False, True], name)
        bg = runs[0]["background"]
        check(bg["mv"] == 2 and bg["version"] == "1.78.2" and "webRequestBlocking" in bg["permissions"], name)
        check(runs[0]["settings"]["before"] and not runs[1]["settings"]["before"], name + " settings")
        check(runs[0]["listenerReady"] and "boot-active" in pages and "boot-disabled" in pages, name)
        check("unsupportedManifestVersion" in runs[-4]["checks"][0]["reasons"], name + " opt-out")
        check(runs[-2]["checks"][0]["state"] == "DISABLED", name + " disabled")
        if "withheld" in pages:
            states = [r["hostAccess"]["after"] for r in runs if "hostAccess" in r]
            check(states == ["ON_CLICK", "ON_ALL_SITES"], name + " access")
        if any("-frame-" in p for p in pages):
            check(sum("-frame-" in p for p in pages) == 24, name + " frame count")
            check(sum("-redirect-" in p for p in pages) == 12, name + " redirect count")
            check(sum(v for p, v in pages.items() if "-frame-" in p) == 6, name + " protected frames")
    elif trial["mode"] == "ubo-demo":
        check(runs[0]["dashboardDefaults"] and runs[1]["preview"] and runs[1]["loaded"], name)
    else:
        check(len(runs[0]["install"]) == 2 and "boot-rejected" in pages, name + " controls")
        check(all(e["result"] != "ok" for e in runs[0]["install"]), name + " admission")
    print(f"{name}: {len(runs)} processes, {len(pages)} pages, {sum(pages.values())} protected, "
          f"{len(errors)} CSP mismatches")
    return timings


def main(report):
    data = json.loads(report.read_bytes())
    figure = data["figure"]
    check(figure["file"] == "ubo160-frames.png" and figure["trial"] == "five-ru-extended", "image source")
    image = report.with_name("ubo160-frames.png")
    if report.resolve() == REPORT.resolve() or image.is_file():
        check(sha256(image.read_bytes()).hexdigest() == figure["sha256"], "screenshot")
    check(data["pinnedCRX3"] == PIN and len(data["rules"]) == 8, "original package")
    for prefix, spec in [("0035", data["build"]), ("0036", data["build"]["fifth"])]:
        patch, = PATCHES.glob(prefix + "-*.patch")
        check(sha256(patch.read_bytes()).hexdigest() == spec["patchSha256"], prefix)
    runtime = data["runtime5"]
    check(runtime["files"] == 236 and runtime["changed"] == ["libcef.dll"], "runtime")
    check(runtime["flags"] == "0x4160" and runtime["manifest"]["patches"] == 34, "PE flags and recipe")
    trials = {k: v for k, v in data["trials"].items() if v["build"] == "0036-with-frames"}
    combined = data["runtime5ui"]
    check(combined["files"] == 236 and combined["changed"] == ["chrominimum.dll", "libcef.dll"], "shell")
    check(combined["experiment"] == runtime["experiment"] and combined["flags"] == runtime["flags"], "DLL")
    check(combined["shell"]["control"]["sha256"] != combined["shell"]["experiment"]["sha256"], "shell hash")
    for key in ("five-measure-a", "five-en-clock-c"):
        skipped = data["aborted"][key]["runs"]
        check([r["startup"] for r in skipped if "sample" in r] == ["boot-active"], key + " unpaired")
        check(key not in data["trials"], key + " duplicate trial")
    check(data["aborted"]["five-en-clock-c"]["runs"][-1]["rejectedDebugPort"], "blocked port")
    required = {"five-navigation", "five-navigation-ui", "five-paint", "five-extended-ui",
                "five-diagnostic", "five-profile", "five-off",
                "five-ru", "five-ru-extended", "five-ru-diagnostic", "five-matrix", "five-tm",
                "launcher-five", "russian-five", "demo-five", "inspect-five", "retry-five"}
    check(required.issubset(trials), "missing trials " + str(sorted(required - trials.keys())))
    for old, new in [("five-navigation", "five-navigation-ui"), ("five-paint", "five-extended-ui")]:
        before, after = trials[old], trials[new]
        check(not before["guardedShell"] and after["guardedShell"], old + " comparison")
        check(sum(r["earlyStyleErrors"] for r in before["runs"]) == 20, old + " error count")
        for key in ("pages", "stockLists", "responseAndQuery"):
            check([r.get(key) for r in before["runs"]] == [r.get(key) for r in after["runs"]], old + " " + key)
    check([r["pages"] for r in trials["five-extended-ui"]["runs"]] ==
          [r["pages"] for r in trials["five-diagnostic"]["runs"]], "diagnostic pages")
    for english, russian in [("five-extended-ui", "five-ru-extended"), ("five-diagnostic", "five-ru-diagnostic"),
                             ("launcher-five", "russian-five")]:
        a, b = trials[english]["runs"], trials[russian]["runs"]
        check(all(r["locale"] == "ru" for r in b), russian + " locale")
        for key in ("pages", "stockLists", "responseAndQuery"):
            check([r.get(key) for r in a] == [r.get(key) for r in b], russian + " " + key)
    for name, seconds in [("demo-five", 30), ("inspect-five", 600), ("retry-five", 600)]:
        check(trials[name]["runs"][1]["previewSeconds"] == seconds, name + " limit")
    samples = defaultdict(list)
    for name, trial in trials.items():
        if trial["mode"] == "matrix":
            check(trial["load"]["mv3"] == "ok" and trial["exits"] == [0, 0], name)
            check(trial["optIn"] and trial["disabled"] == "DISABLED", name + " state")
            check(all("unsupported" in trial["load"][k] for k in ("mv2", "ubo")), name + " admission")
            check(trial["apis"]["popup"] == "Browser window has no toolbar.", name + " popup")
            for row in trial["pages"]:
                active = row["name"] not in ("baseline", "disabled")
                check(row["fetches"] == [200, "TypeError" if active else 200], name + " DNR")
                check(row["requests"] == (["/allowed"] if active else ["/allowed", "/blocked"]), name)
            check([p["user"] for p in trial["pages"]] == [None, None, "ran", "ran", None, None], name)
            continue
        if trial["mode"] == "tm":
            check(trial["dashboard"] and trial["exits"] == [0, 0], name)
            check(trial["optIn"] and trial["blockingRejected"] and trial["package"]["version"] == "5.5.1", name)
            check([p["isActive"] for p in trial["permissionStates"]] == [False, True, True], name)
            check([p["actual"] for p in trial["pages"]] == [None, None, "1", "2", None], name)
            continue
        rows = verify_trial(data, name, trial)
        if name in {"five-navigation", "five-ru", "five-navigation-ui", "launcher-five",
                    "five-paint", "five-extended-ui", "five-diagnostic"}:
            extended = name in {"five-paint", "five-extended-ui", "five-diagnostic"}
            n = sum(len(r["pages"]) for r in trial["runs"])
            check(n == (62 if extended else 53), name + " page count")
            check(sum(len(r.get("traces", [])) for r in trial["runs"]) == 4, name + " traces")
        if name in {"five-extended-ui", "five-diagnostic", "launcher-five", "russian-five",
                    "five-ru-extended", "five-ru-diagnostic"}:
            check(any("canvas" in r for r in trial["runs"]), name + " blank canvas")
        if not rows or trial["mode"] != "ubo":
            continue
        first, second = trial["runs"][:2]
        mode = "snapshot" if "indexedAfterMs" in first["initialized"] else "initial"
        restored = second["initialized"]["allReadyAfter"].endswith("(selfie)")
        check(restored == (mode == "snapshot"), name + " filter snapshot")
        check([row[0] for row in rows] == ["boot-active", "boot-disabled"], name + " pair")
        if "-clock-" not in name:
            # Early measurements started the reader after the page report.
            # Keep them for audit, never pool the two methods.
            continue
        check(trial["guardedShell"] and len(trial["runs"]) == 7, name + " sample setup")
        if first["locale"] == "ru":
            groups = data["selectedNetlogJobs"][name]
            check(len(groups) == 7, name + " network records")
            for i, entries in enumerate(groups):
                requests = [e for e in entries if e.get("list") == "RuAdList"]
                expected = i == 0 or (mode == "initial" and i in (1, 2, 4))
                check(len(requests) == (15 if expected else 0), name + " RuAdList count")
                for job in requests:
                    check(job["issuer"] == "chrome-extension" and job["host"] == "raw.githubusercontent.com"
                          and job["method"] == "GET" and job["send"], name + " RuAdList request")
                    check(job["response"] == (200 if i == 0 else 304), name + " RuAdList status")
        for stage, *values in rows:
            samples[first["locale"], mode, stage].append(values)
    print("Medians: locale, cache, stage, n, window ms, load ms, MiB, live CPU s, processes, sampled at s")
    for key, values in sorted(samples.items()):
        print(*key, len(values), *(round(median(a), 3) for a in zip(*values)))
    print("Median paired change (active minus disabled): window ms, load ms, MiB, live CPU s, processes")
    for lang, mode in sorted({(lang, mode) for lang, mode, _ in samples}):
        active, disabled = (samples[lang, mode, key] for key in ("boot-active", "boot-disabled"))
        check(len(active) == len(disabled) > 0, lang + " " + mode)
        print(lang, mode, *(round(median(a[i] - b[i] for a, b in zip(active, disabled)), 3)
                            for i in range(5)))
    for lang in ("en-US", "ru"):
        for mode in ("initial", "snapshot"):
            check(len(samples[lang, mode, "boot-active"]) >= 3, lang + " " + mode + " repetitions")
    print("Evidence consistent. Original uBO still has four CSP failures in the extended run.")


if __name__ == "__main__":
    main(Path(sys.argv[1]) if sys.argv[1:] else REPORT)
