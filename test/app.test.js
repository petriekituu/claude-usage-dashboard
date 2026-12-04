import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { importCodeLogs, parseCodeLog, surfaceLabel } from '../src/import-code.js';
import { importChatExport, analyseConversation } from '../src/import-chat.js';
import * as groups from '../src/grouping.js';
import { summary } from '../src/queries.js';
import { costFor } from '../src/pricing.js';
import { writeSampleData, sampleCodeLog, sampleConversations, sampleExportZip } from './fixtures/sample.js';

const NOW = Date.parse('2026-12-04T12:00:00Z');

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'cud-'));
  const paths = writeSampleData(dir, NOW);
  const db = openDb(':memory:');
  importCodeLogs(db, [paths.projects]);
  importChatExport(db, readFileSync(paths.exportZip));
  groups.updateGroups(db);
  return { db, paths };
}

test('pricing: Opus 5.5 with 1h cache writes and discounted cache reads', () => {
  const c = costFor('claude-opus-5-5', { input: 1e6, output: 1e6, cacheWrite5m: 0, cacheWrite1h: 1e6, cacheRead: 1e6 });
  assert.equal(c, 4 + 20 + 8 + 0.2);
  assert.equal(costFor('claude-unknown-9', { input: 1, output: 1, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 }), null);
  // Longer names win over prefixes: opus-5-5 must not be priced as opus-5.
  assert.ok(costFor('claude-opus-5', { input: 1e6, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 }) === 5);
});

test('Claude Code log: duplicate lines for one reply are counted once', () => {
  const { rows, titles } = parseCodeLog(sampleCodeLog({ sessionId: 'x', cwd: '/p', startMs: NOW, replies: 6, title: 'T' }));
  assert.equal(rows.length, 8); // 6 replies + 2 repeated lines in the raw log
  assert.equal(new Set(rows.map((r) => r.id)).size, 6);
  assert.equal(titles.get('x'), 'T');
});

test('surface labels', () => {
  assert.equal(surfaceLabel('cli'), 'Terminal (CLI)');
  assert.equal(surfaceLabel('claude-desktop'), 'Desktop app');
  assert.equal(surfaceLabel('claude-vscode'), 'IDE extension');
  assert.equal(surfaceLabel(undefined), 'Unknown');
});

test('import is incremental and does not double count', () => {
  const { db, paths } = setup();
  const before = db.prepare('SELECT COUNT(*) n FROM code_messages').get().n;
  assert.equal(before, 80 + 10 + 30 + 25);
  const again = importCodeLogs(db, [paths.projects]);
  assert.equal(again.files, 0);
  importChatExport(db, readFileSync(paths.exportZip));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM chats').get().n, 8);
});

test('chat estimates: each reply re-reads the whole conversation', () => {
  const conv = sampleConversations(NOW).find((c) => c.uuid === 'c-long');
  const { turns } = analyseConversation(conv);
  assert.equal(turns.length, 45);
  assert.ok(turns[44].est_input - turns[0].est_input > 30_000);
});

test('topic grouping puts the eBay chats together and leaves unrelated chats out', () => {
  const { db } = setup();
  const { groups: gs } = groups.listGroups(db);
  const ebay = gs.find((g) => g.chats.some((c) => c.chat_uuid === 'c-ebay-1'));
  assert.ok(ebay, 'an eBay group exists');
  assert.deepEqual(ebay.chats.map((c) => c.chat_uuid).sort(), ['c-ebay-1', 'c-ebay-2', 'c-ebay-3', 'c-ebay-4']);
  assert.match(ebay.name, /eBay/);
  const garden = gs.find((g) => g.chats.some((c) => c.chat_uuid === 'c-garden-1'));
  assert.ok(garden && garden !== ebay);
});

