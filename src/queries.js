// Builds the numbers the dashboard shows for one time range and filter.
import { buildInsights } from './insights.js';
import { quotaEstimate } from './quota.js';

export const RANGES = {
  day: { ms: 864e5, bucket: 'hour' },
  week: { ms: 7 * 864e5, bucket: 'day' },
  month: { ms: 30 * 864e5, bucket: 'day' },
  '3month': { ms: 91 * 864e5, bucket: 'week' },
  year: { ms: 365 * 864e5, bucket: 'month' },
};

// Every bucket key in the range, so quiet days show as zero instead of disappearing.
export function bucketKeys(bucket, fromMs, toMs, tzMin) {
  const pad = (n) => String(n).padStart(2, '0');
  const key = (d) => {
    const ymd = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    if (bucket === 'hour') return `${ymd} ${pad(d.getUTCHours())}:00`;
    if (bucket === 'day') return ymd;
    if (bucket === 'week') {
      const m = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 864e5);
      return `${m.getUTCFullYear()}-${pad(m.getUTCMonth() + 1)}-${pad(m.getUTCDate())}`;
    }
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
  };
  const step = bucket === 'hour' ? 36e5 : 864e5;
  const keys = new Set();
  for (let t = fromMs; t <= toMs; t += step) keys.add(key(new Date(t + tzMin * 60000)));
  keys.add(key(new Date(toMs + tzMin * 60000)));
  return [...keys];
}

function bucketExpr(bucket, tzMin) {
  const local = `datetime(ts, '${tzMin >= 0 ? '+' : ''}${tzMin} minutes')`;
  switch (bucket) {
    case 'hour':
      return `strftime('%Y-%m-%d %H:00', ${local})`;
    case 'day':
      return `strftime('%Y-%m-%d', ${local})`;
    case 'week': // Monday of the week
      return `date(${local}, '-' || ((CAST(strftime('%w', ${local}) AS INTEGER) + 6) % 7) || ' days')`;
    default:
      return `strftime('%Y-%m', ${local})`;
  }
}

/**
 * @param {object} q
 * @param {string} q.range day|week|month|3month|year
 * @param {string} [q.source] all|code|chat
 * @param {string} [q.project] Claude Code working folder
 * @param {string} [q.group] chat group id, or "none" for ungrouped chats
 * @param {string} [q.chat] one chat uuid
 * @param {number} [q.tz] minutes east of UTC (browser's -getTimezoneOffset())
 * @param {number} [q.now] for tests
 */
