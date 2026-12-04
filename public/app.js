// Dashboard front end. No build step: plain modules and Chart.js.
/* global Chart */

const state = {
  range: 'month',
  source: 'all',
  filter: '', // '', 'project:<path>', 'group:<id>', 'group:none', 'chat:<uuid>'
  chatInGroup: '',
  metric: 'cost',
  unit: 'usd', // usd or pct (percent of the weekly plan limit)
  data: null,
  filters: null,
};
let chart;

// ---------- helpers ----------
const $ = (s) => document.querySelector(s);
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null) n.append(k instanceof Node ? k : String(k));
  return n;
}
const money = (x) =>
  x >= 100 ? `$${Math.round(x).toLocaleString()}` : x > 0 && x < 0.1 ? `$${x.toFixed(3)}` : `$${(x || 0).toFixed(2)}`;
const tokens = (n) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${Math.round(n || 0)}`;
const pctText = (p) => (p >= 10 ? `${Math.round(p)}%` : p >= 0.1 ? `${p.toFixed(1)}%` : p > 0 ? '<0.1%' : '0%');
const weeklyUsd = () => state.data?.quota?.weeklyUsd || null;
// Formats an API-equivalent dollar amount in the unit the person picked.
const usage = (x) => (state.unit === 'pct' && weeklyUsd() ? pctText(((x || 0) / weeklyUsd()) * 100) : money(x));
const shortPath = (p) => (p || '').split(/[\\/]/).filter(Boolean).slice(-2).join('/') || p;
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}
const post = (path, body, method = 'POST') =>
  api(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), 3500);
}

function segmented(id, key, onChange) {
  const box = $(id);
  box.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    for (const x of box.children) x.classList.toggle('on', x === b);
    state[key] = b.dataset.v;
    onChange();
  });
}

// ---------- tabs ----------
function showTab(name) {
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const s of document.querySelectorAll('.tab')) s.hidden = s.id !== `tab-${name}`;
  if (name === 'groups') renderGroups();
  if (name === 'settings') renderSettings();
  if (name === 'dashboard') refresh();
}
document.querySelector('.tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) showTab(b.dataset.tab);
});
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-goto]');
  if (a) {
    e.preventDefault();
    showTab(a.dataset.goto);
  }
});

// ---------- filters ----------
async function loadFilters() {
  state.filters = await api('/api/filters');
  const f = state.filters;
  const sel = $('#filter');
  sel.replaceChildren(el('option', { value: '' }, 'All projects and chats'));
  if (f.projects.length) {
    sel.append(
      el('optgroup', { label: 'Claude Code projects' }, f.projects.map((p) => el('option', { value: `project:${p.project}` }, shortPath(p.project))))
    );
  }
  if (f.chats.length) {
    sel.append(
      el(
        'optgroup',
        { label: 'Chat groups' },
        f.groups.map((g) => el('option', { value: `group:${g.id}` }, g.name)),
        el('option', { value: 'group:none' }, 'Ungrouped chats')
      )
    );
    sel.append(el('optgroup', { label: 'Single chats' }, f.chats.map((c) => el('option', { value: `chat:${c.uuid}` }, c.name))));
  }
  if ([...sel.options].some((o) => o.value === state.filter)) sel.value = state.filter;
  else state.filter = '';
  updateChatInGroup();
}

function updateChatInGroup() {
  const wrap = $('#chat-in-group-wrap');
  const sel = $('#chat-in-group');
  if (!state.filter.startsWith('group:')) {
    wrap.hidden = true;
    state.chatInGroup = '';
    return;
  }
  const gid = state.filter.slice(6);
  const chats = state.filters.chats.filter((c) => (gid === 'none' ? c.group_id == null : String(c.group_id) === gid));
  sel.replaceChildren(el('option', { value: '' }, `Whole group (${chats.length})`), chats.map((c) => el('option', { value: c.uuid }, c.name)));
  sel.value = chats.some((c) => c.uuid === state.chatInGroup) ? state.chatInGroup : '';
  state.chatInGroup = sel.value;
  wrap.hidden = false;
}

$('#filter').addEventListener('change', (e) => {
  state.filter = e.target.value;
  state.chatInGroup = '';
  updateChatInGroup();
  refresh();
});
$('#chat-in-group').addEventListener('change', (e) => {
  state.chatInGroup = e.target.value;
  refresh();
});

function setFilter(value) {
  state.filter = value;
  state.chatInGroup = '';
  $('#filter').value = value;
  updateChatInGroup();
  refresh();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ---------- dashboard ----------
async function refresh() {
  const p = new URLSearchParams({ range: state.range, source: state.source, tz: String(-new Date().getTimezoneOffset()) });
  if (state.chatInGroup) p.set('chat', state.chatInGroup);
  else if (state.filter) {
    const [k, ...rest] = state.filter.split(':');
    p.set(k, rest.join(':'));
  }
  try {
    state.data = await api(`/api/summary?${p}`);
  } catch (e) {
    toast(e.message);
    return;
  }
  render();
}

function delta(now, before) {
  if (!before) return null;
  const c = (now - before) / before;
  return el('span', { class: `delta ${c > 0 ? 'up' : 'down'}` }, `${c > 0 ? '▲' : '▼'} ${Math.abs(Math.round(c * 100))}% vs previous`);
}

function render() {
  const d = state.data;
  const { code, chat } = d.totals;
  const pc = d.previous.code;
  const ph = d.previous.chat;
  const hasData = state.filters.dataRange.code.n + state.filters.dataRange.chat.n > 0;
  $('#empty').hidden = hasData;

  const cost = code.cost + chat.cost;
  const tok = code.input + code.output + code.cacheWrite + code.cacheRead + chat.input + chat.output;
  const cacheIn = code.input + code.cacheWrite + code.cacheRead;
  const q = d.quota;
  const quotaTile = q.weeklyUsd
    ? kpi(
        `% of ${planName(q.plan)} weekly limit`,
        pctText((cost / q.weeklyUsd) * 100),
        delta(cost, pc.cost + ph.cost),
        q.weeksInRange > 1 ? `about ${pctText((cost / q.weeklyUsd / q.weeksInRange) * 100)} per week` : `limit ≈ ${money(q.weeklyUsd)} of API-equivalent usage`
      )
    : kpi(`% of ${planName(q.plan)} limit`, '–', null, el('a', { href: '#', 'data-goto': 'settings' }, 'Turn on plan limits to measure this'));
  $('#kpis').replaceChildren(
    kpi('API-equivalent usage', money(cost), delta(cost, pc.cost + ph.cost), chat.cost ? `${money(chat.cost)} of it estimated from chats` : null),
    quotaTile,
    kpi('Tokens', tokens(tok), delta(tok, pc.input + pc.output + pc.cacheWrite + pc.cacheRead + ph.input + ph.output), `${tokens(code.output + chat.output)} written by Claude`),
    kpi('Claude Code', `${code.sessions} sessions`, null, `${code.replies.toLocaleString()} replies · ${cacheIn ? Math.round((code.cacheRead / cacheIn) * 100) : 0}% from cache`),
    kpi('Chats', `${chat.chats} chats`, null, `${chat.replies.toLocaleString()} replies (estimated tokens)`)
  );

  renderChart(d);

  $('#insights').replaceChildren(
    ...(d.insights.length ? d.insights : [{ kind: 'info', title: 'No usage in this range', detail: '' }]).map((i) =>
      el('li', { class: i.kind }, el('b', {}, i.title), el('span', {}, i.detail))
    )
  );

  bars('#by-project', d.byProject, (r) => shortPath(r.project), 'code', (r) => setFilter(`project:${r.project}`), (r) => r.project);
  bars('#by-group', d.byGroup, (r) => `${r.name} (${r.chats})`, 'chat', (r) => setFilter(`group:${r.id}`));
  bars('#by-surface', d.bySurface, (r) => r.surface + (r.estimated ? ' (est.)' : ''), (r) => (r.estimated ? 'chat' : 'code'));
  bars('#by-model', d.byModel, (r) => r.model, 'code');

  $('#top-sessions').replaceChildren(
    d.topSessions.length
      ? el(
          'table',
          {},
          el('thead', {}, el('tr', {}, ['Session', 'Project', 'Started', 'Replies', 'Peak context', 'From cache', 'Usage'].map((h, i) => el('th', { class: i >= 3 ? 'num' : null }, h)))),
          el(
            'tbody',
            {},
            d.topSessions.map((s) =>
              el(
                'tr',
                {},
                el('td', { class: 'title' }, s.title || s.session_id.slice(0, 8)),
                el('td', { title: s.project }, shortPath(s.project)),
                el('td', {}, fmtDate(s.started)),
                el('td', { class: 'num' }, s.replies),
                el('td', { class: 'num' }, tokens(s.peakContext)),
                el('td', { class: 'num' }, s.allInput ? `${Math.round((s.cacheRead / s.allInput) * 100)}%` : '–'),
                el('td', { class: 'num' }, usage(s.cost))
              )
            )
          )
        )
      : el('p', { class: 'hint' }, 'No Claude Code sessions in this range.')
  );

  $('#top-chats').replaceChildren(
    d.topChats.length
      ? el(
          'table',
          {},
          el('thead', {}, el('tr', {}, ['Chat', 'Group', 'Replies', 'Peak length', 'Usage'].map((h, i) => el('th', { class: i >= 2 ? 'num' : null }, h)))),
          el(
            'tbody',
            {},
            d.topChats.map((c) =>
              el(
                'tr',
                {},
                el('td', { class: 'title' }, el('a', { href: '#', onclick: (e) => (e.preventDefault(), setFilter(`chat:${c.uuid}`)) }, c.name)),
                el('td', {}, c.groupName || '–'),
                el('td', { class: 'num' }, c.replies),
                el('td', { class: 'num' }, tokens(c.peakContext)),
                el('td', { class: 'num' }, usage(c.cost))
              )
            )
          )
        )
      : el('p', { class: 'hint' }, state.filters.dataRange.chat.n ? 'No chats in this range.' : 'Import your claude.ai export to see chats.')
  );

  renderTools(d);
  renderLive();
}

function planName(p) {
  return { pro: 'Pro', max5: 'Max 5x', max20: 'Max 20x' }[p] || 'plan';
}

function kpi(label, value, deltaNode, sub) {
  return el('div', { class: 'kpi' }, el('div', { class: 'label' }, label), el('div', { class: 'value' }, value), deltaNode, sub ? el('div', { class: 'sub' }, sub) : null);
}

function bars(sel, rows, name, kind, onClick, title) {
  const box = $(sel);
  const visible = rows.filter((r) => (r.cost || 0) > 0 || (r.tokens || 0) > 0).slice(0, 12);
  if (!visible.length) return box.replaceChildren(el('p', { class: 'empty-note hint' }, 'Nothing in this range.'));
  const max = Math.max(...visible.map((r) => r.cost || 0), 1e-9);
  box.replaceChildren(
    ...visible.map((r) => {
      const k = typeof kind === 'function' ? kind(r) : kind;
      return el(
        'div',
        {
          class: `row${onClick ? ' click' : ''}`,
          title: title ? title(r) : null,
          onclick: onClick ? () => onClick(r) : null,
          role: onClick ? 'button' : null,
          tabindex: onClick ? '0' : null,
          onkeydown: onClick ? (e) => e.key === 'Enter' && onClick(r) : null,
        },
        el('span', { class: 'name' }, name(r)),
        el('span', { class: 'num' }, usage(r.cost || 0)),
        el('div', { class: 'track' }, el('div', { class: `fill ${k}`, style: `width:${((r.cost || 0) / max) * 100}%` }))
      );
    })
  );
}

function css(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function renderChart(d) {
  const labels = d.series.map((s) => s.bucket);
  const isCost = state.metric === 'cost';
  const asPct = isCost && state.unit === 'pct' && weeklyUsd();
  const scale = (v) => (asPct ? (v / weeklyUsd()) * 100 : v);
  const datasets = [];
  if (d.series.some((s) => s.codeCost || s.codeTokens))
    datasets.push({ label: 'Claude Code', data: d.series.map((s) => (isCost ? scale(s.codeCost) : s.codeTokens)), backgroundColor: css('--code') });
  if (d.series.some((s) => s.chatCost || s.chatTokens))
    datasets.push({ label: 'Chats (estimated)', data: d.series.map((s) => (isCost ? scale(s.chatCost) : s.chatTokens)), backgroundColor: css('--chat') });
  const fmt = asPct ? pctText : isCost ? money : tokens;
  const cfg = {
    type: 'bar',
    data: { labels, datasets },
    options: {
      maintainAspectRatio: false,
      animation: false,
      plugins: {
        legend: { labels: { color: css('--muted'), boxWidth: 12 } },
        tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y)}` } },
      },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { color: css('--muted'), maxRotation: 0, autoSkip: true } },
        y: { stacked: true, grid: { color: css('--line') }, ticks: { color: css('--muted'), callback: (v) => fmt(v) } },
      },
    },
  };
  if (chart) chart.destroy();
  chart = new Chart($('#timeline'), cfg);
}

