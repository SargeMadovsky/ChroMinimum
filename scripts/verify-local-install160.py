"""Verify archived D079 evidence without touching a live profile."""
from pathlib import Path
import hashlib
import json
import statistics

ROOT = Path(__file__).resolve().parents[1]
DOC = ROOT / "docs/research"


def read(file):
    return json.loads(file.read_text(encoding="utf-8"))


def verify_cost(data):
    assert len(data["control"]) == 3
    for i, run in enumerate(data["control"]):
        off = i == 1
        assert run["shutdown"] and not run["exit"] and run["disabled"] is off
        assert run["fetches"] == [200, 200 if off else "TypeError"]
        assert sorted(run["requests"]) == (["/allowed", "/blocked"] if off else ["/allowed"])
        assert run["content"] == (None if off else {
            "mv": 3, "visits": 1 + i // 2, "network": "declarativeNetRequest", "css": "mv3"})
    series = data["series"]
    assert [g["id"] for g in series] == "off1 on1 on2 off2 on3 off3 off4 on4".split()
    groups = [[], [], [], []]
    for group in series:
        off = group["id"].startswith("off")
        assert len(group["launches"]) == 3
        for i, row in enumerate(group["launches"]):
            assert row["mode"] == "boot-cost-" + ["first", "repeat", "warm"][i]
            assert row["disabled"] is off and row["installedPackage"] is False
            assert row["shutdown"] and row["exit"] == 0
            assert row["processes"] == 6 and row["method"] == "scheduled"
            assert row["targetSeconds"] == 4 and 4 <= row["seconds"] <= 4.01
            assert row["network"] == dict(loopback=8, externalJobs={} if i else {"clients2.google.com": 1})
            groups[2 * int(not off) + int(i > 0)].append((
                row["windowMs"], row["firstLoadMs"], row["privateBytes"] / 2**20, row["liveCpuSeconds"]))
    for group, expected in zip(groups, [[214.847, 313.536, 172.971, 2.203],
                                       [216.443, 286.884, 190.727, 1.898],
                                       [220.661, 326.250, 178.000, 2.461],
                                       [218.313, 285.586, 197.594, 1.938]]):
        medians = list(map(statistics.median, zip(*group)))
        assert all(abs(a-b) <= 0.00051 for a, b in zip(medians, expected))
        print(len(group), "launches:", medians)


def verify_installs(data):
    pins = read(ROOT / "scripts/local-install160.json")
    for name in ("engine", "shell"):
        assert data[name] == pins[name]
    patch = ROOT / "patches/chromium/cef160/experimental/0040-local-extension-install.patch"
    assert hashlib.sha256(patch.read_bytes().replace(b"\r\n", b"\n")).hexdigest() == data["patch"]
    assert [x["label"] for x in data["reject"]] == ["bad-signature", "changed-ubo"]
    assert not any(x["accepted"] for x in data["reject"])
    assert {x["mode"] for x in data["installations"]} == {
        ext+"-install-"+source for ext in ("ubo-toolbar", "tm") for source in ("crx", "folder")}
    clean = {"exit": 0, "shutdown": True}
    for case in data["installations"]:
        assert case["shutdown"] == [clean, clean]
        ubo = case["mode"].startswith("ubo")
        signed = case["mode"].endswith("crx")
        item = case["installed"]
        assert item["state"] == "ENABLED" and item["location"] == "UNPACKED"
        assert item["name"] == ("uBlock Origin" if ubo else "Tampermonkey")
        assert item["version"] == ("1.78.2" if ubo else "5.5.1")
        assert case["access"] == dict(file=False, private=False)
        cancel, accept = case["dialogs"]
        assert cancel["choice"] in ("Отмена", "Cancel")
        assert accept["choice"] in ("Установить", "Install")
        assert accept.get("sourceChanged", False) is not signed
        for dialog in [cancel, accept]:
            assert dialog["crx"] is signed and dialog["accepted"]
            s = "\n".join(dialog["lines"])
            assert item["name"] in s and item["version"] in s
            assert "<all_urls>" in s and "webRequestBlocking" in s
            if signed:
                assert ("fkgkibajhfbepljeaefdnfnegdcjomkh" if ubo else "dhdgffkkebhmkfjojejmpbldmpobfkfo") in s
            if not ubo:
                assert "downloads" in s and "userScripts" in s
        if ubo:
            assert [r["host"] for r in case["checks"]] == ["127.0.0.1", "127.0.0.2"]
            for launch in case["checks"]:
                assert launch["active"] and launch["visible"] and launch["badge"] == "2"
                page = launch["page"]
                assert sorted(page["received"]) == ["allow-data", "allow.js"]
                assert {e["asset"] for e in page["failures"]} == {"deny.js", "deny-data"}
                assert all(e["error"] == "net::ERR_BLOCKED_BY_CLIENT" for e in page["failures"])
                assert page["target"]["display"] == "none" and page["control"]["rects"] == 1
                assert page["initial"] and page["late"] and page["parsed"] == {"cmLabKeep": 1}
        else:
            assert case["scripts"] == [False, True, True] and case["downloads"] is False
            assert case["scriptAccepted"] and case["dashboard"]
            assert [(x["path"], x["actual"]) for x in case["visits"]] == [
                ("/check/before", None), ("/outside", None), ("/check/first", "1"),
                ("/check/restart", "2"), ("/check/revoked", None)]
    pair = data["combined"]
    assert pair["shutdown"] == [clean, clean] and len(pair["menus"]) == 2
    for menu in pair["menus"]:
        assert {"uBlock Origin", "Tampermonkey", "Установить из CRX…", "Выбрать папку…"} <= set(menu)
    assert [d["accepted"] for d in pair["dialogs"] if d["label"] == "duplicate"] == [False]
    assert [len(r["cases"]) for r in data["regression"]] == [3, 4, 4]
    assert all(r["shutdown"] and not r["exit"] for r in data["regression"])
    print("4 installs, 2 rejections, duplicate and coexistence, 11 regression probes")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    verify_cost(read(DOC / "extensions-support160-results.json"))
    verify_installs(read(DOC / "extensions-install160-results.json"))