test('group edits survive a re-import; new similar chats are only suggested', () => {
  const { db } = setup();
  const ebayId = db.prepare("SELECT group_id FROM chat_group_members WHERE chat_uuid = 'c-ebay-1'").get().group_id;
  groups.renameGroup(db, ebayId, 'eBay reselling');
  groups.moveChat(db, 'c-old', ebayId); // the user decides Portugal belongs here
  groups.moveChat(db, 'c-ebay-4', null); // and this one doesn't

  const convs = sampleConversations(NOW);
  convs.push({
    uuid: 'c-ebay-new',
    name: 'eBay resale shipping boxes',
    created_at: new Date(NOW).toISOString(),
    updated_at: new Date(NOW).toISOString(),
    chat_messages: [{ uuid: 'n1', sender: 'human', text: 'Cheapest shipping boxes for eBay resale listings?', created_at: new Date(NOW).toISOString() }],
  });
  importChatExport(db, Buffer.from(JSON.stringify(convs)));
  const r = groups.updateGroups(db);

  const m = (u) => db.prepare('SELECT group_id, status FROM chat_group_members WHERE chat_uuid = ?').get(u);
  assert.equal(db.prepare('SELECT name FROM chat_groups WHERE id = ?').get(ebayId).name, 'eBay reselling');
  assert.equal(m('c-old').group_id, ebayId);
  assert.equal(m('c-ebay-new').status, 'suggested');
  assert.equal(m('c-ebay-new').group_id, ebayId);
  assert.ok(r.suggested >= 1);

  groups.rejectSuggestion(db, 'c-ebay-new');
  groups.updateGroups(db);
  assert.equal(m('c-ebay-new'), undefined, 'a rejected suggestion is not made again');
});

test('summary: ranges, filters and previous-period comparison', () => {
  const { db } = setup();
  const month = summary(db, { range: 'month', now: NOW });
  assert.equal(month.totals.code.sessions, 3);
  assert.equal(month.totals.code.replies, 145);
  assert.ok(month.totals.chat.chats >= 6);
  assert.ok(month.byProject.length === 2);
  assert.ok(month.bySurface.some((s) => s.surface === 'Claude Code: Desktop app'));
  assert.ok(month.bySurface.some((s) => s.estimated));

  const day = summary(db, { range: 'day', now: NOW });
  assert.equal(day.bucket, 'hour');
  assert.ok(day.totals.code.replies < month.totals.code.replies);

  const year = summary(db, { range: 'year', now: NOW });
  assert.ok(year.totals.chat.chats > month.totals.chat.chats, 'the 200-day-old chat only shows in Year');

  const proj = summary(db, { range: 'month', project: 'C:\\Users\\kit\\code\\listing-bot', now: NOW });
  assert.equal(proj.totals.code.sessions, 1);
  assert.equal(proj.totals.chat.replies, 0, 'a project filter hides chats');

  const ebayId = db.prepare("SELECT group_id FROM chat_group_members WHERE chat_uuid = 'c-ebay-1'").get().group_id;
  const g = summary(db, { range: 'month', group: String(ebayId), now: NOW });
  assert.equal(g.totals.chat.chats, 4);
  assert.equal(g.totals.code.replies, 0, 'a chat filter hides Claude Code');
  const one = summary(db, { range: 'month', chat: 'c-ebay-1', now: NOW });
  assert.equal(one.totals.chat.chats, 1);

  const codeOnly = summary(db, { range: 'month', source: 'code', now: NOW });
  assert.equal(codeOnly.totals.chat.replies, 0);
});

test('insights flag long sessions and long chats', () => {
  const { db } = setup();
  const s = summary(db, { range: 'month', now: NOW });
  const titles = s.insights.map((i) => i.title).join('\n');
  assert.match(titles, /150k tokens of context/);
  assert.match(titles, /ran very long/);
  assert.match(titles, /You keep coming back to/);
});

test('export ZIP is read without unzipping first', () => {
  const db = openDb(':memory:');
  const r = importChatExport(db, sampleExportZip(NOW));
  assert.equal(r.chats, 8);
});

test('time buckets: every period is present and SQL buckets line up with them', () => {
  const { db } = setup();
  for (const [range, min, max] of [['day', 24, 25], ['week', 7, 8], ['month', 30, 31], ['3month', 13, 15], ['year', 12, 13]]) {
    for (const tz of [0, -480, 330]) {
      const s = summary(db, { range, now: NOW, tz });
      assert.ok(s.series.length >= min && s.series.length <= max, `${range} tz=${tz}: ${s.series.length} buckets`);
    }
  }
});

