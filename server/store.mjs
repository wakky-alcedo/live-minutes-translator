/* Persistent store: one SQLite table of lines for the (single) meeting.
   A line document has the same shape as in the legacy page:
   { order, pre, src, ver, at, ja: {t, ver}, en: {t, ver}, zh: {t, ver} }                     */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { imageOf } from "../public/line.mjs";

export function openStore(dir, { meeting = "main", file = "minutes.db" } = {}) {
  let db;
  if (dir === ":memory:") db = new DatabaseSync(":memory:");
  else { mkdirSync(dir, { recursive: true }); db = new DatabaseSync(join(dir, file)); }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS blocks (
      meeting TEXT NOT NULL,
      id      TEXT NOT NULL,
      ord     REAL NOT NULL,
      doc     TEXT NOT NULL,
      PRIMARY KEY (meeting, id)
    );
    CREATE INDEX IF NOT EXISTS blocks_ord ON blocks (meeting, ord);
  `);
  const q = {
    all: db.prepare("SELECT id, doc FROM blocks WHERE meeting = ? ORDER BY ord, id"),
    get: db.prepare("SELECT doc FROM blocks WHERE meeting = ? AND id = ?"),
    put: db.prepare("INSERT INTO blocks (meeting, id, ord, doc) VALUES (?, ?, ?, ?) ON CONFLICT (meeting, id) DO UPDATE SET ord = excluded.ord, doc = excluded.doc"),
    del: db.prepare("DELETE FROM blocks WHERE meeting = ? AND id = ?"),
    count: db.prepare("SELECT count(*) AS n FROM blocks WHERE meeting = ?"),
    clear: db.prepare("DELETE FROM blocks WHERE meeting = ?"),
  };

  /* in-memory mirror, kept sorted by order, so context lookups do not hit the disk */
  let rows = q.all.all(meeting).map(r => ({ id: r.id, d: JSON.parse(r.doc) }));
  const byId = new Map(rows.map(r => [r.id, r]));
  const sort = () => rows.sort((a, b) => (a.d.order - b.d.order) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  return {
    list: () => rows,
    get: id => byId.get(id)?.d,
    count: () => rows.length,
    put(id, d) {
      q.put.run(meeting, id, Number(d.order) || 0, JSON.stringify(d));
      const r = byId.get(id);
      if (r) { const moved = r.d.order !== d.order; r.d = d; if (moved) sort(); }
      else { const n = { id, d }; rows.push(n); byId.set(id, n); sort(); }
    },
    delete(id) {
      if (!byId.has(id)) return false;
      q.del.run(meeting, id);
      byId.delete(id);
      rows = rows.filter(r => r.id !== id);
      return true;
    },
    clear() { q.clear.run(meeting); rows = []; byId.clear(); },
    /* up to n non-empty text lines (images skipped) before id, in the given language (falling back to each line's source) */
    contextBefore(id, lang, n = 4) {
      const i = rows.findIndex(r => r.id === id);
      if (i <= 0) return [];
      return rows.slice(Math.max(0, i - n), i)
        .map(r => (r.d[lang]?.t || r.d[r.d.src]?.t || "")).filter(s => s.trim() && !imageOf(s));
    },
    close: () => db.close(),
  };
}