let limitsOn = false;
const clock = (iso) => new Date(iso).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
function inWords(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.round(h / 24)} days`;
}

async function renderLive() {
  const box = $('#live');
  let r;
  try {
    r = await api('/api/live');
  } catch (e) {
    return box.replaceChildren(el('h2', {}, 'Live limits'), el('p', { class: 'hint' }, e.message));
  }
  const now = Date.parse(r.asOf);
  const cols = r.windows.map((w) => {
    if (w.utilization == null) {
      return el(
        'div',
        {},
        el('div', { class: 'label hint' }, w.label),
        el('p', { class: 'hint' }, r.planLimitsOn ? 'No reading for this window yet.' : 'Unknown until plan limits are on. ', r.planLimitsOn ? null : el('a', { href: '#', 'data-goto': 'settings' }, 'Turn them on'))
      );
    }
    const u = w.utilization;
    const forecast = w.ratePerHour == null
      ? el('div', { class: 'hint' }, 'Not enough recent data to estimate your pace yet.')
      : w.hitAt
        ? el('div', { class: 'forecast bad' }, Date.parse(w.hitAt) <= now ? 'Limit reached.' : `At this pace you'll hit the limit ${clock(w.hitAt)} (in ${inWords(Date.parse(w.hitAt) - now)}).`)
        : w.atReset != null
          ? el('div', { class: 'forecast ok' }, `At this pace you'll be at about ${Math.round(w.atReset)}% when it resets ${clock(w.resetsAt)}.`)
          : el('div', { class: 'forecast ok' }, w.ratePerHour > 0 ? `At this pace you'd reach the limit in ${inWords(((100 - u) / w.ratePerHour) * 3600e3)}.` : 'Not using it right now.');
    return el(
      'div',
      {},
      el('div', { class: 'hint' }, w.label, w.live ? '' : ' (estimated from your usage)'),
      el('div', { class: 'live-big' }, `${Math.round(u)}%`, el('span', { class: 'hint' }, ' used')),
      el('div', { class: 'meter' }, el('div', { class: u >= 80 ? 'high' : null, style: `width:${Math.min(100, u)}%` })),
      el(
        'div',
        { class: 'hint' },
        w.ratePerHour != null ? `Pace: ${w.ratePerHour < 1 ? w.ratePerHour.toFixed(2) : w.ratePerHour.toFixed(1)}% per hour over the last ${w.lookbackHours >= 2 ? `${Math.round(w.lookbackHours)} hours` : `${Math.round(w.lookbackHours * 60)} min`}` : '',
        w.ratePerHour != null ? ` (${w.rateSource === 'readings' ? 'from plan-limit readings' : `from your usage, ${money(w.usdPerHour)}/hour`})` : '',
        w.resetsAt ? ` · resets ${clock(w.resetsAt)}` : ''
      ),
      forecast
    );
  });
  box.replaceChildren(
    el('h2', {}, 'Live limits ', el('span', { class: 'hint' }, `updated ${new Date(r.asOf).toLocaleTimeString()}`)),
    r.limitsMessage ? el('p', { class: 'hint' }, r.limitsMessage) : '',
    el('div', { class: 'live-grid' }, cols)
  );
}
setInterval(() => {
  if (!$('#tab-dashboard').hidden && document.visibilityState === 'visible') renderLive();
}, 60e3);

