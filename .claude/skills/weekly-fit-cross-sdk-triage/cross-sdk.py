#!/usr/bin/env python3
"""
Lists the FIT tests that failed on two or more SDKs during one weekly wrap-up week,
with the latest failing run (GHA run id + S3 archive) for each SDK.

Reads a checkout of the fit-health `site` branch:
  git clone -q --depth 1 -b site https://github.com/couchbaselabs/fit-health.git <dir>

Usage:
  python3 -I cross-sdk.py <site-dir> [YYYY-Www] [--details]

Week defaults to the last full ISO week (Monday to Sunday) before today. The week's
wrap-up (health/weekly/<week>/week.json) isn't needed: if it hasn't been built yet, the
per-SDK reports are read directly, so the analysis can run before the Monday post.
--details adds, per SDK, the last failing night's run URL, archive URI, situational score
reasons and change analysis.
"""
import json, os, sys, collections, datetime

args = [a for a in sys.argv[1:] if not a.startswith("--")]
details = "--details" in sys.argv
if not args:
    print(__doc__); sys.exit(1)
site = os.path.join(args[0], "health")
if len(args) > 1:
    year, wnum = args[1].split("-W")
    monday = datetime.date.fromisocalendar(int(year), int(wnum), 1)
else:
    today = datetime.date.today()
    monday = today - datetime.timedelta(days=today.weekday() + 7)
iso = monday.isocalendar()
week = f"{iso[0]}-W{iso[1]:02d}"
dates = {(monday + datetime.timedelta(days=i)).isoformat() for i in range(7)}
wk_path = os.path.join(site, "weekly", week, "week.json")
built = os.path.exists(wk_path)
print(f"Week {week}: {min(dates)} to {max(dates)}  (weekly wrap-up {'built' if built else 'NOT built yet'})\n")

# Every SDK with a report. They're all compared together; the Analytics/OI SDKs use their
# own driver, so their test names never collide with the Couchbase SDKs'.
sdks = sorted(d for d in os.listdir(site) if os.path.exists(os.path.join(site, d, "report.json")))
agg = collections.defaultdict(dict)
for sdk in sdks:
    p = os.path.join(site, sdk, "report.json")
    if not os.path.exists(p):
        continue
    d = json.load(open(p))
    for se in d["series"]:
        if se.get("active") is False:
            continue
        for t in se["tests"]:
            pairs = list(zip(se["ran"], t["seq"]))
            ran = [dt for dt, ch in pairs if dt in dates]
            fails = [dt for dt, ch in pairs if dt in dates and ch in "fe"]
            if not fails:
                continue
            key = (se["kind"], t["test"])
            n = se["nights"].get(fails[-1], {})
            repo = n.get("repo", d["repo"])
            entry = agg[key].setdefault(sdk, {"series": [], "f": 0, "n": 0, "cls": t["cls"], "since": t.get("since"), "runs": []})
            entry["series"].append(se["short"])
            entry["f"] += len(fails)
            entry["n"] += len(ran)
            entry["runs"].append({
                "series": se["id"], "night": fails[-1],
                "url": f"https://github.com/{repo}/actions/runs/{n.get('runId')}/attempts/{n.get('attempt', 1)}",
                "archive": (n.get("archive") or {}).get("uri"),
                "scores": {k: s for k, s in (t.get("scores") or {}).items() if k in dates},
                "change": t.get("changeAnalysis"),
                "crossSdk": (t.get("crossSdk") or {}).get("category"),
            })

rows = sorted(((k, v) for k, v in agg.items() if len(v) >= 2), key=lambda kv: (-len(kv[1]), kv[0]))
for (kind, test), v in rows:
    print(f"{len(v)} SDKs  {kind:11} {test}")
    for sdk, i in v.items():
        print(f"     {sdk:14} {'+'.join(i['series']):22} {i['f']}/{i['n']} nights  {i['cls']:12} since={i['since']}")
        if details:
            for r in i["runs"]:
                print(f"         {r['series']} last fail {r['night']}  {r['url']}")
                print(f"         archive {r['archive']}  crossSdk={r['crossSdk']}")
                if r["change"]:
                    print(f"         change {json.dumps(r['change'])[:300]}")
                if r["scores"]:
                    for night, s in sorted(r["scores"].items()):
                        print(f"         score {night}: {s.get('reasons')}")
print(f"\n{len(rows)} tests failed on 2+ SDKs.")
