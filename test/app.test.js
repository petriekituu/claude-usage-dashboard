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