function renderTools(d) {
  const box = $('#tools');
  if (!d.tools?.length) return box.replaceChildren(el('p', { class: 'hint' }, 'No tool calls in this range.'));
  const total = d.tools.reduce((a, t) => a + t.outputTokens, 0) || 1;
  const row = (t, sub) =>
    el(
      'tr',
      { class: sub ? 'sub' : null },
      el('td', {}, sub ? t.tool.replace(/^mcp__.+?__/, '') : t.tool),
      el('td', { class: 'num' }, t.calls.toLocaleString()),
      el('td', { class: 'num' }, tokens(t.outputTokens)),
      el('td', { class: 'num' }, tokens(t.outputTokens / t.calls)),
      el('td', { class: 'num' }, tokens(t.largest)),
      el('td', {}, sub ? '' : el('span', { class: 'share' }, el('span', { style: `width:${(t.outputTokens / total) * 100}%` })), sub ? '' : `${Math.round((t.outputTokens / total) * 100)}%`),
      el('td', { class: 'num' }, t.errors ? String(t.errors) : '–')
    );
  box.replaceChildren(
    el(
      'table',
      {},
      el('thead', {}, el('tr', {}, ['Tool', 'Calls', 'Output added', 'Per call', 'Largest', 'Share of tool output', 'Errors'].map((h, i) => el('th', { class: [1, 2, 3, 4, 6].includes(i) ? 'num' : null }, h)))),
      el('tbody', {}, d.tools.slice(0, 25).flatMap((t) => [row(t, false), ...t.parts.slice(0, 6).map((p) => row(p, true))]))
    )
  );
}

