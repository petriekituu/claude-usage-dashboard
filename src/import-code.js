// Reads Claude Code session logs (JSONL) from ~/.claude/projects and stores
// one row per API reply with its token counts.
import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { costFor } from './pricing.js';
import { tx } from './db.js';

export function defaultCodeDirs() {
  const dirs = [];
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (configDir) dirs.push(join(configDir, 'projects'));
  dirs.push(join(homedir(), '.claude', 'projects'));
  dirs.push(join(homedir(), '.config', 'claude', 'projects'));
  return [...new Set(dirs)].filter((d) => existsSync(d));
}

export function surfaceLabel(entrypoint) {
  const e = (entrypoint || '').toLowerCase();
  if (!e) return 'Unknown';
  if (e.includes('desktop')) return 'Desktop app';
  if (e.includes('vscode') || e.includes('jetbrains') || e.includes('ide')) return 'IDE extension';
  if (e.includes('remote') || e.includes('web')) return 'Claude Code on the web';
  if (e.includes('sdk')) return 'Agent SDK';
  if (e === 'cli') return 'Terminal (CLI)';
  return entrypoint;
}

function* walkJsonl(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) yield* walkJsonl(p);
    else if (ent.isFile() && ent.name.endsWith('.jsonl')) yield p;
  }
}

/** Parses one JSONL file into usage rows and session titles. Exported for tests. */
export function parseCodeLog(text, filePath = '') {
  const rows = [];
  const titles = new Map();
  const isSubagentFile = /[\\/]subagents[\\/]/.test(filePath);
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue; // partial last line while a session is still writing
    }
    if ((o.type === 'ai-title' || o.type === 'custom-title') && o.sessionId) {
      titles.set(o.sessionId, o.customTitle || o.aiTitle || o.title);
      continue;
    }
    if (o.type === 'summary' && o.summary && o.leafUuid) continue;
    if (o.type !== 'assistant') continue;
    const m = o.message;
    const u = m?.usage;
    if (!u || !m.model || m.model === '<synthetic>') continue;
    const cw = u.cache_creation || {};
    const totalWrite = u.cache_creation_input_tokens || 0;
    const w1h = cw.ephemeral_1h_input_tokens || 0;
    const w5m = cw.ephemeral_5m_input_tokens ?? Math.max(0, totalWrite - w1h);
    const t = {
      input: u.input_tokens || 0,
      output: u.output_tokens || 0,
      cacheWrite5m: w5m,
      cacheWrite1h: w1h,
      cacheRead: u.cache_read_input_tokens || 0,
    };
    rows.push({
      id: `${m.id || o.uuid}:${o.requestId || ''}`,
      session_id: o.sessionId || basename(filePath, '.jsonl'),
      project: o.cwd || 'Unknown folder',
      ts: o.timestamp,
      model: m.model,
      surface: surfaceLabel(o.entrypoint),
      is_subagent: o.isSidechain || isSubagentFile ? 1 : 0,
      ...t,
      cost: costFor(m.model, t),
    });
  }
  return { rows, titles };
}

export function importCodeLogs(db, dirs = defaultCodeDirs(), { force = false } = {}) {
  const seen = db.prepare('SELECT size, mtime_ms FROM imported_files WHERE path = ?');
  const markSeen = db.prepare(
    'INSERT INTO imported_files(path, size, mtime_ms) VALUES(?, ?, ?) ON CONFLICT(path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms'
  );
  const insert = db.prepare(`INSERT INTO code_messages
    (id, session_id, project, ts, model, surface, is_subagent, input, output, cache_write_5m, cache_write_1h, cache_read, cost)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING`);
  const upsertSession = db.prepare(`INSERT INTO code_sessions(session_id, project, title) VALUES(?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET project = COALESCE(excluded.project, project), title = COALESCE(excluded.title, title)`);

  let files = 0;
  let added = 0;
  for (const dir of dirs) {
    for (const file of walkJsonl(dir)) {
      const st = statSync(file);
      const prev = seen.get(file);
      if (!force && prev && prev.size === st.size && prev.mtime_ms === st.mtimeMs) continue;
      const { rows, titles } = parseCodeLog(readFileSync(file, 'utf8'), file);
      tx(db, () => {
        for (const r of rows) {
          const res = insert.run(
            r.id, r.session_id, r.project, r.ts, r.model, r.surface, r.is_subagent,
            r.input, r.output, r.cacheWrite5m, r.cacheWrite1h, r.cacheRead, r.cost
          );
          added += Number(res.changes);
        }
        const projects = new Map(rows.map((r) => [r.session_id, r.project]));
        for (const [sid, project] of projects) upsertSession.run(sid, project, titles.get(sid) ?? null);
        for (const [sid, title] of titles) if (!projects.has(sid)) upsertSession.run(sid, null, title);
        markSeen.run(file, st.size, st.mtimeMs);
      });
      files++;
    }
  }
  return { files, added };
}