test('plan quota: learned from limit readings, manual figure wins, % shows in summary', async () => {
  const { recordSnapshot, quotaEstimate } = await import('../src/quota.js');
  const { setSetting } = await import('../src/db.js');
  const { db } = setup();
  assert.equal(quotaEstimate(db, NOW).weeklyUsd, null);

  // Weekly window that resets in 2 days, so it started 5 days before NOW.
  const resetsAt = new Date(NOW + 2 * 864e5).toISOString();
  const used = summary(db, { range: 'week', now: NOW }); // rough cross-check only
  const reading = (util) => ({ ok: true, windows: [{ key: 'seven_day', label: 'Weekly', utilization: util, resetsAt }, { key: 'five_hour', utilization: 2, resetsAt }] });
  recordSnapshot(db, reading(40), NOW);
  recordSnapshot(db, reading(42), NOW);
  recordSnapshot(db, reading(3), NOW); // too small to use
  const row = db.prepare("SELECT used_cost FROM plan_snapshots WHERE window = 'seven_day' LIMIT 1").get();
  assert.ok(row.used_cost > 0 && row.used_cost <= used.totals.code.cost + used.totals.chat.cost + 1e-9);

  const q = quotaEstimate(db, NOW);
  assert.equal(q.source, 'calibrated');
  assert.equal(q.samples, 2);
  const expected = (row.used_cost / 0.4 + row.used_cost / 0.42) / 2;
  assert.ok(Math.abs(q.weeklyUsd - expected) < 1e-9);

  const s = summary(db, { range: 'month', now: NOW });
  assert.equal(s.quota.weeklyUsd, q.weeklyUsd);
  assert.match(s.insights.map((i) => i.title).join('\n'), /of your weekly limit per week/);

  setSetting(db, 'weekly_quota_usd', 123);
  assert.equal(quotaEstimate(db, NOW).weeklyUsd, 123);
  assert.equal(quotaEstimate(db, NOW).source, 'manual');
});

test('tool breakdown: calls and output size per tool, MCP grouped by server', () => {
  const { db } = setup();
  const s = summary(db, { range: 'month', now: NOW });
  const by = Object.fromEntries(s.tools.map((t) => [t.tool, t]));
  // 145 replies across sessions, one tool call each, tools cycling Read/Bash/Edit/MCP.
  assert.equal(s.tools.reduce((a, t) => a + t.calls, 0), 145);
  assert.equal(by.Read.outputTokens / by.Read.calls, 2000); // 8000 chars / 4
  assert.equal(by.Edit.outputTokens / by.Edit.calls, 50);
  assert.ok(by['MCP: github'], 'MCP tools are grouped by server');
  assert.equal(by['MCP: github'].parts[0].tool, 'mcp__github__get_file');
  assert.ok(by.Bash.errors > 0);
  assert.equal(s.tools[0].tool, 'Read', 'sorted by output added');
  assert.match(s.insights.map((i) => i.title).join('\n'), /Read output added/);
  const proj = summary(db, { range: 'month', project: 'C:\\Users\\kit\\code\\listing-bot', now: NOW });
  assert.equal(proj.tools.reduce((a, t) => a + t.calls, 0), 25);
});

test('older databases are re-read once to pick up tool calls', async () => {
  const { setSetting } = await import('../src/db.js');
  const { db, paths } = setup();
  db.exec('DELETE FROM tool_calls');
  setSetting(db, 'parser_version', 1);
  importCodeLogs(db, [paths.projects]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tool_calls').get().n, 145);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM code_messages').get().n, 145, 'usage is not double counted');
});