// ---------- groups tab ----------
async function renderGroups() {
  const data = await api('/api/groups');
  const options = [{ id: '', name: 'Ungrouped' }, ...data.groups];
  const moveSelect = (chat, current) =>
    el(
      'select',
      {
        'aria-label': `Move "${chat.name}" to`,
        onchange: async (e) => {
          await post(`/api/chats/${chat.chat_uuid}/move`, { groupId: e.target.value || null });
          renderGroups();
        },
      },
      el('option', { value: '', disabled: true }, 'Move to…'),
      options.map((g) => el('option', { value: g.id, selected: String(g.id) === String(current) || null }, g.name))
    );

  const suggested = data.groups.flatMap((g) => g.chats.filter((c) => c.status === 'suggested').map((c) => ({ ...c, groupName: g.name })));
  $('#suggestions').replaceChildren(
    suggested.length
      ? el(
          'div',
          { class: 'suggest' },
          el('h2', {}, `New chats that look like they belong in a group (${suggested.length})`),
          el(
            'ul',
            {},
            suggested.map((c) =>
              el(
                'li',
                {},
                el('span', { class: 'n' }, `"${c.name}" → ${c.groupName}`),
                el('button', { class: 'btn small', onclick: async () => (await post(`/api/chats/${c.chat_uuid}/move`, { groupId: c.group_id }), renderGroups()) }, 'Add'),
                el('button', { class: 'btn small plain', onclick: async () => (await post(`/api/chats/${c.chat_uuid}/reject`), renderGroups()) }, 'No')
              )
            )
          )
        )
      : ''
  );

  const card = (g) => {
    const members = g ? g.chats.filter((c) => c.status === 'member') : data.ungrouped;
    const head = g
      ? el(
          'div',
          { class: 'group-head' },
          el('input', {
            type: 'text',
            value: g.name,
            'aria-label': 'Group name',
            onchange: async (e) => (await post(`/api/groups/${g.id}`, { name: e.target.value }, 'PATCH'), toast('Renamed')),
          }),
          el(
            'select',
            {
              'aria-label': 'Merge into another group',
              onchange: async (e) => {
                if (!e.target.value) return;
                await post(`/api/groups/${g.id}/merge`, { into: Number(e.target.value) });
                renderGroups();
              },
            },
            el('option', { value: '' }, 'Merge into…'),
            data.groups.filter((x) => x.id !== g.id).map((x) => el('option', { value: x.id }, x.name))
          ),
          el(
            'button',
            {
              class: 'btn small plain',
              title: 'Delete group (its chats become ungrouped)',
              onclick: async () => (await api(`/api/groups/${g.id}`, { method: 'DELETE' }), renderGroups()),
            },
            'Delete'
          )
        )
      : el('div', { class: 'group-head' }, el('h2', { style: 'margin:0' }, 'Ungrouped'));
    const box = el(
      'div',
      { class: `group${g ? '' : ' ungrouped'}` },
      head,
      el('div', { class: 'count' }, `${members.length} chats`, g ? el('a', { href: '#', style: 'margin-left:8px', onclick: (e) => (e.preventDefault(), showTab('dashboard'), setFilter(`group:${g.id}`)) }, 'View usage') : null),
      el(
        'ul',
        {},
        members.map((c) =>
          el(
            'li',
            { draggable: 'true', ondragstart: (e) => e.dataTransfer.setData('text/plain', c.chat_uuid) },
            el('span', { class: 'n', title: c.claude_project ? `claude.ai project: ${c.claude_project}` : c.name }, c.name),
            moveSelect(c, g ? g.id : '')
          )
        )
      )
    );
    box.addEventListener('dragover', (e) => (e.preventDefault(), box.classList.add('drop')));
    box.addEventListener('dragleave', () => box.classList.remove('drop'));
    box.addEventListener('drop', async (e) => {
      e.preventDefault();
      box.classList.remove('drop');
      const uuid = e.dataTransfer.getData('text/plain');
      if (!uuid) return;
      await post(`/api/chats/${uuid}/move`, { groupId: g ? g.id : null });
      renderGroups();
    });
    return box;
  };

  const list = $('#group-list');
  if (!data.groups.length && !data.ungrouped.length) {
    return list.replaceChildren(el('p', { class: 'hint' }, 'Import your claude.ai export on the Import & settings tab, and your chats will be grouped by topic here.'));
  }
  list.replaceChildren(...data.groups.map(card), card(null));
}

