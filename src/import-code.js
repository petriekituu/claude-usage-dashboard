// Reads Claude Code session logs (JSONL) from ~/.claude/projects and stores
// one row per API reply with its token counts.
import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { costFor } from './pricing.js';
import { tx, getSetting, setSetting } from './db.js';

// Bump when the parser starts reading something new, so old files are read again once.
const PARSER_VERSION = 2;
const CHARS_PER_TOKEN = 4;
const IMAGE_TOKENS = 1600; // rough cost of one screenshot or image in a tool result

export function defaultCodeDirs() {
  const dirs = [];
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (configDir) dirs.push(join(configDir, 'projects'));
  dirs.push(join(homedir(), '.claude', 'projects'));
  dirs.push(join(homedir(), '.config', 'claude', 'projects'));
  return [...new Set(dirs)].filter((d) => existsSync(d));
}

/** Groups MCP tools by server, e.g. mcp__github__create_issue -> "MCP: github". */
export function toolGroup(name) {
  const m = /^mcp__(.+?)__/.exec(name || '');
  return m ? `MCP: ${m[1]}` : name || 'Unknown';
}

function resultTokens(content) {
  if (typeof content === 'string') return Math.ceil(content.length / CHARS_PER_TOKEN);
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  let images = 0;
  for (const c of content) {
    if (c?.type === 'image') images++;
    else if (typeof c?.text === 'string') chars += c.text.length;
    else if (c) chars += JSON.stringify(c).length;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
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
  const toolUses = new Map(); // tool_use id -> call
  const results = new Map(); // tool_use id -> { tokens, isError }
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
    if (o.type === 'user' && Array.isArray(o.message?.content)) {
      for (const b of o.message.content) {
        if (b?.type === 'tool_result' && b.tool_use_id) {
          results.set(b.tool_use_id, { tokens: resultTokens(b.content), isError: b.is_error ? 1 : 0 });
        }
      }
      continue;
    }
    if (o.type !== 'assistant') continue;
    if (Array.isArray(o.message?.content)) {
      for (const b of o.message.content) {
        if (b?.type === 'tool_use' && b.id && !toolUses.has(b.id)) {
          toolUses.set(b.id, {
            id: b.id,
            session_id: o.sessionId || basename(filePath, '.jsonl'),
            project: o.cwd || 'Unknown folder',
            ts: o.timestamp,
            tool: b.name || 'Unknown',
            input_tokens: Math.ceil(JSON.stringify(b.input ?? {}).length / CHARS_PER_TOKEN),
          });
        }
      }
    }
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
  const tools = [...toolUses.values()].map((t) => {
    const r = results.get(t.id);
    return { ...t, tool_group: toolGroup(t.tool), output_tokens: r?.tokens ?? 0, is_error: r?.isError ?? 0, has_result: r ? 1 : 0 };
  });
  return { rows, titles, tools };
}

export function importCodeLogs(db, dirs = defaultCodeDirs(), { force = false } = {}) {
  if (getSetting(db, 'parser_version', 1) < PARSER_VERSION) force = true;
  const insTool = db.prepare(`INSERT INTO tool_calls(id, session_id, project, ts, tool, tool_group, input_tokens, output_tokens, is_error)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET output_tokens = MAX(output_tokens, excluded.output_tokens), is_error = MAX(is_error, excluded.is_error)`);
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
      const { rows, titles, tools } = parseCodeLog(readFileSync(file, 'utf8'), file);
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
        for (const t of tools) {
          insTool.run(t.id, t.session_id, t.project, t.ts, t.tool, t.tool_group, t.input_tokens, t.output_tokens, t.is_error);
        }
        markSeen.run(file, st.size, st.mtimeMs);
      });
      files++;
    }
  }
  setSetting(db, 'parser_version', PARSER_VERSION);
  return { files, added };
}
