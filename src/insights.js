// Turns the numbers for the selected range into tips. Each tip shows the
// number it is based on, so you can judge it yourself.

const fmtK = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${Math.round(n)}`);
const pct = (x) => `${Math.round(x * 100)}%`;
const short = (p) => (p || '').split(/[\\/]/).filter(Boolean).slice(-2).join('/') || p;

export function buildInsights(s) {
  const out = [];
  const code = s.totals.code;
  const chat = s.totals.chat;

  // 1. Trend versus the previous period of the same length.
  const now = code.cost + chat.cost;
  const before = s.previous.code.cost + s.previous.chat.cost;
  if (before > 0 && now > 0) {
    const change = (now - before) / before;
    if (Math.abs(change) >= 0.25) {
      out.push({
        kind: 'info',
        title: `Usage is ${change > 0 ? 'up' : 'down'} ${pct(Math.abs(change))} on the previous period`,
        detail: `$${now.toFixed(2)} API-equivalent now versus $${before.toFixed(2)} before.`,
      });
    }
  }

  // 1b. Plan limit pace.
  const q = s.quota;
  if (q?.weeklyUsd && now > 0 && !s.filtered) {
    const perWeek = (now / q.weeklyUsd / Math.max(q.weeksInRange, 1 / 7)) * 100;
    const busy = perWeek >= 85;
    out.push({
      kind: busy ? 'tip' : 'info',
      title:
        q.weeksInRange >= 1
          ? `You used about ${Math.round(perWeek)}% of your weekly limit per week`
          : `This ${s.range === 'day' ? 'day' : 'period'} used about ${Math.round((now / q.weeklyUsd) * 100)}% of a weekly limit`,
      detail: busy
        ? 'At this pace you are likely to hit the weekly limit. The tips below cut the most usage; switching routine Claude Code work to Sonnet stretches the limit the furthest.'
        : `Based on a weekly limit of about $${q.weeklyUsd.toFixed(0)} in API-equivalent usage (${q.source === 'manual' ? 'the figure you entered' : `estimated from ${q.samples} plan-limit readings`}).`,
    });
  }

  // 2. Cache hit rate in Claude Code.
  const allIn = code.input + code.cacheWrite + code.cacheRead;
  if (allIn > 200_000) {
    const hit = code.cacheRead / allIn;
    if (hit < 0.7) {
      out.push({
        kind: 'tip',
        title: `Only ${pct(hit)} of Claude Code input came from cache`,
        detail:
          'Cached input costs a tenth of fresh input and counts far less against plan limits. Things that break the cache: switching models mid-session, editing CLAUDE.md or MCP settings during a session, and long pauses between messages. Keep one model per session and finish a task before stepping away.',
      });
    }
    if (code.cacheWrite > code.cacheRead * 0.5 && code.cacheWrite > 100_000) {
      out.push({
        kind: 'tip',
        title: `Lots of cache rewriting: ${fmtK(code.cacheWrite)} written vs ${fmtK(code.cacheRead)} reused`,
        detail:
          'Each write costs more than plain input. Many short sessions that each load the same large context cause this. Resuming a session (claude --continue) instead of starting fresh for follow-ups reuses what is already cached.',
      });
    }
  }

  // 3. Very large contexts in Claude Code sessions.
  const big = s.topSessions.filter((x) => x.peakContext > 150_000);
  if (big.length) {
    const worst = big[0];
    out.push({
      kind: 'tip',
      title: `${big.length} of your top sessions grew past 150k tokens of context`,
      detail: `"${worst.title || short(worst.project)}" peaked at ${fmtK(worst.peakContext)} tokens, and every reply re-reads all of it. Very long contexts also make answers less focused. Run /clear between unrelated tasks, /compact when a task runs long, and keep CLAUDE.md short.`,
    });
  }

  // 4. Model mix.
  const totalModelCost = s.byModel.reduce((a, m) => a + (m.cost || 0), 0);
  const heavy = s.byModel.filter((m) => /opus|fable|mythos/.test(m.model || ''));
  const heavyCost = heavy.reduce((a, m) => a + (m.cost || 0), 0);
  const heavyReplies = heavy.reduce((a, m) => a + m.replies, 0);
  const heavyOut = heavy.reduce((a, m) => a + m.output, 0);
  if (totalModelCost > 0 && heavyCost / totalModelCost > 0.8 && heavyReplies > 50 && heavyOut / heavyReplies < 400) {
    out.push({
      kind: 'tip',
      title: `${pct(heavyCost / totalModelCost)} of Claude Code usage is on the largest models`,
      detail: `Average reply is ${Math.round(heavyOut / heavyReplies)} output tokens, so much of this is routine work like edits, searches and small fixes. Sonnet handles those well for a fraction of the limit. Try /model sonnet for routine work and keep Opus for planning and hard bugs.`,
    });
  }

  // 5. One project dominating.
  if (s.byProject.length > 1 && code.cost > 0) {
    const top = s.byProject[0];
    const share = top.cost / code.cost;
    if (share > 0.5) {
      out.push({
        kind: 'info',
        title: `${short(top.project)} accounts for ${pct(share)} of Claude Code usage`,
        detail: `${top.sessions} sessions, ${fmtK(top.tokens)} tokens. Tips in this list help most there. A short, specific CLAUDE.md in that project saves Claude from rediscovering the codebase each session.`,
      });
    }
  }

  // 6. Long chats in claude.ai.
  const longChats = s.topChats.filter((c) => c.peakContext > 40_000 || c.replies > 40);
  if (longChats.length) {
    const c = longChats[0];
    out.push({
      kind: 'tip',
      title: `${longChats.length} chat${longChats.length > 1 ? 's' : ''} ran very long`,
      detail: `"${c.name}" reached about ${fmtK(c.peakContext)} tokens over ${c.replies} replies, and each reply re-reads the whole chat. When a topic shifts, ask Claude for a summary and start a new chat with it, or put reference material in a claude.ai Project so it's loaded efficiently.`,
    });
  }

  // 7. Recurring topic groups.
  const groups = s.byGroup.filter((g) => g.id !== 'none' && g.chats >= 4);
  if (groups.length) {
    const g = groups[0];
    out.push({
      kind: 'tip',
      title: `You keep coming back to "${g.name}" (${g.chats} chats)`,
      detail:
        'For a recurring topic, a claude.ai Project with your standing details (your process, prices, templates) means you stop re-explaining them in every chat, which saves tokens and gives more consistent answers.',
    });
  }

  if (!out.length && now > 0) {
    out.push({ kind: 'info', title: 'Nothing stands out for this range', detail: 'Try a longer range for more patterns.' });
  }
  return out;
}
