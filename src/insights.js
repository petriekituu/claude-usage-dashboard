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

  // 5b. Tools whose output fills the context.
  const toolOut = (s.tools || []).reduce((a, t) => a + t.outputTokens, 0);
  if (toolOut > 50_000) {
    const t = s.tools[0];
    const share = t.outputTokens / toolOut;
    const avg = t.outputTokens / t.calls;
    const advice = {
      Read: 'Ask Claude to read the part of a file it needs (a function, or a line range) rather than whole files, and keep generated files and lockfiles out of its way with a Read deny rule in .claude/settings.json.',
      Bash: 'Long command output (test runs, builds, logs) lands in the context in full. Ask for quiet flags, or pipe through tail, head or grep, for example "run the tests and show only failures".',
      Grep: 'Broad searches return many matches. Narrow the path or file type, or ask for file names only first.',
      WebFetch: 'Whole web pages are large. Ask for the specific section or answer you need from the page.',
    }[t.tool] || (t.tool.startsWith('MCP:')
      ? 'This MCP server returns large results. Check whether it has options to return fewer fields or rows, and turn off servers you are not using in a project.'
      : 'Look at what this tool returns and whether a narrower request would do.');
    out.push({
      kind: share > 0.35 && avg > 1500 ? 'tip' : 'info',
      title: `${t.tool} output added ${fmtK(t.outputTokens)} tokens (${pct(share)} of all tool output)`,
      detail: `${t.calls} calls, about ${fmtK(avg)} tokens each. Everything a tool returns stays in the conversation and is re-read on every later reply until you /clear or /compact. ${advice}`,
    });
  }

  // 5c. Tools that fail often: every failed call is a wasted round trip.
  const failing = (s.tools || [])
    .filter((t) => t.calls >= 20 && t.errors / t.calls >= 0.1)
    .sort((a, b) => b.errors / b.calls - a.errors / a.calls)[0];
  if (failing) {
    out.push({
      kind: 'tip',
      title: `${failing.tool} calls fail ${pct(failing.errors / failing.calls)} of the time (${failing.errors} of ${failing.calls})`,
      detail: `Each failure costs a reply that re-reads the whole conversation, then a retry. ${
        failing.tool === 'PowerShell' || failing.tool === 'Bash'
          ? 'Common causes are commands written for the other shell, or a missing tool or path. A line in CLAUDE.md saying which shell and tools this machine has (for example "Windows, use PowerShell syntax, Node 24") prevents most of these.'
          : 'Check what the errors say; a note in CLAUDE.md about how to use this tool on your machine usually prevents repeats.'
      }`,
    });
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
