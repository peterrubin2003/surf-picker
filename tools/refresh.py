#!/usr/bin/env python3
"""Refresh data for the San Diego surf picker.

Pulls public forecasts and writes four JSON documents for the page's database:
  waves.json  Scripps CDIP MOP nearshore forecast (10 m depth) per break
  wind.json   National Weather Service hourly wind per coastal zone
  tide.json   NOAA tide predictions, La Jolla
  now.json    latest offshore buoy readings, water temperature, run status
  swell.json  NOAA GFS-Wave swell trains (height, period, direction) offshore of Torrey Pines

Usage: python3 -I refresh.py <spots.json> <out_dir>
Standard library only.
"""
import concurrent.futures as cf
import json
import os
import re
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

UA = "sd-surf-picker/1.0 (personal surf forecast page)"
MOP = "https://thredds.cdip.ucsd.edu/thredds/dodsC/cdip/model/MOP_alongshore/{site}_forecast.nc.ascii?waveTime,waveFlagPrimary,waveHs,waveTp,waveTa,waveDp,waveDm"
NWS = "https://api.weather.gov/gridpoints/{grid}"
TIDE = ("https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?begin_date={d}&range={hrs}"
        "&station={st}&product=predictions&datum=MLLW&time_zone=gmt&interval={iv}&units=english&format=json")
WTEMP = ("https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?date=latest&station={st}"
         "&product=water_temperature&time_zone=gmt&units=english&format=json")
NDBC = "https://www.ndbc.noaa.gov/data/realtime2/{id}.spec"
GFSW = "https://nomads.ncep.noaa.gov/pub/data/nccf/com/gfs/prod/gfs.{d}/{h}/wave/station/bulls.t{h}z/gfswave.{st}.bull"

DAYS_AHEAD = 6
COMPASS = {n: i * 22.5 for i, n in enumerate(
    "N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW".split())}


def get(url, tries=3, timeout=40):
    last = None
    for k in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read().decode("utf-8", "replace")
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(1.5 * (k + 1))
    raise RuntimeError("%s: %s" % (url.split("?")[0], last))


def rnd(v, n=2):
    return None if v is None else round(v, n)


# ---------- waves (CDIP MOP) ----------
def parse_opendap(text):
    out = {}
    for m in re.finditer(r"^(\w+)\[(\d+)\]\n([^\n]*)", text, re.M):
        out[m.group(1)] = [float(x) for x in m.group(3).split(",") if x.strip()]
    return out


def fetch_site(site):
    d = parse_opendap(get(MOP.format(site=site)))
    need = ["waveTime", "waveFlagPrimary", "waveHs", "waveTp", "waveTa", "waveDp", "waveDm"]
    if any(k not in d for k in need):
        raise RuntimeError("MOP %s: unexpected format" % site)
    return d


def build_waves(spots, now):
    sites = sorted({s["site"] for s in spots})
    data, errors = {}, []
    with cf.ThreadPoolExecutor(4) as ex:
        futs = {ex.submit(fetch_site, s): s for s in sites}
        for f in cf.as_completed(futs):
            try:
                data[futs[f]] = f.result()
            except Exception as e:  # noqa: BLE001
                errors.append(str(e))
    if not data:
        raise RuntimeError("no MOP data: " + "; ".join(errors[:3]))
    ref = next(iter(data.values()))["waveTime"]
    start, end = now - 6 * 3600, now + DAYS_AHEAD * 86400
    idx = [i for i, t in enumerate(ref) if start <= t <= end]
    if len(idx) < 8:
        raise RuntimeError("MOP forecast does not cover the coming days")
    times = [int(ref[i]) for i in idx]
    out = {}
    for sp in spots:
        d = data.get(sp["site"])
        if not d or [int(d["waveTime"][i]) for i in idx if i < len(d["waveTime"])] != times:
            continue
        ok = [d["waveFlagPrimary"][i] == 1 and d["waveHs"][i] >= 0 for i in idx]

        def col(k, n, ok=ok, d=d):
            return [rnd(d[k][i], n) if g else None for i, g in zip(idx, ok)]
        out[sp["id"]] = {"hs": col("waveHs", 2), "tp": col("waveTp", 1), "ta": col("waveTa", 1),
                         "dp": col("waveDp", 0), "dm": col("waveDm", 0)}
    return {"t": times, "spots": out, "depth_m": 10, "source": "CDIP MOP v1.1 alongshore forecast"}, errors


