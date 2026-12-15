// Live plan-limit windows: how fast you're using each one up, and when you'd
// hit the limit at that pace.
//
// The pace comes from one of two places, best first:
// 1. Plan-limit readings: the app stores one every few minutes while plan
//    limits are on. The change in % over the last stretch of the window is
//    the most direct measure, because it includes chat use too.
// 2. Your own usage: API-equivalent $ used recently, divided by the size of
//    the limit the app has learned. Used when there aren't enough readings yet.
import { usedBetween, quotaEstimate } from './quota.js';

const H = 3600e3;
export const WINDOW_SPECS = {
  five_hour: { label: '5-hour window', length: 5 * H, lookback: 1 * H, minSpan: 10 * 60e3 },
  seven_day: { label: 'Weekly limit', length: 7 * 24 * H, lookback: 24 * H, minSpan: 2 * H },
};

/** Least-squares slope of utilization (%) against time, in % per hour. */
export function slopePerHour(points) {
  if (points.length < 2) return null;
  const xs = points.map((p) => p.t / H);
  const ys = points.map((p) => p.u);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return den ? num / den : null;
}

/**
 * @param {object} db
 * @param {{ok:boolean, windows?:Array<{key:string,label:string,utilization:number,resetsAt?:string}>}} limits
 * @param {number} now
 */
export function forecastWindows(db, limits, now = Date.now()) {
  const quota = quotaEstimate(db, now);
  const sizeUsd = { five_hour: quota.fiveHourUsd, seven_day: quota.weeklyUsd };
  const live = new Map((limits?.ok ? limits.windows : []).map((w) => [w.key, w]));
  const out = [];

  for (const [key, spec] of Object.entries(WINDOW_SPECS)) {
    const w = live.get(key);
    const resetsAt = w?.resetsAt ? Date.parse(w.resetsAt) : null;
    const windowStart = resetsAt ? resetsAt - spec.length : now - spec.length;
    const since = Math.max(windowStart, now - spec.lookback);

    // Pace from stored readings inside this window.
    const readings = db
      .prepare('SELECT ts, utilization FROM plan_snapshots WHERE window = ? AND ts >= ? ORDER BY ts')
      .all(key, new Date(since).toISOString())
      .map((r) => ({ t: Date.parse(r.ts), u: r.utilization }));
    if (w) readings.push({ t: now, u: w.utilization });
    let rate = null;
    let rateSource = null;
    const span = readings.length ? readings[readings.length - 1].t - readings[0].t : 0;
    if (readings.length >= 3 && span >= spec.minSpan) {
      rate = Math.max(0, slopePerHour(readings));
      rateSource = 'readings';
    }

    // Otherwise, pace from local usage over the same stretch.
    const usedRecent = usedBetween(db, new Date(since).toISOString(), new Date(now).toISOString());
    const hours = Math.max((now - since) / H, 1 / 60);
    const usdPerHour = usedRecent / hours;
    if (rate == null && sizeUsd[key]) {
      rate = (usdPerHour / sizeUsd[key]) * 100;
      rateSource = 'usage';
    }

    const utilization = w ? w.utilization : sizeUsd[key] ? (usedBetween(db, new Date(windowStart).toISOString(), new Date(now).toISOString()) / sizeUsd[key]) * 100 : null;
    const resetAt = resetsAt ?? null;
    let hitAt = null;
    let atReset = null;
    if (utilization != null && rate != null) {
      if (utilization >= 100) hitAt = now;
      else if (rate > 0) {
        const t = now + ((100 - utilization) / rate) * H;
        if (!resetAt || t < resetAt) hitAt = t;
      }
      if (resetAt && !hitAt) atReset = Math.min(100, utilization + rate * ((resetAt - now) / H));
    }

    out.push({
      key,
      label: spec.label,
      live: Boolean(w),
      utilization,
      resetsAt: resetAt ? new Date(resetAt).toISOString() : null,
      ratePerHour: rate,
      rateSource,
      usdPerHour,
      lookbackHours: hours,
      hitAt: hitAt ? new Date(hitAt).toISOString() : null,
      atReset,
    });
  }
  return { windows: out, quota, asOf: new Date(now).toISOString() };
}
