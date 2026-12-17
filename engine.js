/* Surf scoring engine for the San Diego surf picker.
   Pure functions, no DOM. Loaded by index.html and testable in Node.
   Inputs: spots.json profiles plus four data docs (waves, wind, tide, now). */
(function (root) {
  "use strict";
  var G = 9.81, GAMMA = 0.78, M2FT = 3.28084, D2R = Math.PI / 180;

  function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function angDiff(a, b) { var d = ((a - b) % 360 + 540) % 360 - 180; return Math.abs(d); }
  function lerpAng(a, b, t) {
    var d = ((b - a) % 360 + 540) % 360 - 180;
    return ((a + d * t) % 360 + 360) % 360;
  }
  var COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  function compass(deg) { return COMPASS[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16]; }

  /* Group velocity at depth h for period T, linear wave theory. */
  function groupVelocity(T, h) {
    var w = 2 * Math.PI / T, k = w * w / G, i;
    for (i = 0; i < 30; i++) k = w * w / (G * Math.tanh(k * h));
    var kh = k * h, n = 0.5 * (1 + 2 * kh / Math.sinh(2 * kh));
    return n * w / k;
  }

  /* Breaking height from the 10 m model point: conserve energy flux to the break point.
     Hb^2 * sqrt(g*Hb/gamma) = H^2 * Cg * cos(theta) */
  function breakerHeight(hs, T, thetaDeg, depth) {
    if (!(hs > 0) || !(T > 0)) return 0;
    var cg = groupVelocity(T, depth || 10);
    var c = Math.cos(clamp(thetaDeg, 0, 60) * D2R);
    return Math.pow(hs * hs * cg * c / Math.sqrt(G / GAMMA), 0.4);
  }

  /* ---------- data lookup ---------- */
  function seriesAt(times, arr, t, isAngle) {
    if (!times || !arr || !times.length) return null;
    if (t <= times[0]) return arr[0];
    var n = times.length;
    if (t >= times[n - 1]) return t - times[n - 1] > 3 * 3600 ? null : arr[n - 1];
    var lo = 0, hi = n - 1;
    while (hi - lo > 1) { var mid = (lo + hi) >> 1; if (times[mid] <= t) lo = mid; else hi = mid; }
    var a = arr[lo], b = arr[hi];
    if (a == null) return b; if (b == null) return a;
    var f = (t - times[lo]) / (times[hi] - times[lo]);
    return isAngle ? lerpAng(a, b, f) : lerp(a, b, f);
  }
  function gridAt(t0, step, arr, t, isAngle) {
    if (!arr || !arr.length) return null;
    var x = (t - t0) / step;
    if (x < -1 || x > arr.length) return null;
    x = clamp(x, 0, arr.length - 1);
    var i = Math.floor(x), j = Math.min(arr.length - 1, i + 1), a = arr[i], b = arr[j];
    if (a == null) return b; if (b == null) return a;
    return isAngle ? lerpAng(a, b, x - i) : lerp(a, b, x - i);
  }

  function conditionsAt(data, spot, t) {
    var w = data.waves && data.waves.spots && data.waves.spots[spot.id];
    var z = data.wind && data.wind.zones && data.wind.zones[spot.zone];
    var c = { t: t };
    if (w) {
      var T = data.waves.t;
      c.hs = seriesAt(T, w.hs, t); c.tp = seriesAt(T, w.tp, t); c.ta = seriesAt(T, w.ta, t);
      c.dp = seriesAt(T, w.dp, t, true); c.dm = seriesAt(T, w.dm, t, true);
    }
    if (z) {
      c.wspd = gridAt(data.wind.t0, data.wind.step, z.spd, t);
      c.wgst = gridAt(data.wind.t0, data.wind.step, z.gst, t);
      c.wdir = gridAt(data.wind.t0, data.wind.step, z.dir, t, true);
    }
    if (data.tide) {
      c.tide = gridAt(data.tide.t0, data.tide.step, data.tide.v, t);
      var a = gridAt(data.tide.t0, data.tide.step, data.tide.v, t - 1800);
      var b = gridAt(data.tide.t0, data.tide.step, data.tide.v, t + 1800);
      c.tideRate = (a != null && b != null) ? (b - a) : 0; /* ft per hour */
    }
    if (data.swell && data.swell.p) {
      var si = Math.round((t - data.swell.t0) / data.swell.step), row = data.swell.p[si];
      c.swells = (row || []).filter(function (p) { return p && p[0] >= 0.15; }).map(function (p) {
        return { hs: p[0], tp: p[1], dir: p[2], e: p[0] * p[0] * p[1] };
      });
    }
    return c;
  }

  /* ---------- sub-scores, each 0..1 ---------- */
  /* How much of a deep-water swell from direction d this break lets in (0.1 to 1). */
  function dirAdmit(spot, d) {
    var w = spot.win; if (!w) return 1;
    if (d >= w[1] && d <= w[2]) return 1;
    if (d >= w[0] && d < w[1]) return lerp(0.35, 1, (d - w[0]) / (w[1] - w[0]));
    if (d > w[2] && d <= w[3]) return lerp(1, 0.35, (d - w[2]) / (w[3] - w[2]));
    var out = d < w[0] ? w[0] - d : d - w[3];
    return clamp(0.35 - out / 25 * 0.25, 0.1, 0.35);
  }
  function dirScore(spot, swells) {
    if (!swells || !swells.length) return null;
    var te = 0, ta = 0, parts = swells.map(function (p) { var a = dirAdmit(spot, p.dir); te += p.e; ta += p.e * a; return { hs: p.hs, tp: p.tp, dir: p.dir, e: p.e, adm: a }; });
    return { s: ta / te, parts: parts };
  }
  function sizeScore(f, s) {
    var mn = s[0], lo = s[1], hi = s[2], mx = s[3], prime = lo + 0.45 * (hi - lo);
    if (f < mn) return 0.25 * Math.pow(f / mn, 2);
    if (f < lo) return lerp(0.25, 0.55, (f - mn) / (lo - mn));
    if (f < prime) return lerp(0.55, 1, (f - lo) / (prime - lo));  /* more push as it fills in */
    if (f <= hi) return 1;
    if (f <= mx) return lerp(1, 0.35, (f - hi) / (mx - hi));
    return clamp(0.35 - (f - mx) * 0.06, 0.08, 0.35);
  }
  function periodScore(T, ratio, spot) {
    var lo = spot.period[0], hi = spot.period[1], s;
    var beach = spot.type === "beach";
    if (T < lo) s = clamp(1 - (lo - T) / 5, 0.3, 1);
    else if (T <= hi) s = 1;
    else s = (beach && !spot.likesLong) ? clamp(1 - (T - hi) / 8, 0.5, 1) : (T > 21 ? 0.95 : 1);
    if (beach && !spot.likesLong && ratio < 0.6) s = Math.min(1, s + 0.1); /* crossed-up swell makes peaks */
    if (!beach && ratio < 0.5) s *= 0.92;                                 /* windswell mixed into the lines */
    return s;
  }
  function windScore(spd, dir, spot) {
    if (spd == null || dir == null) return { s: 0.75, rel: null, label: "wind unknown" };
    var off = (spot.faces + 180) % 360, rel = angDiff(dir, off);
    var onshoreness = (1 - Math.cos(rel * D2R)) / 2;
    var eff = spd * (1 - 0.4 * (spot.kelp || 0) * onshoreness);
    var s = 1;
    if (eff > 3) {
      var sOff = eff <= 12 ? 1 : clamp(1 - (eff - 12) / 20, 0.6, 1);
      var sCross = clamp(1 - (eff - 3) / 16, 0.2, 1);
      var sOn = clamp(1 - (eff - 3) / 10, 0.05, 1);
      s = rel <= 90 ? lerp(sOff, sCross, rel / 90) : lerp(sCross, sOn, (rel - 90) / 90);
    }
    var label;
    if (spd < 3) label = "glassy";
    else if (rel < 50) label = spd < 8 ? "light offshore" : (spd < 16 ? "offshore" : "strong offshore");
    else if (rel < 115) label = spd < 7 ? "light cross-shore" : "cross-shore";
    else label = spd < 6 ? "light onshore" : (spd < 12 ? "onshore" : "strong onshore");
    return { s: s, rel: rel, label: label };
  }
  function tideScore(tide, spot) {
    if (tide == null) return 0.8;
    var lo = spot.tide[0], hi = spot.tide[1];
    var d = tide < lo ? lo - tide : (tide > hi ? tide - hi : 0);
    if (!d) return 1;
    return spot.type === "beach" ? clamp(1 - d / 3, 0.3, 1) : clamp(1 - d / 2, 0.15, 1);
  }

  function bodyScale(f) {
    if (f < 1.0) return "flat";
    if (f < 1.6) return "ankle to knee";
    if (f < 2.3) return "knee high";
    if (f < 3.3) return "waist high";
    if (f < 4.3) return "chest high";
    if (f < 5.5) return "head high";
    if (f < 7.5) return "overhead";
    if (f < 10) return "well overhead";
    return "double overhead";
  }
  function rating(score, f) {
    if (f < 1.0) return { key: "flat", label: "Flat" };
    if (score >= 88) return { key: "firing", label: "Firing" };
    if (score >= 72) return { key: "good", label: "Good" };
    if (score >= 58) return { key: "fairgood", label: "Fair to good" };
    if (score >= 44) return { key: "fair", label: "Fair" };
    if (score >= 30) return { key: "poorfair", label: "Poor to fair" };
    return { key: "poor", label: "Poor" };
  }

  function scoreSpot(spot, c) {
    if (c.hs == null || c.tp == null) return null;
    var theta = angDiff(c.dp == null ? spot.normal : c.dp, spot.normal);
    var hb = breakerHeight(c.hs, c.tp, theta, 10) * (spot.amp || 1) * M2FT;
    /* hb is the significant breaking height (average of the biggest third). Surf reports quote the typical
       wave instead, so the shown range runs below it. Factors matched to Surfline readings at five La Jolla
       and Point Loma breaks on 2026-12-17, a small day; recheck on a bigger swell. */
    var f = hb * 0.56;
    var lo = Math.max(0, Math.round(hb * 0.40)), hi = Math.round(hb * 0.72);
    if (hi <= lo) hi = lo + 1;
    var ratio = c.ta && c.tp ? c.ta / c.tp : 0.75;
    var teff = c.ta ? Math.min(c.tp, 1.9 * c.ta) : c.tp;
    var sz = sizeScore(f, spot.size), pd = periodScore(teff, ratio, spot);
    var wn = windScore(c.wspd, c.wdir, spot), td = tideScore(c.tide, spot);
    var dr = dirScore(spot, c.swells), drs = dr ? dr.s : 1;
    var score = 100 * spot.q * Math.pow(sz, 0.44) * Math.pow(wn.s, 0.26) * Math.pow(td, 0.11) * Math.pow(pd, 0.09) * Math.pow(drs, 0.10);
    var out = {
      id: spot.id, score: Math.round(score), face: [lo, hi], faceMid: f, body: bodyScale(f),
      subs: { size: sz, dir: dr ? dr.s : null, period: pd, wind: wn.s, tide: td }, wind: wn, dir: dr, theta: theta,
      cond: c, teff: teff, ratio: ratio, rating: rating(Math.round(score), f)
    };
    out.why = explain(spot, out);
    return out;
  }

  function explain(spot, r) {
    var c = r.cond, good = [], bad = [], s = spot.size, reefy = spot.type !== "beach";
    if (r.faceMid < s[0]) bad.push("too small for a shortboard here");
    else if (r.faceMid < s[1]) bad.push("on the small side");
    else if (r.subs.size < 0.85 && r.faceMid < s[2]) good.push("rideable, with room for more size");
    else if (r.faceMid > s[3]) bad.push("bigger than this break holds");
    else if (r.faceMid > s[2]) bad.push("getting too big for the " + (reefy ? "reef" : "bars"));
    else good.push("size is in the sweet spot");
    if (r.wind.rel != null) {
      if (r.subs.wind >= 0.9) good.push(r.wind.label === "glassy" ? "glassy" : (r.wind.rel < 50 ? r.wind.label + " wind" : "light wind"));
      else if (r.subs.wind < 0.45) bad.push(r.wind.label + " wind chopping it up");
      else if (r.subs.wind < 0.75) bad.push(r.wind.label + " wind adding texture");
    }
    if (c.tide != null) {
      if (c.tide < spot.tide[0] - 0.3) bad.push(reefy ? "tide too low, reef draining" : "tide too low, bars closing out");
      else if (c.tide > spot.tide[1] + 0.3) bad.push(reefy ? "tide too high, reef swamped" : "tide too high, waves backing off");
      else if (r.subs.tide === 1) good.push("tide is right");
    }
    if (r.teff < spot.period[0] - 1) bad.push("short-period swell, weak");
    else if (r.teff > spot.period[1] && spot.type === "beach" && !spot.likesLong) bad.push("long-period lines walling up");
    else if (r.teff >= 13 && (reefy || spot.likesLong)) good.push("long-period swell lining up");
    if (spot.type === "beach" && !spot.likesLong && r.ratio < 0.6 && r.faceMid >= s[0]) good.push("mixed swell making peaks");
    if (r.subs.dir != null) {
      if (r.subs.dir >= 0.9) good.push("swell direction fits");
      else if (r.subs.dir < 0.5) bad.push("swell direction mostly misses");
      else if (r.subs.dir < 0.75) bad.push("swell direction only partly gets in");
    }
    return { good: good, bad: bad };
  }

  /* ---------- explanations: one entry per factor, written to teach the why ---------- */
  var TYPE_NAME = { beach: "beach break", reef: "reef", point: "point" };
  function level(s) { return s == null ? "na" : (s >= 0.8 ? "good" : (s >= 0.5 ? "mid" : "low")); }
  function dirLabel(d) { return compass(d) + " " + Math.round(d) + "\u00b0"; }
  function ft(m) { return (m * M2FT).toFixed(1) + " ft"; }
  function factors(spot, r, opts) {
    opts = opts || {};
    var c = r.cond, s = spot.size, beach = spot.type === "beach", reefy = !beach, out = [], t;
    var prime = Math.round(s[1] + 0.45 * (s[2] - s[1]));

    /* size */
    if (r.faceMid < s[0]) t = "Too small. " + (beach ? "Waves this size break right on the sand with no open face to ride." : (spot.type === "point" ? "Swell this small doesn't have the energy to wrap the point and peel." : "Swell this small rolls over the reef without standing up."));
    else if (r.faceMid < s[1]) t = "Small but rideable on a shortboard. Expect soft, short rides until it reaches " + s[1] + " ft.";
    else if (r.faceMid < prime) t = "Enough size for the break to work properly, with room for more. It is at its best nearer " + prime + " to " + s[2] + " ft.";
    else if (r.faceMid <= s[2]) t = "Right in the size range this break is built for.";
    else if (r.faceMid <= s[3]) t = beach ? "Getting big for the sand bars. Expect more closeouts and a harder paddle out." : "Near the top of what the " + TYPE_NAME[spot.type] + " holds. The biggest sets may close out.";
    else t = "Bigger than this break can hold, so it closes out across the lineup.";
    out.push({ key: "size", label: "Size", score: r.subs.size, reading: r.face[0] + "\u2013" + r.face[1] + " ft, " + r.body,
      wants: "Works from " + s[0] + " ft. Best " + s[1] + "\u2013" + s[2] + " ft. Maxes out near " + s[3] + " ft.", text: t });

    /* swell direction */
    if (r.dir && spot.win) {
      var p = r.dir.parts, a = p[0], b = p[1], w = spot.win;
      t = "The main swell comes from " + dirLabel(a.dir) + ". ";
      if (a.adm >= 0.95) t += "That is square in this break's window, so its full energy reaches the lineup.";
      else if (a.adm >= 0.35) t += "That is on the edge of the window, so it gets in at an angle and loses size on the way.";
      else t += "That is outside the window" + (spot.block ? ": " + spot.block : "") + ". Most of it passes this break by.";
      if (b && b.e >= 0.3 * a.e) t += " A second swell from " + dirLabel(b.dir) + (b.adm >= 0.95 ? " also gets in cleanly." : (b.adm >= 0.35 ? " gets in partly." : " mostly misses."));
      if (c.dp != null && r.faceMid >= s[0]) {
        var off = ((c.dp - spot.faces) % 360 + 540) % 360 - 180, n = Math.round(Math.abs(off));
        t += " At the break the waves arrive " + (n < 4 ? "almost straight-on" : n + "\u00b0 " + (off > 0 ? "north" : "south") + " of straight-on") + ". ";
        if (spot.type === "point") t += n >= 10 ? "A point needs that angle so the wave runs down the line instead of breaking all at once." : "A point works best with more angle, so the wave runs down the line.";
        else if (beach) t += n >= 8 ? "On a beach, that angle helps waves peel along the bar." : "On a beach, straight-on lines tend to close out; a little angle helps them peel.";
        else t += "The reef's shape decides the peel more than the angle does.";
      }
      out.push({ key: "dir", label: "Swell direction", score: r.subs.dir,
        reading: dirLabel(a.dir) + ", " + ft(a.hs) + " at " + Math.round(a.tp) + " s" + (b && b.e >= 0.3 * a.e ? " + " + dirLabel(b.dir) : ""),
        wants: "Takes " + compass(w[0]) + " to " + compass(w[3]) + " (" + w[0] + "\u2013" + w[3] + "\u00b0). Best " + w[1] + "\u2013" + w[2] + "\u00b0.", text: t });
    }

    /* period */
    var T = r.teff, lo = spot.period[0], hi = spot.period[1];
    if (T < lo) t = "Short-period swell is weak and packed close together, so waves have little push and the lineup gets jumbled.";
    else if (T > hi && beach && !spot.likesLong) t = "Long-period swell arrives as long, even lines. On a straight sand beach those break as closeout walls" + (r.ratio < 0.6 ? ", though the second swell is breaking them into peaks right now." : ".");
    else if (spot.likesLong) t = "Long-period swell runs up Scripps Canyon without slowing, then bends onto the sand bars. That is why this beach grows and gets hollow on long-period days.";
    else if (reefy) t = T >= 12 ? "Long-period swell feels the bottom early and bends toward shallow water, so it stacks up on the " + TYPE_NAME[spot.type] + " and holds an open face." : "Enough period to break cleanly on the " + TYPE_NAME[spot.type] + ". Longer would add power and shape.";
    else t = "A period in this range has enough push to form clean peaks without lining up into one long wall.";
    if (c.tp >= 16) t += " Expect long lulls between sets.";
    else if (c.tp < 9) t += " Waves come constantly with short gaps.";
    out.push({ key: "period", label: "Swell period", score: r.subs.period, reading: Math.round(c.tp) + " s",
      wants: "Likes " + lo + "\u2013" + hi + " s.", text: t });

    /* wind */
    var offDir = (spot.faces + 180) % 360;
    if (c.wspd == null || r.wind.rel == null) t = "No wind forecast for this hour.";
    else if (c.wspd < 3) t = "Under 3 kt, so the surface stays smooth whatever the direction.";
    else if (r.wind.rel < 50) t = "This break faces " + compass(spot.faces) + ", so wind from the " + compass(c.wdir) + " blows off the land into the wave face. That smooths the surface and holds the lip up" + (c.wspd >= 16 ? ", but this strong it holds waves back and makes takeoffs late." : ".");
    else if (r.wind.rel < 115) t = "Wind from the " + compass(c.wdir) + " runs along this beach and puts bump on the faces. " + (c.wspd < 7 ? "At this speed it barely matters." : "At this speed it gets choppy.");
    else t = "Wind from the " + compass(c.wdir) + " blows off the ocean here and pushes the backs of the waves over, so they crumble and the surface chops up." + (c.wspd < 6 ? " It is light enough to stay rideable." : "");
    if (c.wspd != null && c.wspd >= 3 && r.wind.rel >= 50 && (spot.kelp || 0) >= 0.5) t += " The kelp bed outside flattens some of that chop.";
    out.push({ key: "wind", label: "Wind", score: r.subs.wind, reading: c.wspd == null ? "n/a" : Math.round(c.wspd) + " kt " + compass(c.wdir) + ", " + r.wind.label,
      wants: "Offshore here is wind from the " + compass(offDir) + " (" + Math.round(offDir) + "\u00b0).", text: t });

    /* tide */
    var tl = spot.tide[0], th = spot.tide[1];
    if (c.tide == null) t = "No tide data for this hour.";
    else if (c.tide < tl) t = "Too low. " + (reefy ? "The bottom starts to drain: waves suck out, rocks show and it gets hazardous." : "Waves hit the shallow bar all at once and close out.");
    else if (c.tide > th) t = "Too high. " + (reefy ? "Swell rolls through in deeper water and breaks soft, or not at all." : "Waves back off over the deeper water and break late, close to shore.");
    else t = reefy ? "Enough water to cover the " + (spot.type === "point" ? "rocks" : "reef") + ", and shallow enough for swell to stand up on " + (spot.type === "point" ? "them." : "it.") : "Mid-range water over the bars, so waves break with shape instead of dumping or backing off.";
    if (c.tide != null && (c.tide < tl || c.tide > th) && opts.tideAt && opts.fmtTime) {
      for (var k = 1; k <= 16; k++) {
        var v = opts.tideAt(c.t + k * 1800);
        if (v != null && v >= tl && v <= th) { t += " Back in range around " + opts.fmtTime(c.t + k * 1800) + "."; break; }
      }
    }
    var trend = c.tide == null ? "" : (c.tideRate > 0.15 ? " rising" : (c.tideRate < -0.15 ? " dropping" : " slack"));
    out.push({ key: "tide", label: "Tide", score: r.subs.tide, reading: c.tide == null ? "n/a" : c.tide.toFixed(1) + " ft" + trend,
      wants: "Likes " + tl + "\u2013" + th + " ft.", text: t });

    out.forEach(function (f) { f.level = level(f.score); });
    return out;
  }
  var CROWD = ["", "Usually light", "Moderate", "Heavy on good days"];
  function recipe(spot) {
    var w = spot.win, offDir = (spot.faces + 180) % 360;
    return [
      ["Swell direction", compass(w[1]) + " to " + compass(w[2]) + " (" + w[1] + "\u2013" + w[2] + "\u00b0)"],
      ["Swell period", spot.period[0] + "\u2013" + spot.period[1] + " s"],
      ["Size", spot.size[1] + "\u2013" + spot.size[2] + " ft faces"],
      ["Tide", spot.tide[0] + "\u2013" + spot.tide[1] + " ft"],
      ["Wind", "from the " + compass(offDir) + ", or under 5 kt"],
      ["Crowd", CROWD[spot.crowd || 2]]
    ];
  }

  /* ---------- daylight (NOAA sunrise equation, good to a couple of minutes) ---------- */
  function sunTimes(t, lat, lon) {
    var day = Math.floor((t + lon / 15 * 3600) / 86400);       /* local solar day */
    var n = day + 0.5 - lon / 360;                              /* days since epoch at local noon, UT */
    var J = n + 2440587.5 - 2451545.0;
    var M = (357.5291 + 0.98560028 * J) % 360;
    var C = 1.9148 * Math.sin(M * D2R) + 0.02 * Math.sin(2 * M * D2R) + 0.0003 * Math.sin(3 * M * D2R);
    var L = (M + C + 180 + 102.9372) % 360;
    var Jt = J + 0.0053 * Math.sin(M * D2R) - 0.0069 * Math.sin(2 * L * D2R);
    var dec = Math.asin(Math.sin(L * D2R) * Math.sin(23.44 * D2R));
    var cosH = (Math.sin(-0.833 * D2R) - Math.sin(lat * D2R) * Math.sin(dec)) / (Math.cos(lat * D2R) * Math.cos(dec));
    var H = Math.acos(clamp(cosH, -1, 1)) / D2R;
    var noon = (Jt + 2451545.0 - 2440587.5) * 86400;
    return { rise: noon - H / 360 * 86400, set: noon + H / 360 * 86400 };
  }
  var SD = { lat: 32.85, lon: -117.25 };
  function daylight(t) {
    var s = sunTimes(t, SD.lat, SD.lon);
    return { first: s.rise - 25 * 60, last: s.set + 15 * 60, rise: s.rise, set: s.set };
  }
  function isLight(t) { var d = daylight(t); return t >= d.first && t <= d.last; }

  /* ---------- ranking and windows ---------- */
  function rankAt(cfg, data, t) {
    var out = [];
    cfg.spots.forEach(function (sp) {
      var r = scoreSpot(sp, conditionsAt(data, sp, t));
      if (r) { r.spot = sp; out.push(r); }
    });
    out.sort(function (a, b) { return b.score - a.score || b.faceMid - a.faceMid; });
    return out;
  }

  /* Hours of daylight for the local day containing t, on the hour. */
  function dayHours(t) {
    var d = daylight(t), out = [], h = Math.ceil(d.first / 3600) * 3600;
    for (; h <= d.last - 1800; h += 3600) out.push(h);
    return { hours: out, light: d };
  }

  /* Best window per spot for one day: the run of hours within 6 points of that spot's peak. */
  function bestWindows(cfg, data, dayT, fromT) {
    var dh = dayHours(dayT), res = [];
    var hours = dh.hours.filter(function (h) { return fromT == null || h >= fromT - 1800; });
    if (!hours.length) return res;
    cfg.spots.forEach(function (sp) {
      var rs = hours.map(function (h) { return scoreSpot(sp, conditionsAt(data, sp, h)); });
      if (rs.some(function (r) { return !r; })) return;
      var pi = 0;
      rs.forEach(function (r, i) { if (r.score > rs[pi].score) pi = i; });
      var a = pi, b = pi, floor = rs[pi].score - 6;
      while (a > 0 && rs[a - 1].score >= floor) a--;
      while (b < rs.length - 1 && rs[b + 1].score >= floor) b++;
      res.push({ spot: sp, peak: rs[pi], peakT: hours[pi], from: hours[a], to: Math.min(hours[b] + 3600, dh.light.last), series: rs.map(function (r) { return r.score; }), hours: hours });
    });
    res.sort(function (x, y) { return y.peak.score - x.peak.score; });
    return res;
  }

  var api = {
    clamp: clamp, angDiff: angDiff, compass: compass, groupVelocity: groupVelocity, breakerHeight: breakerHeight,
    conditionsAt: conditionsAt, scoreSpot: scoreSpot, rankAt: rankAt, bestWindows: bestWindows,
    daylight: daylight, isLight: isLight, dayHours: dayHours, sunTimes: sunTimes, bodyScale: bodyScale,
    sizeScore: sizeScore, windScore: windScore, tideScore: tideScore, periodScore: periodScore,
    dirAdmit: dirAdmit, dirScore: dirScore, factors: factors, recipe: recipe, level: level, dirLabel: dirLabel
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.SurfEngine = api;
})(typeof self !== "undefined" ? self : this);
