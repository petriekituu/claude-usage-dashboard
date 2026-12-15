// Works out how big your plan's limits are, in API-equivalent dollars, so any
// usage can also be shown as a percentage of your plan limit.
//
// Anthropic doesn't publish limits as token counts. They change with the
// model and over time. Instead, every time the app reads your live limit
// usage (for example "weekly: 40% used"), it also adds up what you used in that
// same window. 40% used for $20 of usage means the whole weekly limit is about
// $50. The estimate is the median of many such readings, so one odd reading
// doesn't throw it off. You can also type in your own figure.
import { getSetting } from './db.js';

const WINDOWS = {
  five_hour: 5 * 3600e3,
  seven_day: 7 * 864e5,
};
const MIN_UTILIZATION = 5; // readings below 5% are too noisy to scale up
const SAMPLE_DAYS = 30;

export function ensureQuotaSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS plan_snapshots (
    ts TEXT NOT NULL,
    window TEXT NOT NULL,
    utilization REAL NOT NULL,   -- percent, 0-100
    resets_at TEXT,
    used_cost REAL NOT NULL      -- API-equivalent $ used inside that window, from local data
  )`);
}

/** Dollars used between two ISO times: exact Claude Code plus estimated chats. */
export function usedBetween(db, from, to) {
  const code = db.prepare('SELECT COALESCE(SUM(cost),0) AS c FROM code_messages WHERE ts >= ? AND ts < ?').get(from, to).c;
  const chat = db.prepare('SELECT COALESCE(SUM(est_cost),0) AS c FROM chat_turns WHERE ts >= ? AND ts < ?').get(from, to).c;
  return code + chat;
}

/** Stores one reading per window from a successful fetchPlanLimits() result. */
export function recordSnapshot(db, limits, now = Date.now()) {
  if (!limits?.ok) return 0;
  ensureQuotaSchema(db);
  const ins = db.prepare('INSERT INTO plan_snapshots(ts, window, utilization, resets_at, used_cost) VALUES (?, ?, ?, ?, ?)');
  let n = 0;
  for (const w of limits.windows) {
    const len = WINDOWS[w.key];
    if (!len || !w.resetsAt) continue;
    const start = new Date(Date.parse(w.resetsAt) - len).toISOString();
    const nowIso = new Date(now).toISOString();
    ins.run(nowIso, w.key, w.utilization, w.resetsAt, usedBetween(db, start, nowIso));
    n++;
  }
  return n;
}

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * @returns {{weeklyUsd:number|null, fiveHourUsd:number|null, source:'manual'|'calibrated'|null, samples:number, plan:string}}
 */
export function quotaEstimate(db, now = Date.now()) {
  ensureQuotaSchema(db);
  const plan = getSetting(db, 'plan', 'pro');
  const since = new Date(now - SAMPLE_DAYS * 864e5).toISOString();
  const est = (window) => {
    const rows = db
      .prepare('SELECT utilization, used_cost FROM plan_snapshots WHERE window = ? AND ts >= ? AND utilization >= ? AND used_cost > 0')
      .all(window, since, MIN_UTILIZATION);
    return { value: median(rows.map((r) => r.used_cost / (r.utilization / 100))), samples: rows.length };
  };
  const weekly = est('seven_day');
  const five = est('five_hour');
  const manual = Number(getSetting(db, 'weekly_quota_usd', 0)) || null;
  return {
    plan,
    weeklyUsd: manual ?? weekly.value,
    fiveHourUsd: five.value,
    calibratedWeeklyUsd: weekly.value,
    source: manual ? 'manual' : weekly.value ? 'calibrated' : null,
    samples: weekly.samples,
  };
}