$('#new-group').addEventListener('click', async () => {
  await post('/api/groups', { name: 'New group' });
  await renderGroups();
  const inputs = document.querySelectorAll('.group-head input');
  const last = [...inputs].find((i) => i.value === 'New group');
  last?.select();
});
$('#regroup').addEventListener('click', async () => {
  const r = await post('/api/groups/regroup');
  toast(r.created ? `Created ${r.created} new groups` : 'No new topic groups found');
  renderGroups();
});

// ---------- settings tab ----------
async function renderSettings() {
  const f = await api('/api/filters');
  const s = await api('/api/settings');
  if (f.lastScan) {
    $('#code-dirs').textContent = f.lastScan.dirs.join(', ') || 'no Claude Code folder found';
    $('#scan-status').textContent = `${f.dataRange.code.n.toLocaleString()} replies stored. Last checked ${fmtDate(f.lastScan.at)}.`;
  }
  $('#chat-status').textContent = f.dataRange.chat.n ? `${f.chats.length} chats imported, latest activity ${fmtDate(f.dataRange.chat.last)}.` : 'No chats imported yet.';
  $('#plan-limits').checked = s.planLimits;
  $('#chat-model').value = s.chatModel;
  $('#plan').value = s.plan;
  $('#weekly-quota').value = s.weeklyQuotaUsd ?? '';
  const q = s.quota;
  $('#quota-status').textContent = q.calibratedWeeklyUsd
    ? `Learned from ${q.samples} readings: your weekly limit is about ${money(q.calibratedWeeklyUsd)} of API-equivalent usage${q.fiveHourUsd ? `, and a 5-hour window about ${money(q.fiveHourUsd)}` : ''}.${s.weeklyQuotaUsd ? ' Your own figure above is used instead.' : ''}`
    : s.weeklyQuotaUsd
      ? 'Using the figure you entered.'
      : 'Not learned yet. It needs plan limits turned on and at least 5% of your weekly limit used.';
}
$('#plan').addEventListener('change', (e) => post('/api/settings', { plan: e.target.value }));
$('#weekly-quota').addEventListener('change', async (e) => {
  await post('/api/settings', { weeklyQuotaUsd: e.target.value.replace(/[$,\s]/g, '') || null });
  renderSettings();
});

