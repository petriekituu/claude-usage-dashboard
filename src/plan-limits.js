// Optional: reads your plan's 5-hour and weekly usage, the same numbers
// Claude Code's /usage screen shows. This endpoint is not documented by
// Anthropic and may change. It is off until you turn it on in the dashboard.
// Your Claude Code login token is read from disk and sent only to
// api.anthropic.com. This app never refreshes or changes the token.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const URL = 'https://api.anthropic.com/api/oauth/usage';

function readToken() {
  const dirs = [process.env.CLAUDE_CONFIG_DIR, join(homedir(), '.claude')].filter(Boolean);
  for (const d of dirs) {
    const f = join(d, '.credentials.json');
    if (!existsSync(f)) continue;
    try {
      const j = JSON.parse(readFileSync(f, 'utf8'));
      const o = j.claudeAiOauth;
      if (o?.accessToken) return { token: o.accessToken, expiresAt: o.expiresAt };
    } catch {
      /* fall through */
    }
  }
  return null;
}

const LABELS = {
  five_hour: '5-hour window',
  seven_day: 'Weekly (all models)',
  seven_day_opus: 'Weekly (Opus)',
  seven_day_sonnet: 'Weekly (Sonnet)',
};

export async function fetchPlanLimits() {
  const cred = readToken();
  if (!cred) {
    return { ok: false, message: 'No Claude Code login found on this computer. Sign in to Claude Code once, then try again.' };
  }
  // The stored expiry time is often stale while Claude Code keeps working, so
  // try the request and only call the login expired if Anthropic says so.
  let res;
  try {
    res = await fetch(URL, {
      headers: { Authorization: `Bearer ${cred.token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    return { ok: false, message: `Couldn't reach Anthropic: ${e.message}` };
  }
  if (res.status === 401) {
    return { ok: false, message: 'Your Claude Code login on this computer has expired. Run any command in Claude Code (or type /login), then this updates within a minute.' };
  }
  if (!res.ok) return { ok: false, message: `Anthropic answered ${res.status}. The endpoint may have changed.` };
  const j = await res.json();
  const windows = [];
  for (const [key, v] of Object.entries(j)) {
    if (v && typeof v === 'object' && typeof v.utilization === 'number') {
      windows.push({ key, label: LABELS[key] || key.replaceAll('_', ' '), utilization: v.utilization, resetsAt: v.resets_at });
    }
  }
  return { ok: true, windows, fetchedAt: new Date().toISOString() };
}
