// Groups chats by topic, entirely on this computer. Each chat becomes a
// TF-IDF word vector built from its title, its claude.ai project and its first
// messages; chats whose vectors are close enough end up in the same group.
import { tx } from './db.js';

const STOP = new Set(
  `a about above after again against all also am an and any are as at be because been before being below between both
  but by can could did do does doing down during each few for from further had has have having he her here hers him his
  how i if in into is it its itself just let like me more most my no nor not now of off on once only or other our ours out
  over own same she should so some such than that the their theirs them then there these they this those through to too
  under until up very was we were what when where which while who whom why will with would you your yours yourself
  hi hello thanks thank please help want need make get got using use used one two new way know think good well really
  claude chat question questions can't don't i'm i've it's that's what's there's also would could should shall may might
  something anything thing things lot much many give tell show write create find look see try sure okay ok yes yeah`.split(/\s+/)
);

export const JOIN_THRESHOLD = 0.2;

export function tokenize(text) {
  return (text || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .split(/[^a-z0-9$']+/)
    .map((w) => w.replace(/^'+|'+$/g, '').replace(/'s$/, ''))
    .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w))
    .map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

function docTerms(chat) {
  const counts = new Map();
  const add = (text, weight) => {
    for (const w of tokenize(text)) counts.set(w, (counts.get(w) || 0) + weight);
  };
  add(chat.name, 3); // titles are short and say the most
  add(chat.claude_project, 4);
  add(chat.summary_text, 1);
  return counts;
}

export function buildVectors(chats) {
  const docs = chats.map(docTerms);
  const df = new Map();
  for (const d of docs) for (const w of d.keys()) df.set(w, (df.get(w) || 0) + 1);
  const n = docs.length;
  return docs.map((d) => {
    const v = new Map();
    for (const [w, tf] of d) {
      // Words that appear in only one chat can't link chats together.
      if ((df.get(w) || 0) < 2 && n > 2) continue;
      v.set(w, (1 + Math.log(tf)) * Math.log(1 + n / df.get(w)));
    }
    return normalize(v);
  });
}

function normalize(v) {
  let s = 0;
  for (const x of v.values()) s += x * x;
  const len = Math.sqrt(s) || 1;
  for (const [k, x] of v) v.set(k, x / len);
  return v;
}

export function cosine(a, b) {
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  let s = 0;
  for (const [k, x] of small) {
    const y = big.get(k);
    if (y) s += x * y;
  }
  return s;
}

function centroid(vectors) {
  const c = new Map();
  for (const v of vectors) for (const [k, x] of v) c.set(k, (c.get(k) || 0) + x);
  return normalize(c);
}

export function groupName(vectors) {
  const c = centroid(vectors);
  const top = [...c.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w]) => w);
  if (!top.length) return 'Misc';
  return top.map((w) => (w === 'ebay' ? 'eBay' : w[0].toUpperCase() + w.slice(1))).join(' / ');
}

/**
 * Average-linkage clustering. Returns arrays of chat indexes; chats that match
 * nothing are left out.
 */
export function cluster(vectors, threshold = JOIN_THRESHOLD) {
  const n = vectors.length;
  // sim holds average similarity between live clusters (Lance-Williams update).
  const sim = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) sim[i][j] = sim[j][i] = cosine(vectors[i], vectors[j]);
  const items = vectors.map((_, i) => [i]);
  const alive = new Array(n).fill(true);
  for (;;) {
    let bi = -1;
    let bj = -1;
    let bs = threshold;
    for (let i = 0; i < n; i++) {
      if (!alive[i]) continue;
      const row = sim[i];
      for (let j = i + 1; j < n; j++) {
        if (alive[j] && row[j] >= bs) {
          bs = row[j];
          bi = i;
          bj = j;
        }
      }
    }
    if (bi < 0) break;
    const ni = items[bi].length;
    const nj = items[bj].length;
    for (let k = 0; k < n; k++) {
      if (!alive[k] || k === bi || k === bj) continue;
      sim[bi][k] = sim[k][bi] = (ni * sim[bi][k] + nj * sim[bj][k]) / (ni + nj);
    }
    items[bi] = items[bi].concat(items[bj]);
    alive[bj] = false;
  }
  return items.filter((g, i) => alive[i] && g.length > 1);
}

function allChats(db) {
  return db.prepare('SELECT uuid, name, claude_project, summary_text FROM chats').all();
}

/**
 * Called after every import.
 * - First time (no groups yet): cluster every chat into new groups.
 * - Later: never move a chat you've placed. New chats that look like an
 *   existing group are added as "suggested" for you to accept or reject.
 */
export function updateGroups(db) {
  const chats = allChats(db);
  if (chats.length < 2) return { created: 0, suggested: 0 };
  const vectors = buildVectors(chats);
  const idx = new Map(chats.map((c, i) => [c.uuid, i]));
  const members = db.prepare('SELECT chat_uuid, group_id, status FROM chat_group_members').all();
  const groupCount = db.prepare('SELECT COUNT(*) AS n FROM chat_groups').get().n;

  const insGroup = db.prepare("INSERT INTO chat_groups(name, created_by) VALUES (?, 'auto')");
  const insMember = db.prepare(
    'INSERT OR IGNORE INTO chat_group_members(chat_uuid, group_id, status) VALUES (?, ?, ?)'
  );
  const rejected = new Set(JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'rejected_suggestions'").get()?.value || '[]'));

  if (groupCount === 0) {
    const groups = cluster(vectors);
    tx(db, () => {
      for (const items of groups) {
        const id = Number(insGroup.run(groupName(items.map((i) => vectors[i]))).lastInsertRowid);
        for (const i of items) insMember.run(chats[i].uuid, id, 'member');
      }
    });
    return { created: groups.length, suggested: 0 };
  }

  const byGroup = new Map();
  for (const m of members) {
    if (m.status !== 'member' || !idx.has(m.chat_uuid)) continue;
    if (!byGroup.has(m.group_id)) byGroup.set(m.group_id, []);
    byGroup.get(m.group_id).push(vectors[idx.get(m.chat_uuid)]);
  }
  const centroids = [...byGroup].map(([id, vecs]) => ({ id, c: centroid(vecs) }));
  const placed = new Set(members.map((m) => m.chat_uuid));
  let suggested = 0;
  tx(db, () => {
    for (const c of chats) {
      if (placed.has(c.uuid)) continue;
      const v = vectors[idx.get(c.uuid)];
      let best = null;
      for (const g of centroids) {
        const s = cosine(v, g.c);
        if (s >= JOIN_THRESHOLD && (!best || s > best.s)) best = { id: g.id, s };
      }
      if (best && !rejected.has(`${c.uuid}:${best.id}`)) {
        insMember.run(c.uuid, best.id, 'suggested');
        suggested++;
      }
    }
  });
  return { created: 0, suggested };
}

/** Clusters only the chats that aren't in any group yet into new groups. */
export function regroupUngrouped(db) {
  const chats = db
    .prepare(
      'SELECT uuid, name, claude_project, summary_text FROM chats WHERE uuid NOT IN (SELECT chat_uuid FROM chat_group_members)'
    )
    .all();
  if (chats.length < 2) return { created: 0 };
  // IDF from all chats, so common words across your whole history weigh less.
  const all = allChats(db);
  const vectorsAll = buildVectors(all);
  const pos = new Map(all.map((c, i) => [c.uuid, i]));
  const vectors = chats.map((c) => vectorsAll[pos.get(c.uuid)]);
  const groups = cluster(vectors);
  const insGroup = db.prepare("INSERT INTO chat_groups(name, created_by) VALUES (?, 'auto')");
  const insMember = db.prepare('INSERT INTO chat_group_members(chat_uuid, group_id, status) VALUES (?, ?, ?)');
  tx(db, () => {
    for (const items of groups) {
      const id = Number(insGroup.run(groupName(items.map((i) => vectors[i]))).lastInsertRowid);
      for (const i of items) insMember.run(chats[i].uuid, id, 'member');
    }
  });
  return { created: groups.length };
}

// ---- Editing, called from the dashboard ----

export function listGroups(db) {
  const groups = db.prepare('SELECT id, name, created_by FROM chat_groups ORDER BY name COLLATE NOCASE').all();
  const members = db
    .prepare(
      `SELECT m.chat_uuid, m.group_id, m.status, c.name, c.claude_project, c.updated_at
       FROM chat_group_members m JOIN chats c ON c.uuid = m.chat_uuid ORDER BY c.updated_at DESC`
    )
    .all();
  const ungrouped = db
    .prepare(
      'SELECT uuid AS chat_uuid, name, claude_project, updated_at FROM chats WHERE uuid NOT IN (SELECT chat_uuid FROM chat_group_members) ORDER BY updated_at DESC'
    )
    .all();
  return {
    groups: groups.map((g) => ({ ...g, chats: members.filter((m) => m.group_id === g.id) })),
    ungrouped,
  };
}

export function createGroup(db, name) {
  const r = db.prepare("INSERT INTO chat_groups(name, created_by) VALUES (?, 'user')").run(name.trim() || 'New group');
  return { id: Number(r.lastInsertRowid) };
}

export function renameGroup(db, id, name) {
  db.prepare('UPDATE chat_groups SET name = ? WHERE id = ?').run(name.trim(), id);
}

/** Deletes a group; its chats become ungrouped. */
export function deleteGroup(db, id) {
  db.prepare('DELETE FROM chat_group_members WHERE group_id = ?').run(id);
  db.prepare('DELETE FROM chat_groups WHERE id = ?').run(id);
}

/** Moves a chat into a group (groupId null = ungrouped). Also accepts a suggestion. */
export function moveChat(db, chatUuid, groupId) {
  if (groupId == null) {
    db.prepare('DELETE FROM chat_group_members WHERE chat_uuid = ?').run(chatUuid);
    return;
  }
  db.prepare(
    `INSERT INTO chat_group_members(chat_uuid, group_id, status, edited_by_user) VALUES (?, ?, 'member', 1)
     ON CONFLICT(chat_uuid) DO UPDATE SET group_id = excluded.group_id, status = 'member', edited_by_user = 1`
  ).run(chatUuid, groupId);
}

/** Rejects a suggested placement so it isn't suggested again. */
export function rejectSuggestion(db, chatUuid) {
  const row = db
    .prepare("SELECT group_id FROM chat_group_members WHERE chat_uuid = ? AND status = 'suggested'")
    .get(chatUuid);
  if (!row) return;
  const key = 'rejected_suggestions';
  const cur = JSON.parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value || '[]');
  cur.push(`${chatUuid}:${row.group_id}`);
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    JSON.stringify(cur)
  );
  db.prepare('DELETE FROM chat_group_members WHERE chat_uuid = ?').run(chatUuid);
}

/** Merges group `fromId` into `intoId`. */
export function mergeGroups(db, fromId, intoId) {
  tx(db, () => {
    db.prepare('UPDATE chat_group_members SET group_id = ? WHERE group_id = ?').run(intoId, fromId);
    db.prepare('DELETE FROM chat_groups WHERE id = ?').run(fromId);
  });
}