$('#rescan').addEventListener('click', async () => {
  const r = await post('/api/import/code');
  toast(`Found ${r.added} new replies`);
  await loadFilters();
  renderSettings();
});
$('#chat-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  $('#chat-status').textContent = `Importing ${file.name}…`;
  try {
    const r = await api('/api/import/chat', { method: 'POST', body: file });
    $('#chat-status').textContent = `Imported ${r.chats} chats. ${r.created ? `Created ${r.created} topic groups. ` : ''}${r.suggested ? `${r.suggested} new chats suggested for groups.` : ''}`;
    await loadFilters();
  } catch (err) {
    $('#chat-status').textContent = `Import failed: ${err.message}`;
  }
  e.target.value = '';
});
$('#plan-limits').addEventListener('change', async (e) => {
  await post('/api/settings', { planLimits: e.target.checked });
  limitsOn = e.target.checked;
});
$('#chat-model').addEventListener('change', (e) => post('/api/settings', { chatModel: e.target.value }));

// ---------- start ----------
segmented('#range', 'range', refresh);
segmented('#source', 'source', refresh);
segmented('#metric', 'metric', () => state.data && renderChart(state.data));
segmented('#unit', 'unit', () => {
  if (state.unit === 'pct' && !weeklyUsd()) toast('The plan limit size is not known yet. Turn on plan limits on the Import & settings tab, or enter it there.');
  state.data && render();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => state.data && renderChart(state.data));

(async () => {
  limitsOn = (await api('/api/settings')).planLimits;
  await loadFilters();
  await refresh();
})();