test('live forecast: pace from readings, time to limit, and end-of-window estimate', async () => {
  const { forecastWindows, slopePerHour } = await import('../src/forecast.js');
  assert.equal(slopePerHour([{ t: 0, u: 10 }, { t: 3600e3, u: 30 }]), 20);
  const { db } = setup();
  const ins = db.prepare('INSERT INTO plan_snapshots(ts, window, utilization, resets_at, used_cost) VALUES (?, ?, ?, ?, ?)');
  const fiveReset = new Date(NOW + 3 * 3600e3).toISOString();
  // 5-hour window: 20% an hour over the last 45 minutes.
  for (const [minAgo, u] of [[45, 35], [30, 40], [15, 45]]) ins.run(new Date(NOW - minAgo * 60e3).toISOString(), 'five_hour', u, fiveReset, 1);
  const weekReset = new Date(NOW + 3 * 864e5).toISOString();
  // Weekly: 0.5% an hour over the last 12 hours.
  for (const [hAgo, u] of [[12, 44], [8, 46], [4, 48]]) ins.run(new Date(NOW - hAgo * 3600e3).toISOString(), 'seven_day', u, weekReset, 1);
  const limits = { ok: true, windows: [{ key: 'five_hour', label: '5h', utilization: 50, resetsAt: fiveReset }, { key: 'seven_day', label: 'w', utilization: 50, resetsAt: weekReset }] };
  const f = forecastWindows(db, limits, NOW);
  const five = f.windows.find((w) => w.key === 'five_hour');
  assert.equal(five.rateSource, 'readings');
  assert.ok(Math.abs(five.ratePerHour - 20) < 1e-6);
  assert.equal(Date.parse(five.hitAt), NOW + 2.5 * 3600e3, '50% left at 20%/h = 2.5 hours, before the reset in 3 hours');
  const week = f.windows.find((w) => w.key === 'seven_day');
  assert.ok(Math.abs(week.ratePerHour - 0.5) < 1e-6);
  assert.equal(week.hitAt, null, 'won\'t reach 100% before the weekly reset');
  assert.ok(Math.abs(week.atReset - (50 + 0.5 * 72)) < 1e-6);
});

test('live forecast without plan limits uses local usage and the learned limit size', async () => {
  const { forecastWindows } = await import('../src/forecast.js');
  const { setSetting } = await import('../src/db.js');
  const { db } = setup();
  const off = forecastWindows(db, null, NOW);
  assert.equal(off.windows.find((w) => w.key === 'seven_day').utilization, null);
  setSetting(db, 'weekly_quota_usd', 40);
  const w = forecastWindows(db, null, NOW).windows.find((x) => x.key === 'seven_day');
  assert.equal(w.rateSource, 'usage');
  assert.ok(w.utilization > 0 && w.ratePerHour > 0);
});

test('projects: one repo is one project, whatever subfolder Claude was in', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { resolveProject, SCRATCH_LABEL } = await import('../src/import-code.js');
  const dir = mkdtempSync(join(tmpdir(), 'cud-proj-'));
  const repo = join(dir, 'la-app');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, 'android', 'app', 'build'), { recursive: true });
  mkdirSync(join(repo, 'functions'), { recursive: true });
  assert.equal(resolveProject(join(repo, 'android', 'app', 'build')), repo);
  assert.equal(resolveProject(join(repo, 'functions') + '/'), repo);
  assert.equal(resolveProject('C:\\Users\\kit\\AppData\\Local\\Claude-Data\\x\\scratch-2026-11-26-abc'), SCRATCH_LABEL);
  assert.equal(resolveProject('c:\\gone\\folder'), 'C:\\gone\\folder', 'drive letter case is made consistent');

  // A session that starts at the repo root and wanders into subfolders stays one project.
  const projects = join(dir, 'projects', 'p');
  mkdirSync(projects, { recursive: true });
  const log = (cwd, i) =>
    JSON.stringify({ type: 'assistant', sessionId: 'sx', cwd, timestamp: new Date(NOW + i * 1000).toISOString(), requestId: `r${i}`, message: { model: 'claude-opus-5-5', id: `m${i}`, usage: { input_tokens: 1, output_tokens: 1 }, content: [] } });
  writeFileSync(join(projects, 'sx.jsonl'), [log(join(repo, 'functions'), 0), log(join(repo, 'android'), 1), log(repo, 2)].join('\n'));
  const db = openDb(':memory:');
  importCodeLogs(db, [join(dir, 'projects')]);
  assert.deepEqual(db.prepare('SELECT DISTINCT project FROM code_messages').all().map((r) => r.project), [repo]);
});

test('tip for a tool that fails often', () => {
  const { db } = setup();
  const s = summary(db, { range: 'month', now: NOW });
  // In the sample data about half of Bash calls fail.
  assert.match(s.insights.map((i) => i.title).join('\n'), /Bash calls fail/);
});
