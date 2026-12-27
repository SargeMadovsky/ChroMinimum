"""Recheck D080 archived observations, versions, consent and timings offline."""
import hashlib
import json
from pathlib import Path
from statistics import median


ROOT = Path(__file__).resolve().parents[1]
UBO = "fkgkibajhfbepljeaefdnfnegdcjomkh"
TM = "dhdgffkkebhmkfjojejmpbldmpobfkfo"


def read(path):
    return json.loads((ROOT / path).read_text(encoding="utf8"))


def verify(data):
    pair = read("scripts/signed-install160.json")
    assert data["engine"] == pair["engine"] and data["shell"] == pair["shell"]
    patch = ROOT / "patches/chromium/cef160/experimental/0041-signed-extension-updates.patch"
    assert hashlib.sha256(patch.read_bytes().replace(b"\r\n", b"\n")).hexdigest() == data["patch"]
    cases = {c["mode"]: c["launches"] for c in data["runs"]}
    assert len(cases) == 8
    for runs in cases.values():
        for row in runs:
            assert row["shutdown"] and row["exit"] == 0
            assert row["developerChecks"] and not any(row["developerChecks"])
            for extension in row["installed"]:
                assert extension["location"] != "UNPACKED"
                assert extension["state"] == "ENABLED"
    for row in cases["signed-pair"]:
        assert {x["id"] for x in row["installed"]} == {UBO, TM}
        assert {"Tampermonkey", "uBlock Origin"} <= set(row["menus"])
    assert len(cases["signed-pair"]) == 2
    neg, = cases["signed-reject"]
    assert not neg["installed"]
    assert [v["label"] for v in neg["reviews"]] == ["corrupt", "modified"]
    assert all(v["choice"] == "ОК" for v in neg["reviews"])
    first, again = cases["signed-mv3"]
    assert first["installed"] == again["installed"] and first["installed"][0]["version"] == "2.0"
    assert [r["choice"] for r in first["reviews"]] == ["Установить", "ОК", "Отмена", "Обновить", "ОК"]
    assert "example.org" not in json.dumps(first["grants"]["before"])
    assert first["grants"]["after"]["runtimeHostPermissions"]["hosts"] == [
        {"host": "https://example.org/*", "granted": True}]
    assert "bookmarks" in str(first["reviews"][2])
    for source in ("crx", "folder"):
        ubo = cases["ubo-toolbar-install-" + source]
        assert [r["choice"] for r in ubo[0]["reviews"]] == [
            "Отмена", "Я принимаю риск", "Отмена", "Я принимаю риск", "Установить"]
        assert all("Manifest V2" in str(r) for r in ubo[0]["reviews"] if "risk" in r["label"])
        versions = ["1.78.2", "1.78.2"]
        if source == "crx":
            versions.insert(0, "1.78.0")
            assert [r["choice"] for r in ubo[1]["reviews"]] == [
                "Я принимаю риск", "Отмена", "Я принимаю риск", "Обновить", "ОК"]
            assert ubo[1]["versionHistory"][-1] == ["1.78.2"]
        assert [row["ubo"]["version"] for row in ubo] == versions
        for row in ubo:
            check = row["ubo"]
            assert check["id"] == UBO and check["active"] and check["popup"]
            assert check["blocking"] and check["badge"] == "2"
            assert check["filters"] == ubo[0]["ubo"]["filters"] and check["filters"]
            page = check["page"]
            assert sorted(page["received"]) == ["allow-data", "allow.js"]
            assert {e["asset"] for e in page["failures"]} == {"deny.js", "deny-data"}
            assert all(e["error"] == "net::ERR_BLOCKED_BY_CLIENT" for e in page["failures"])
            assert page["target"]["display"] == "none" and page["control"]["rects"] == 1
            assert page["initial"] and page["late"] and page["parsed"] == {"cmLabKeep": 1}
        start, restart = cases["tm-install-" + source]
        assert start["installed"][0]["id"] == TM and start["installed"] == restart["installed"]
        tm = start["tampermonkey"]
        assert tm["scripts"] == [False, True, True] and tm["downloads"] is False
        assert tm["accepted"] and tm["dashboard"]
        assert [(x["path"], x["actual"]) for x in tm["visits"] + restart["tampermonkey"]["visits"]] == [
            ("/check/before", None), ("/outside", None), ("/check/first", "1"),
            ("/check/restart", "2"), ("/check/revoked", None)]
        assert [r["choice"] for r in start["reviews"]] == (
            ["Cancel", "Install", "OK", "OK"] if source == "crx" else ["Cancel", "Install"])
    t1, t2, t3 = cases["tm-install-update"]
    assert [r["installed"][0]["id"] for r in (t1, t2, t3)] == [TM] * 3
    assert [r["installed"][0]["version"] for r in (t1, t2, t3)] == ["5.4.1", "5.5.1", "5.5.1"]
    assert [r["choice"] for r in t2["reviews"]] == ["Cancel", "Update", "OK"]
    assert [p["actual"] for row in (t1, t2, t3)
            for p in row["tampermonkey"]["visits"]] == [None, None, "1", "2", "3", "4", None]
    print("Signed installs, MV2 risk, cancellation, updates, rollbacks, ID and storage: OK")
    series = data["bench"]
    assert [s["name"] for s in series] == ["a1", "b1", "b2", "a2", "b3", "a3", "a4", "b4"]
    for s in series:
        assert len(s["launches"]) == 3
        for row in s["launches"]:
            assert row["shutdown"] and row["exit"] == 0
            assert row["installed"] is False and row["disabled"] is False
            assert row["network"]["loopback"] == 8 and row["targetSeconds"] == 4
    for group in ["a", "b"]:
        for first in [True, False]:
            rows = [r for s in series if s["name"].startswith(group)
                    for i, r in enumerate(s["launches"]) if (i == 0) == first]
            print(group, "first" if first else "repeat",
                  [median(row[k] for row in rows) for k in
                   ("window", "load", "privateBytes", "liveCpuSeconds", "processes")])


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    verify(read("docs/research/extensions-signed160-results.json"))