# ---------- wind (NWS) ----------
def parse_valid(s):
    start, dur = s.split("/")
    t0 = datetime.fromisoformat(start).timestamp()
    m = re.match(r"P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?", dur)
    hrs = int(m.group(1) or 0) * 24 + int(m.group(2) or 0) + (int(m.group(3) or 0) / 60.0)
    return int(t0), max(1, int(round(hrs)))


def hourly(values, t0, n, scale=1.0):
    arr = [None] * n
    for v in values:
        if v.get("value") is None:
            continue
        ts, hrs = parse_valid(v["validTime"])
        for h in range(hrs):
            i = (ts + h * 3600 - t0) // 3600
            if 0 <= i < n:
                arr[int(i)] = v["value"] * scale
    return arr


def build_wind(zones, now):
    t0 = (now // 3600) * 3600 - 3 * 3600
    n = DAYS_AHEAD * 24 + 3
    out, errors = {}, []
    kmh_to_kt = 0.539957
    for zid, z in zones.items():
        try:
            p = json.loads(get(NWS.format(grid=z["grid"])))["properties"]
            spd = hourly(p["windSpeed"]["values"], t0, n, kmh_to_kt)
            gst = hourly(p["windGust"]["values"], t0, n, kmh_to_kt)
            dr = hourly(p["windDirection"]["values"], t0, n)
            out[zid] = {"spd": [rnd(x, 1) for x in spd], "gst": [rnd(x, 1) for x in gst],
                        "dir": [rnd(x, 0) for x in dr]}
        except Exception as e:  # noqa: BLE001
            errors.append("wind %s: %s" % (zid, e))
    if not out:
        raise RuntimeError("no wind data: " + "; ".join(errors[:3]))
    return {"t0": int(t0), "step": 3600, "zones": out, "unit": "kt",
            "source": "NWS San Diego gridded forecast"}, errors


# ---------- tide (NOAA CO-OPS) ----------
def build_tide(station, now):
    day = datetime.fromtimestamp(now - 86400, timezone.utc).strftime("%Y%m%d")
    hrs = (DAYS_AHEAD + 2) * 24
    p = json.loads(get(TIDE.format(d=day, hrs=hrs, st=station, iv="30")))["predictions"]
    t0 = int(datetime.strptime(p[0]["t"], "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc).timestamp())
    v = [round(float(x["v"]), 2) for x in p]
    hl = json.loads(get(TIDE.format(d=day, hrs=hrs, st=station, iv="hilo")))["predictions"]
    hilo = [[int(datetime.strptime(x["t"], "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc).timestamp()),
             round(float(x["v"]), 1), x["type"]] for x in hl]
    return {"t0": t0, "step": 1800, "v": v, "hilo": hilo, "station": station,
            "datum": "MLLW", "unit": "ft", "source": "NOAA CO-OPS La Jolla predictions"}


# ---------- offshore swell trains (NOAA GFS-Wave point bulletin) ----------
def build_swell(station, now):
    """Hourly swell partitions at an offshore buoy location. The bulletin gives the direction
    waves travel toward, so 180 is added to get the usual 'from' direction."""
    text = cyc = None
    for back in range(0, 3):
        day = datetime.fromtimestamp(now, timezone.utc) - timedelta(days=back)
        for hh in ("18", "12", "06", "00"):
            cyc = day.replace(hour=int(hh), minute=0, second=0, microsecond=0)
            if cyc.timestamp() > now:
                continue
            try:
                text = get(GFSW.format(d=day.strftime("%Y%m%d"), h=hh, st=station), tries=1, timeout=30)
                if "Cycle" in text:
                    break
                text = None
            except Exception:  # noqa: BLE001
                text = None
        if text:
            break
    if not text:
        raise RuntimeError("no GFS-Wave bulletin for %s" % station)
    rows, prev_day, month, year = {}, cyc.day, cyc.month, cyc.year
    for line in text.splitlines():
        m = re.match(r"\s*\|\s*(\d+)\s+(\d+)\s*\|[^|]*\|(.*)", line)
        if not m:
            continue
        dd, hh = int(m.group(1)), int(m.group(2))
        if dd < prev_day:                       # rolled into the next month
            month += 1
            if month > 12:
                month, year = 1, year + 1
        prev_day = dd
        ts = int(datetime(year, month, dd, hh, tzinfo=timezone.utc).timestamp())
        parts = []
        for cell in m.group(3).split("|"):
            c = cell.replace("*", " ").split()
            if len(c) == 3:
                hs, tp, to = float(c[0]), float(c[1]), float(c[2])
                parts.append([round(hs, 2), round(tp, 1), int((to + 180) % 360)])
        parts.sort(key=lambda x: -(x[0] * x[0] * x[1]))
        rows[ts] = parts[:3]
    t0 = (now // 3600) * 3600 - 3 * 3600
    n = DAYS_AHEAD * 24 + 3
    series = [rows.get(t0 + i * 3600) for i in range(n)]
    if sum(1 for x in series if x) < 24:
        raise RuntimeError("GFS-Wave bulletin does not cover the coming days")
    return {"t0": int(t0), "step": 3600, "p": series, "station": station, "cycle": int(cyc.timestamp()),
            "fields": ["height_m", "period_s", "from_deg"], "source": "NOAA GFS-Wave point bulletin"}


# ---------- buoys and water temperature ----------
def num(x):
    try:
        return float(x)
    except ValueError:
        return None


def fetch_buoy(b):
    for line in get(NDBC.format(id=b["id"])).splitlines():
        if line.startswith("#"):
            continue
        c = line.split()
        if len(c) < 15:
            continue
        ts = int(datetime(int(c[0]), int(c[1]), int(c[2]), int(c[3]), int(c[4]), tzinfo=timezone.utc).timestamp())
        return {"id": b["id"], "name": b["name"], "t": ts, "hs": num(c[5]), "swH": num(c[6]), "swP": num(c[7]),
                "wwH": num(c[8]), "wwP": num(c[9]), "swD": COMPASS.get(c[10]), "wwD": COMPASS.get(c[11]),
                "mwd": num(c[14])}
    raise RuntimeError("buoy %s: no rows" % b["id"])


def build_now(cfg, now, errors):
    buoys = []
    for b in cfg["buoys"]:
        try:
            buoys.append(fetch_buoy(b))
        except Exception as e:  # noqa: BLE001
            errors.append(str(e))
    water = None
    try:
        d = json.loads(get(WTEMP.format(st=cfg["tideStation"])))["data"][0]
        water = {"f": round(float(d["v"]), 1), "where": "Scripps Pier",
                 "t": int(datetime.strptime(d["t"], "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc).timestamp())}
    except Exception as e:  # noqa: BLE001
        errors.append("water temp: %s" % e)
    return {"updated": int(now), "buoys": buoys, "water": water, "errors": errors[:8]}


def main():
    spots_path, out_dir = sys.argv[1], sys.argv[2]
    cfg = json.load(open(spots_path))
    os.makedirs(out_dir, exist_ok=True)
    now = int(time.time())
    errors = []
    waves, e1 = build_waves(cfg["spots"], now)
    wind, e2 = build_wind(cfg["zones"], now)
    tide = build_tide(cfg["tideStation"], now)
    errors += e1 + e2
    docs = [("waves", waves), ("wind", wind), ("tide", tide)]
    try:
        docs.append(("swell", build_swell(cfg.get("swellStation", "46225"), now)))
    except Exception as e:  # noqa: BLE001
        errors.append(str(e))
    info = build_now(cfg, now, errors)
    docs.append(("now", info))
    for name, doc in docs:
        doc["updated"] = now
        with open(os.path.join(out_dir, name + ".json"), "w") as f:
            json.dump(doc, f, separators=(",", ":"))
    missing = [s["id"] for s in cfg["spots"] if s["id"] not in waves["spots"]]
    print("ok: %d/%d breaks, %d wave steps, %d wind zones, %d tide points, %d buoys, swell trains %s" % (
        len(waves["spots"]), len(cfg["spots"]), len(waves["t"]), len(wind["zones"]), len(tide["v"]), len(info["buoys"]),
        "yes" if len(docs) == 5 else "MISSING"))
    print("wrote:", ", ".join(n + ".json" for n, _ in docs))
    if missing:
        print("missing breaks:", ", ".join(missing))
    for e in errors:
        print("warning:", e)


if __name__ == "__main__":
    main()