export function summary(db, q) {
  const r = RANGES[q.range] || RANGES.month;
  const now = q.now ?? Date.now();
  const tz = Math.max(-840, Math.min(840, Math.round(Number(q.tz) || 0)));
  const from = new Date(now - r.ms).toISOString();
  const prevFrom = new Date(now - 2 * r.ms).toISOString();
  const to = new Date(now).toISOString();

  const chatFilter = Boolean(q.group || q.chat);
  const wantCode = (q.source || 'all') !== 'chat' && !chatFilter;
  const wantChat = (q.source || 'all') !== 'code' && !q.project;

  // ----- Claude Code -----
  const codeWhere = ['ts >= ? AND ts < ?'];
  const codeArgs = [];
  if (q.project) {
    codeWhere.push('project = ?');
    codeArgs.push(q.project);
  }
  const cw = codeWhere.join(' AND ');
  const codeTotals = (a, b) =>
    db
      .prepare(
        `SELECT COUNT(*) AS replies, COUNT(DISTINCT session_id) AS sessions,
          COALESCE(SUM(input),0) AS input, COALESCE(SUM(output),0) AS output,
          COALESCE(SUM(cache_write_5m + cache_write_1h),0) AS cacheWrite, COALESCE(SUM(cache_read),0) AS cacheRead,
          COALESCE(SUM(cost),0) AS cost
         FROM code_messages WHERE ${cw}`
      )
      .get(a, b, ...codeArgs);

  // ----- Chats -----
  const chatWhere = ['t.ts >= ? AND t.ts < ?'];
  const chatArgs = [];
  if (q.chat) {
    chatWhere.push('t.chat_uuid = ?');
    chatArgs.push(q.chat);
  } else if (q.group === 'none') {
    chatWhere.push("t.chat_uuid NOT IN (SELECT chat_uuid FROM chat_group_members WHERE status = 'member')");
  } else if (q.group) {
    chatWhere.push("t.chat_uuid IN (SELECT chat_uuid FROM chat_group_members WHERE group_id = ? AND status = 'member')");
    chatArgs.push(Number(q.group));
  }
  const chw = chatWhere.join(' AND ');
  const chatTotals = (a, b) =>
    db
      .prepare(
        `SELECT COUNT(*) AS replies, COUNT(DISTINCT t.chat_uuid) AS chats,
          COALESCE(SUM(t.est_input),0) AS input, COALESCE(SUM(t.est_output),0) AS output,
          COALESCE(SUM(t.est_cost),0) AS cost
         FROM chat_turns t WHERE ${chw}`
      )
      .get(a, b, ...chatArgs);

  const empty = { replies: 0, sessions: 0, chats: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };
  const totals = {
    code: wantCode ? codeTotals(from, to) : { ...empty },
    chat: wantChat ? chatTotals(from, to) : { ...empty },
  };
  const previous = {
    code: wantCode ? codeTotals(prevFrom, from) : { ...empty },
    chat: wantChat ? chatTotals(prevFrom, from) : { ...empty },
  };

  // ----- Time series -----
  const b = bucketExpr(r.bucket, tz);
  const series = new Map();
  for (const k of bucketKeys(r.bucket, now - r.ms, now, tz)) series.set(k, { bucket: k, codeCost: 0, chatCost: 0, codeTokens: 0, chatTokens: 0 });
  const slot = (k) => {
    if (!series.has(k)) series.set(k, { bucket: k, codeCost: 0, chatCost: 0, codeTokens: 0, chatTokens: 0 });
    return series.get(k);
  };
  if (wantCode) {
    for (const row of db
      .prepare(
        `SELECT ${b} AS k, SUM(cost) AS cost, SUM(input + output + cache_write_5m + cache_write_1h + cache_read) AS tokens
         FROM code_messages WHERE ${cw} GROUP BY k`
      )
      .all(from, to, ...codeArgs)) {
      const s = slot(row.k);
      s.codeCost = row.cost || 0;
      s.codeTokens = row.tokens || 0;
    }
  }
  if (wantChat) {
    const tb = b.replaceAll('ts', 't.ts');
    for (const row of db
      .prepare(
        `SELECT ${tb} AS k, SUM(t.est_cost) AS cost, SUM(t.est_input + t.est_output) AS tokens FROM chat_turns t WHERE ${chw} GROUP BY k`
      )
      .all(from, to, ...chatArgs)) {
      const s = slot(row.k);
      s.chatCost = row.cost || 0;
      s.chatTokens = row.tokens || 0;
    }
  }

  // ----- Breakdowns -----
  const byProject = wantCode
    ? db
        .prepare(
          `SELECT project, SUM(cost) AS cost, SUM(input + output + cache_write_5m + cache_write_1h + cache_read) AS tokens,
            COUNT(DISTINCT session_id) AS sessions
           FROM code_messages WHERE ${cw} GROUP BY project ORDER BY cost DESC`
        )
        .all(from, to, ...codeArgs)
    : [];

  const bySurface = [];
  if (wantCode) {
    bySurface.push(
      ...db
        .prepare(
          `SELECT 'Claude Code: ' || surface AS surface, SUM(cost) AS cost,
            SUM(input + output + cache_write_5m + cache_write_1h + cache_read) AS tokens, 0 AS estimated
           FROM code_messages WHERE ${cw} GROUP BY surface ORDER BY cost DESC`
        )
        .all(from, to, ...codeArgs)
    );
  }
  if (wantChat && totals.chat.replies) {
    bySurface.push({
      surface: 'Chat: claude.ai and desktop app',
      cost: totals.chat.cost,
      tokens: totals.chat.input + totals.chat.output,
      estimated: 1,
    });
  }

  const byModel = wantCode
    ? db
        .prepare(
          `SELECT model, SUM(cost) AS cost, SUM(output) AS output, COUNT(*) AS replies
           FROM code_messages WHERE ${cw} GROUP BY model ORDER BY cost DESC`
        )
        .all(from, to, ...codeArgs)
    : [];

  const byGroup = wantChat
    ? db
        .prepare(
          `SELECT COALESCE(g.id, 'none') AS id, COALESCE(g.name, 'Ungrouped') AS name,
            SUM(t.est_cost) AS cost, SUM(t.est_input + t.est_output) AS tokens, COUNT(DISTINCT t.chat_uuid) AS chats
           FROM chat_turns t
           LEFT JOIN chat_group_members m ON m.chat_uuid = t.chat_uuid AND m.status = 'member'
           LEFT JOIN chat_groups g ON g.id = m.group_id
           WHERE ${chw} GROUP BY 1, 2 ORDER BY cost DESC`
        )
        .all(from, to, ...chatArgs)
    : [];

  const topSessions = wantCode
    ? db
        .prepare(
          `SELECT m.session_id, m.project, s.title, SUM(m.cost) AS cost, COUNT(*) AS replies,
            MIN(m.ts) AS started, MAX(m.ts) AS ended,
            MAX(m.input + m.cache_write_5m + m.cache_write_1h + m.cache_read) AS peakContext,
            SUM(m.cache_read) AS cacheRead, SUM(m.input + m.cache_write_5m + m.cache_write_1h + m.cache_read) AS allInput,
            GROUP_CONCAT(DISTINCT m.model) AS models
           FROM code_messages m LEFT JOIN code_sessions s ON s.session_id = m.session_id
           WHERE ${cw.replaceAll('ts', 'm.ts').replace('project', 'm.project')}
           GROUP BY m.session_id ORDER BY cost DESC LIMIT 15`
        )
        .all(from, to, ...codeArgs)
    : [];

  const topChats = wantChat
    ? db
        .prepare(
          `SELECT c.uuid, c.name, g.name AS groupName, SUM(t.est_cost) AS cost, COUNT(*) AS replies,
            MAX(t.est_input) AS peakContext
           FROM chat_turns t JOIN chats c ON c.uuid = t.chat_uuid
           LEFT JOIN chat_group_members m ON m.chat_uuid = c.uuid AND m.status = 'member'
           LEFT JOIN chat_groups g ON g.id = m.group_id
           WHERE ${chw} GROUP BY c.uuid ORDER BY cost DESC LIMIT 15`
        )
        .all(from, to, ...chatArgs)
    : [];

  // Tool calls: how often each tool ran and how much its output added to the conversation.
  let tools = [];
  if (wantCode) {
    const detail = db
      .prepare(
        `SELECT tool, tool_group AS grp, COUNT(*) AS calls, SUM(output_tokens) AS outputTokens,
          SUM(input_tokens) AS inputTokens, SUM(is_error) AS errors, MAX(output_tokens) AS largest
         FROM tool_calls WHERE ${cw} GROUP BY tool`
      )
      .all(from, to, ...codeArgs);
    const groups = new Map();
    for (const t of detail) {
      if (!groups.has(t.grp)) groups.set(t.grp, { tool: t.grp, calls: 0, outputTokens: 0, inputTokens: 0, errors: 0, largest: 0, parts: [] });
      const g = groups.get(t.grp);
      g.calls += t.calls;
      g.outputTokens += t.outputTokens || 0;
      g.inputTokens += t.inputTokens || 0;
      g.errors += t.errors || 0;
      g.largest = Math.max(g.largest, t.largest || 0);
      if (t.grp !== t.tool) g.parts.push(t);
    }
    tools = [...groups.values()]
      .map((g) => ({ ...g, parts: g.parts.sort((a, b) => b.outputTokens - a.outputTokens) }))
      .sort((a, b) => b.outputTokens - a.outputTokens || b.calls - a.calls);
  }

  const quota = quotaEstimate(db, now);
  const filtered = Boolean(q.project || q.group || q.chat || (q.source && q.source !== 'all'));
  const result = {
    range: q.range,
    quota: { ...quota, weeksInRange: r.ms / (7 * 864e5) },
    filtered,
    from,
    to,
    bucket: r.bucket,
    totals,
    previous,
    series: [...series.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
    byProject,
    bySurface,
    byModel,
    byGroup,
    topSessions,
    topChats,
    tools,
  };
  result.insights = buildInsights(result);
  return result;
}

export function filters(db) {
  return {
    projects: db
      .prepare('SELECT project, SUM(cost) AS cost FROM code_messages GROUP BY project ORDER BY cost DESC')
      .all(),
    groups: db.prepare('SELECT id, name FROM chat_groups ORDER BY name COLLATE NOCASE').all(),
    chats: db
      .prepare(
        `SELECT c.uuid, c.name, m.group_id FROM chats c
         LEFT JOIN chat_group_members m ON m.chat_uuid = c.uuid AND m.status = 'member'
         ORDER BY c.updated_at DESC`
      )
      .all(),
    dataRange: {
      code: db.prepare('SELECT MIN(ts) AS first, MAX(ts) AS last, COUNT(*) AS n FROM code_messages').get(),
      chat: db.prepare('SELECT MIN(ts) AS first, MAX(ts) AS last, COUNT(*) AS n FROM chat_turns').get(),
    },
  };
}
