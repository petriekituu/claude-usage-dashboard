// Reads the claude.ai data export (Settings > Privacy > Export data).
// The export has message text and timestamps but no token counts, so tokens
// here are estimates: about 4 characters per token.
import { readFileSync } from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';
import { costFor } from './pricing.js';
import { tx, getSetting } from './db.js';

export const CHARS_PER_TOKEN = 4;
// claude.ai adds its own instructions to every reply. This is a rough allowance.
export const SYSTEM_PROMPT_TOKENS = 2500;

export function estimateTokens(text) {
  return Math.ceil((text?.length || 0) / CHARS_PER_TOKEN);
}

function messageText(m) {
  const parts = [];
  if (Array.isArray(m.content) && m.content.length) {
    for (const c of m.content) {
      if (typeof c.text === 'string') parts.push(c.text);
      if (typeof c.thinking === 'string') parts.push(c.thinking);
      if (c.input) parts.push(JSON.stringify(c.input));
      if (Array.isArray(c.content)) {
        for (const cc of c.content) if (typeof cc.text === 'string') parts.push(cc.text);
      }
    }
  } else if (typeof m.text === 'string') {
    parts.push(m.text);
  }
  for (const a of m.attachments || []) {
    if (typeof a.extracted_content === 'string') parts.push(a.extracted_content);
  }
  return parts.join('\n');
}

/** Accepts a Buffer of the export ZIP or of conversations.json. */
export function readExport(buf) {
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  if (!isZip) return { conversations: JSON.parse(buf.toString('utf8')), projects: [] };
  const files = unzipSync(new Uint8Array(buf), {
    filter: (f) => /(^|\/)(conversations|projects)\.json$/.test(f.name),
  });
  let conversations = [];
  let projects = [];
  for (const [name, data] of Object.entries(files)) {
    const json = JSON.parse(strFromU8(data));
    if (name.endsWith('conversations.json')) conversations = json;
    if (name.endsWith('projects.json')) projects = json;
  }
  if (!conversations.length) throw new Error('No conversations.json found in that file.');
  return { conversations, projects };
}

/** Turns one exported conversation into a chat row and estimated turns. Exported for tests. */
export function analyseConversation(conv, projectNames = new Map(), chatModel = 'claude-sonnet-5-5') {
  const msgs = [...(conv.chat_messages || [])].sort((a, b) =>
    String(a.created_at).localeCompare(String(b.created_at))
  );
  const turns = [];
  let historyTokens = 0;
  const firstHuman = [];
  for (const m of msgs) {
    const text = messageText(m);
    const tokens = estimateTokens(text);
    if (m.sender === 'assistant') {
      const t = {
        input: SYSTEM_PROMPT_TOKENS + historyTokens,
        output: tokens,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        cacheRead: 0,
      };
      turns.push({
        id: m.uuid,
        ts: m.created_at,
        est_input: t.input,
        est_output: t.output,
        est_cost: costFor(chatModel, t),
      });
    } else if (firstHuman.length < 3) {
      firstHuman.push(text.slice(0, 1500));
    }
    historyTokens += tokens;
  }
  const projectUuid = conv.project_uuid || conv.project?.uuid;
  return {
    chat: {
      uuid: conv.uuid,
      name: conv.name || 'Untitled chat',
      created_at: conv.created_at,
      updated_at: conv.updated_at,
      claude_project: conv.project?.name || projectNames.get(projectUuid) || null,
      summary_text: [conv.name, conv.summary, ...firstHuman].filter(Boolean).join('\n'),
    },
    turns,
  };
}

export function importChatExport(db, buf) {
  const { conversations, projects } = readExport(buf);
  const projectNames = new Map(projects.map((p) => [p.uuid, p.name]));
  const chatModel = getSetting(db, 'chat_model', 'claude-sonnet-5-5');
  const upsertChat = db.prepare(`INSERT INTO chats(uuid, name, created_at, updated_at, claude_project, summary_text)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(uuid) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at,
      claude_project = COALESCE(excluded.claude_project, claude_project), summary_text = excluded.summary_text`);
  const delTurns = db.prepare('DELETE FROM chat_turns WHERE chat_uuid = ?');
  const insTurn = db.prepare(
    'INSERT OR REPLACE INTO chat_turns(id, chat_uuid, ts, est_input, est_output, est_cost) VALUES (?, ?, ?, ?, ?, ?)'
  );
  let chats = 0;
  let turns = 0;
  tx(db, () => {
    for (const conv of conversations) {
      if (!conv?.uuid) continue;
      const { chat, turns: ts } = analyseConversation(conv, projectNames, chatModel);
      upsertChat.run(chat.uuid, chat.name, chat.created_at, chat.updated_at, chat.claude_project, chat.summary_text);
      delTurns.run(chat.uuid);
      for (const t of ts) insTurn.run(t.id, chat.uuid, t.ts, t.est_input, t.est_output, t.est_cost);
      chats++;
      turns += ts.length;
    }
  });
  return { chats, turns };
}

export function importChatExportFile(db, path) {
  return importChatExport(db, readFileSync(path));
}
