// Command-line import, for when you'd rather not use the dashboard's upload button.
//   npm run import                      re-scan Claude Code logs
//   npm run import -- path\to\export.zip  also import a claude.ai export
import { openDb, defaultDbPath } from './db.js';
import { importCodeLogs } from './import-code.js';
import { importChatExportFile } from './import-chat.js';
import { updateGroups } from './grouping.js';

const db = openDb();
console.log(`Database: ${defaultDbPath()}`);
const code = importCodeLogs(db, undefined, { force: process.argv.includes('--force') });
console.log(`Claude Code: ${code.added} new replies from ${code.files} files.`);
for (const arg of process.argv.slice(2).filter((a) => !a.startsWith('--'))) {
  const r = importChatExportFile(db, arg);
  const g = updateGroups(db);
  console.log(`${arg}: ${r.chats} chats, ${r.turns} replies. Groups created: ${g.created}, suggestions: ${g.suggested}.`);
}
