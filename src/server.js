// Local web server for the dashboard. Listens on 127.0.0.1 only, so nothing
// is reachable from other computers.
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import { openDb, getSetting, setSetting } from './db.js';
import { importCodeLogs, defaultCodeDirs } from './import-code.js';
import { importChatExport } from './import-chat.js';
import { summary, filters } from './queries.js';
import * as groups from './grouping.js';
import { fetchPlanLimits } from './plan-limits.js';
import { recordSnapshot, quotaEstimate } from './quota.js';
import { forecastWindows } from './forecast.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 4317);
const HOST = '127.0.0.1';
const MAX_UPLOAD = 1024 * 1024 * 1024; // 1 GB, exports with many attachments get big

const STATIC = {
  '/vendor/chart.umd.min.js': join(root, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js'),
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

export function createApp(db) {
  let lastScan = null;
  const scanCode = () => {
    const r = importCodeLogs(db);
    lastScan = { ...r, at: new Date().toISOString(), dirs: defaultCodeDirs() };
    return lastScan;
  };

  // Each live reading of the plan limits also teaches the app how big the limit is.
  // Readings are cached for a minute so an open dashboard doesn't call
  // Anthropic more often than that, and stored at most every 2 minutes.
  let lastSnapshot = 0;
  let cached = null;
  const readLimits = async () => {
    if (cached && Date.now() - cached.at < 60e3) return cached.r;
    const r = await fetchPlanLimits();
    cached = { at: Date.now(), r };
    if (r.ok && Date.now() - lastSnapshot > 2 * 60e3) {
      lastSnapshot = Date.now();
      recordSnapshot(db, r);
    }
    return r;
  };

  const routes = [
    ['GET', /^\/api\/filters$/, () => ({ ...filters(db), lastScan })],
    ['GET', /^\/api\/summary$/, (_, url) => summary(db, Object.fromEntries(url.searchParams))],
    ['POST', /^\/api\/import\/code$/, () => scanCode()],
    [
      'POST',
      /^\/api\/import\/chat$/,
      async (req) => {
        const buf = await readBody(req, MAX_UPLOAD);
        const r = importChatExport(db, buf);
        const g = groups.updateGroups(db);
        return { ...r, ...g };
      },
    ],
    ['GET', /^\/api\/groups$/, () => groups.listGroups(db)],
    ['POST', /^\/api\/groups$/, async (req) => groups.createGroup(db, (await readJson(req)).name || 'New group')],
    ['POST', /^\/api\/groups\/regroup$/, () => groups.regroupUngrouped(db)],
    [
      'PATCH',
      /^\/api\/groups\/(\d+)$/,
      async (req, _, m) => (groups.renameGroup(db, Number(m[1]), (await readJson(req)).name || ''), { ok: true }),
    ],
    ['DELETE', /^\/api\/groups\/(\d+)$/, (_, __, m) => (groups.deleteGroup(db, Number(m[1])), { ok: true })],
    [
      'POST',
      /^\/api\/groups\/(\d+)\/merge$/,
      async (req, _, m) => (groups.mergeGroups(db, Number(m[1]), Number((await readJson(req)).into)), { ok: true }),
    ],
    [
      'POST',
      /^\/api\/chats\/([\w-]+)\/move$/,
      async (req, _, m) => {
        const { groupId } = await readJson(req);
        groups.moveChat(db, m[1], groupId == null ? null : Number(groupId));
        return { ok: true };
      },
    ],
    ['POST', /^\/api\/chats\/([\w-]+)\/reject$/, (_, __, m) => (groups.rejectSuggestion(db, m[1]), { ok: true })],
    [
      'GET',
      /^\/api\/settings$/,
      () => ({
        planLimits: getSetting(db, 'plan_limits', false),
        chatModel: getSetting(db, 'chat_model', 'claude-sonnet-5-5'),
        plan: getSetting(db, 'plan', 'pro'),
        weeklyQuotaUsd: getSetting(db, 'weekly_quota_usd', null),
        quota: quotaEstimate(db),
      }),
    ],
    [
      'POST',
      /^\/api\/settings$/,
      async (req) => {
        const b = await readJson(req);
        if (typeof b.planLimits === 'boolean') setSetting(db, 'plan_limits', b.planLimits);
        if (typeof b.chatModel === 'string' && /^claude-[\w-]+$/.test(b.chatModel)) setSetting(db, 'chat_model', b.chatModel);
        if (['pro', 'max5', 'max20'].includes(b.plan)) setSetting(db, 'plan', b.plan);
        if ('weeklyQuotaUsd' in b) {
          const v = Number(b.weeklyQuotaUsd);
          setSetting(db, 'weekly_quota_usd', Number.isFinite(v) && v > 0 ? v : null);
        }
        return { ok: true };
      },
    ],
    [
      'GET',
      /^\/api\/live$/,
      async () => {
        const on = getSetting(db, 'plan_limits', false);
        const limits = on ? await readLimits() : null;
        return { planLimitsOn: on, limitsMessage: limits && !limits.ok ? limits.message : null, ...forecastWindows(db, limits) };
      },
    ],
    [
      'GET',
      /^\/api\/plan-limits$/,
      async () => (getSetting(db, 'plan_limits', false) ? readLimits() : { ok: false, off: true }),
    ],
  ];

  const handler = async (req, res) => {
    try {
      // Only answer pages opened from this computer, and refuse requests that
      // other websites try to send to this local server.
      const host = ((req.headers.host || '').match(/^(\[[^\]]+\]|[^:]+)/) || [''])[0];
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return send(res, 403, { error: 'Forbidden host' });
      if (req.method !== 'GET' && req.headers.origin) {
        const o = new URL(req.headers.origin);
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(o.hostname)) return send(res, 403, { error: 'Forbidden origin' });
      }
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname.startsWith('/api/')) {
        for (const [method, re, fn] of routes) {
          const m = url.pathname.match(re);
          if (m && method === req.method) return send(res, 200, await fn(req, url, m));
        }
        return send(res, 404, { error: 'Not found' });
      }
      return serveStatic(url.pathname, res);
    } catch (e) {
      console.error(e);
      return send(res, e.status || 500, { error: e.message });
    }
  };

  return { handler, scanCode, readLimits, limitsOn: () => getSetting(db, 'plan_limits', false) };
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function serveStatic(pathname, res) {
  let file = STATIC[pathname];
  if (!file) {
    const rel = normalize(pathname === '/' ? '/index.html' : pathname).replace(/^([\\/]|\.\.)+/, '');
    file = join(root, 'public', rel);
    if (!file.startsWith(join(root, 'public'))) file = null;
  }
  if (!file || !existsSync(file)) {
    res.writeHead(404);
    return res.end('Not found');
  }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        const err = new Error('File is too large');
        err.status = 413;
        reject(err);
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const b = await readBody(req, 1024 * 1024);
  return b.length ? JSON.parse(b.toString('utf8')) : {};
}

function openBrowser(url) {
  const cmd =
    process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const db = openDb();
  const app = createApp(db);
  const first = app.scanCode();
  console.log(`Claude Code logs: ${first.added} new replies from ${first.files} changed files.`);
  setInterval(() => {
    try {
      app.scanCode();
    } catch (e) {
      console.error('Rescan failed:', e.message);
    }
  }, 5 * 60 * 1000).unref();
  // While plan limits are on, take a reading every 10 minutes to keep the
  // quota estimate fresh even when the dashboard isn't open.
  setInterval(() => {
    if (app.limitsOn()) app.readLimits().catch((e) => console.error('Plan limits failed:', e.message));
  }, 10 * 60 * 1000).unref();
  // Also answer on IPv6 localhost: on Windows "localhost" can try ::1 first.
  createServer(app.handler).listen(PORT, '::1').on('error', () => {});
  createServer(app.handler).listen(PORT, HOST, () => {
    const url = `http://localhost:${PORT}`;
    console.log(`Dashboard running at ${url}  (press Ctrl+C to stop)`);
    if (!process.argv.includes('--no-open')) openBrowser(url);
  });
}
