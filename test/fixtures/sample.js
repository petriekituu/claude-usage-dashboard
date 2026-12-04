// Builds made-up sample data for tests and for trying the dashboard without
// your own data:  node test/fixtures/sample.js <folder>
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { fileURLToPath } from 'node:url';

const DAY = 864e5;
const TOOLS = ['Read', 'Bash', 'Edit', 'mcp__github__get_file'];

export function sampleCodeLog({ sessionId, cwd, startMs, replies, model = 'claude-opus-5-5', entrypoint = 'cli', title, idPrefix = sessionId }) {
  const lines = [];
  let ctx = 20_000;
  for (let i = 0; i < replies; i++) {
    const ts = new Date(startMs + i * 60_000).toISOString();
    const usage = {
      input_tokens: 5,
      output_tokens: 300 + (i % 5) * 100,
      cache_creation_input_tokens: 2_000,
      cache_read_input_tokens: ctx,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 2_000 },
    };
    ctx += 2_000;
    // Every reply calls one tool; Read returns big files, MCP returns medium, Edit small.
    const toolName = TOOLS[i % TOOLS.length];
    const toolId = `toolu_${idPrefix}_${i}`;
    const content = [{ type: 'tool_use', id: toolId, name: toolName, input: { path: `src/file${i}.js` } }];
    const msg = { model, id: `msg_${idPrefix}_${i}`, type: 'message', role: 'assistant', usage, content };
    const line = { type: 'assistant', sessionId, cwd, entrypoint, timestamp: ts, requestId: `req_${idPrefix}_${i}`, uuid: `u_${sessionId}_${i}`, message: msg };
    lines.push(JSON.stringify(line));
    const size = { Read: 8000, Bash: 2000, Edit: 200, mcp__github__get_file: 4000 }[toolName];
    lines.push(JSON.stringify({ type: 'user', sessionId, cwd, timestamp: ts, uuid: `r_${idPrefix}_${i}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: [{ type: 'text', text: 'x'.repeat(size) }], is_error: toolName === 'Bash' && i % 8 === 1 }] } }));
    // Claude Code writes one line per content block with the same usage; it must count once.
    if (i % 3 === 0) lines.push(JSON.stringify({ ...line, uuid: `u2_${sessionId}_${i}` }));
  }
  if (title) lines.push(JSON.stringify({ type: 'ai-title', aiTitle: title, sessionId }));
  return lines.join('\n') + '\n';
}

function chat(uuid, name, startMs, humanTexts, replyLen = 1200, project) {
  const msgs = [];
  humanTexts.forEach((h, i) => {
    const t = startMs + i * 120_000;
    msgs.push({ uuid: `${uuid}-h${i}`, sender: 'human', text: h, content: [{ type: 'text', text: h }], created_at: new Date(t).toISOString(), attachments: [] });
    const a = `Here is a detailed answer about ${name}. `.repeat(Math.ceil(replyLen / 40)).slice(0, replyLen);
    msgs.push({ uuid: `${uuid}-a${i}`, sender: 'assistant', text: a, content: [{ type: 'text', text: a }], created_at: new Date(t + 30_000).toISOString(), attachments: [] });
  });
  return {
    uuid,
    name,
    created_at: new Date(startMs).toISOString(),
    updated_at: new Date(startMs + humanTexts.length * 120_000).toISOString(),
    chat_messages: msgs,
    ...(project ? { project_uuid: project } : {}),
  };
}

export function sampleConversations(now = Date.now()) {
  return [
    chat('c-ebay-1', 'Pricing used Nintendo games on eBay', now - 2 * DAY, ['How should I price used Nintendo Switch games for eBay resale?', 'What about shipping costs on eBay listings?']),
    chat('c-ebay-2', 'eBay listing title tips', now - 5 * DAY, ['Write eBay listing titles for vintage denim jackets I resell', 'Which eBay listing keywords help sold items show up?']),
    chat('c-ebay-3', 'Thrift store sourcing for eBay reselling', now - 9 * DAY, ['Which thrift store items resell best on eBay?', 'How do I track eBay resale profit per item?']),
    chat('c-ebay-4', 'eBay returns and resale fees', now - 12 * DAY, ['How do eBay fees and returns affect my resale profit margin?'], 1200),
    chat('c-garden-1', 'Tomato garden watering schedule', now - 3 * DAY, ['How often should I water tomato plants in my vegetable garden?', 'Garden soil for tomato plants?']),
    chat('c-garden-2', 'Vegetable garden pests on tomato plants', now - 20 * DAY, ['Something is eating my tomato plants in the vegetable garden']),
    chat('c-long', 'Rewrite my resume', now - 1 * DAY, Array.from({ length: 45 }, (_, i) => `Revise resume bullet ${i} for a project manager role`), 3000),
    chat('c-old', 'Trip ideas for Portugal', now - 200 * DAY, ['Plan a week in Portugal']),
  ];
}

export function sampleExportZip(now = Date.now()) {
  return Buffer.from(
    zipSync({
      'conversations.json': strToU8(JSON.stringify(sampleConversations(now))),
      'projects.json': strToU8('[]'),
      'users.json': strToU8('[]'),
    })
  );
}

export function writeSampleData(dir, now = Date.now()) {
  const projects = join(dir, 'projects');
  const a = join(projects, 'C--Users-kit-code-shop-site');
  const b = join(projects, 'C--Users-kit-code-listing-bot');
  mkdirSync(join(a, 's1', 'subagents'), { recursive: true });
  mkdirSync(b, { recursive: true });
  writeFileSync(join(a, 's1.jsonl'), sampleCodeLog({ sessionId: 's1', cwd: 'C:\\Users\\kit\\code\\shop-site', startMs: now - 1 * DAY, replies: 80, title: 'Add checkout page' }));
  writeFileSync(join(a, 's1', 'subagents', 'agent-1.jsonl'), sampleCodeLog({ sessionId: 's1', cwd: 'C:\\Users\\kit\\code\\shop-site', startMs: now - 1 * DAY + 5000, replies: 10, model: 'claude-haiku-5-5', idPrefix: 'agent1' }));
  writeFileSync(join(a, 's2.jsonl'), sampleCodeLog({ sessionId: 's2', cwd: 'C:\\Users\\kit\\code\\shop-site', startMs: now - 6 * DAY, replies: 30, entrypoint: 'claude-desktop', title: 'Fix image upload bug' }));
  writeFileSync(join(b, 's3.jsonl'), sampleCodeLog({ sessionId: 's3', cwd: 'C:\\Users\\kit\\code\\listing-bot', startMs: now - 15 * DAY, replies: 25, model: 'claude-sonnet-5-5', entrypoint: 'claude-vscode', title: 'Scrape sold listings' }));
  writeFileSync(join(dir, 'export.zip'), sampleExportZip(now));
  return { projects, exportZip: join(dir, 'export.zip') };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2] || 'sample-data';
  console.log(writeSampleData(out));
}
