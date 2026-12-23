/* Persistent store (SQLite): documents, their tabs, the lines of each tab, and saved versions.
   - docs:     {id, title, created, updated, deleted}   deleted = in the trash since that time (ms) or null
   - tabs:     {id, doc, title, ord}
   - blocks:   one row per line; the column "meeting" holds the tab id (it held the single
               meeting's name before documents existed). A line document has the same shape as before:
               { order, pre, src, ver, at, ja: {t, ver}, en: {t, ver}, zh: {t, ver} }
   - versions: a whole document (every tab) as gzipped JSON, taken automatically when editing
               pauses, by hand (with a name), and before anything that throws content away.
   Line ids are unique across all tabs, so a line is found by its id alone.
   A database from before documents existed is moved into one document on first open.           */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { ALL, textOf, imageOf, isBlank } from "../public/line.mjs";

const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
export const newId = () => [...randomBytes(12)].map(b => ALNUM[b % 36]).join("");
export const cleanTitle = (s, max = 100) => String(s ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const parseAuthors = s => { try { const a = JSON.parse(s || "[]"); return Array.isArray(a) ? a.filter(x => typeof x === "string") : []; } catch { return []; } };
const byOrder = (a, b) => (a.d.order - b.d.order) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function openStore(dir, { file = "minutes.db", keepVersions = 200, docTitle = "議事録", tabTitle = "タブ 1" } = {}) {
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
    CREATE TABLE IF NOT EXISTS docs (
      id      TEXT PRIMARY KEY,
      title   TEXT NOT NULL,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      deleted INTEGER
    );
    CREATE TABLE IF NOT EXISTS tabs (
      id    TEXT PRIMARY KEY,
      doc   TEXT NOT NULL,
      title TEXT NOT NULL,
      ord   REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS versions (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      doc    TEXT NOT NULL,
      at     INTEGER NOT NULL,
      reason TEXT NOT NULL,
      label  TEXT NOT NULL DEFAULT '',
      hash   TEXT NOT NULL,
      lines  INTEGER NOT NULL,
      imgs   TEXT NOT NULL DEFAULT '',
      data   BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS versions_doc ON versions (doc, id);
  `);
  /* who edited since the version before (display names, JSON array); added after versions existed */
  if (!db.prepare("PRAGMA table_info(versions)").all().some(c => c.name === "authors")) db.exec("ALTER TABLE versions ADD COLUMN authors TEXT NOT NULL DEFAULT '[]'");
  const q = {
    lines: db.prepare("SELECT meeting, id, doc FROM blocks"),
    put: db.prepare("INSERT INTO blocks (meeting, id, ord, doc) VALUES (?, ?, ?, ?) ON CONFLICT (meeting, id) DO UPDATE SET ord = excluded.ord, doc = excluded.doc"),
    del: db.prepare("DELETE FROM blocks WHERE meeting = ? AND id = ?"),
    clear: db.prepare("DELETE FROM blocks WHERE meeting = ?"),
    docs: db.prepare("SELECT id, title, created, updated, deleted FROM docs"),
    docPut: db.prepare("INSERT INTO docs (id, title, created, updated, deleted) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET title = excluded.title, updated = excluded.updated, deleted = excluded.deleted"),
    docDel: db.prepare("DELETE FROM docs WHERE id = ?"),
    tabs: db.prepare("SELECT id, doc, title, ord FROM tabs"),
    tabPut: db.prepare("INSERT INTO tabs (id, doc, title, ord) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET title = excluded.title, ord = excluded.ord"),
    tabDel: db.prepare("DELETE FROM tabs WHERE id = ?"),
    vAdd: db.prepare("INSERT INTO versions (doc, at, reason, label, hash, lines, imgs, data, authors) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"),
    vList: db.prepare("SELECT id, at, reason, label, lines, authors FROM versions WHERE doc = ? ORDER BY id DESC"),
    vPrev: db.prepare("SELECT id FROM versions WHERE doc = ? AND id < ? ORDER BY id DESC LIMIT 1"),
    vAuthors: db.prepare("UPDATE versions SET authors = ? WHERE id = ?"),
    vLast: db.prepare("SELECT id, hash FROM versions WHERE doc = ? ORDER BY id DESC LIMIT 1"),
    vGet: db.prepare("SELECT id, doc, at, reason, label, lines, data, authors FROM versions WHERE id = ?"),
    vLabel: db.prepare("UPDATE versions SET label = ? WHERE id = ?"),
    vPrune: db.prepare("DELETE FROM versions WHERE doc = ? AND label = '' AND id NOT IN (SELECT id FROM versions WHERE doc = ? AND label = '' ORDER BY id DESC LIMIT ?)"),
    vDelDoc: db.prepare("DELETE FROM versions WHERE doc = ?"),
    vImgs: db.prepare("SELECT imgs FROM versions WHERE imgs != ''"),
  };
  const tx = fn => { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };

  const docs = new Map();      // id -> {id, title, created, updated, deleted}
  const tabs = new Map();      // id -> {id, doc, title, ord}
  const lines = new Map();     // tab id -> [{id, d}] sorted by order
  const byId = new Map();      // line id -> {id, d}
  const tabOfLine = new Map(); // line id -> tab id

  for (const r of q.docs.all()) docs.set(r.id, { ...r, deleted: r.deleted ?? null });
  for (const r of q.tabs.all()) tabs.set(r.id, { ...r });

  /* first open of a database from before documents: every old meeting becomes a tab of one document */
  if (!docs.size) tx(() => {
    const now = Date.now();
    const doc = { id: newId(), title: docTitle, created: now, updated: now, deleted: null };
    q.docPut.run(doc.id, doc.title, doc.created, doc.updated, null);
    docs.set(doc.id, doc);
    const old = [...new Set(q.lines.all().map(r => r.meeting))].filter(m => !tabs.has(m));
    if (!old.length) old.push(null);
    old.forEach((m, i) => {
      const tab = { id: newId(), doc: doc.id, title: i ? `${tabTitle.replace(/\d+$/, "")}${i + 1}` : tabTitle, ord: i + 1 };
      q.tabPut.run(tab.id, tab.doc, tab.title, tab.ord);
      tabs.set(tab.id, tab);
      if (m !== null) db.prepare("UPDATE blocks SET meeting = ? WHERE meeting = ?").run(tab.id, m);
    });
  });
  for (const t of tabs.values()) lines.set(t.id, []);
  for (const r of q.lines.all()) {
    if (!tabs.has(r.meeting) || byId.has(r.id)) continue;          // a line of a tab that is gone
    const row = { id: r.id, d: JSON.parse(r.doc) };
    lines.get(r.meeting).push(row);
    byId.set(r.id, row);
    tabOfLine.set(r.id, r.meeting);
  }
  for (const rows of lines.values()) rows.sort(byOrder);

  const tabsOf = doc => [...tabs.values()].filter(t => t.doc === doc).sort((a, b) => a.ord - b.ord);
  const liveDocs = () => [...docs.values()].filter(d => !d.deleted).sort((a, b) => b.updated - a.updated);
  const saveDoc = d => q.docPut.run(d.id, d.title, d.created, d.updated, d.deleted);
  const saveTab = t => q.tabPut.run(t.id, t.doc, t.title, t.ord);

  function dropLines(tab) {
    const rows = lines.get(tab) || [];
    q.clear.run(tab);
    for (const r of rows) { byId.delete(r.id); tabOfLine.delete(r.id); }
    lines.set(tab, []);
    return rows.map(r => r.id);
  }
  function addLine(tab, id, d) {
    q.put.run(tab, id, Number(d.order) || 0, JSON.stringify(d));
    const row = { id, d };
    lines.get(tab).push(row);
    byId.set(id, row);
    tabOfLine.set(id, tab);
  }
  function removeTab(tab) {
    const ids = dropLines(tab);
    q.tabDel.run(tab);
    tabs.delete(tab);
    lines.delete(tab);
    return ids;
  }

  function docData(doc) {
    return { tabs: tabsOf(doc).map(t => ({ id: t.id, title: t.title, lines: lines.get(t.id) })) };
  }

  const api = {
    /* ---- lines ---- */
    list: tab => tab === undefined ? [...lines.values()].flat() : (lines.get(tab) || []),
    get: id => byId.get(id)?.d,
    tabOf: id => tabOfLine.get(id) || null,
    count: () => byId.size,
    countTab: tab => (lines.get(tab) || []).length,
    /* tab: needed for a new line; without one it goes to the first tab of the newest document */
    put(id, d, tab) {
      const known = tabOfLine.get(id);
      const t = known || tab || api.defaultTab();
      if (!lines.has(t)) throw new Error("no such tab");
      q.put.run(t, id, Number(d.order) || 0, JSON.stringify(d));
      const r = byId.get(id);
      if (r) { const moved = r.d.order !== d.order; r.d = d; if (moved) lines.get(t).sort(byOrder); }
      else { const n = { id, d }; lines.get(t).push(n); byId.set(id, n); tabOfLine.set(id, t); lines.get(t).sort(byOrder); }
    },
    delete(id) {
      const t = tabOfLine.get(id);
      if (!t) return false;
      q.del.run(t, id);
      byId.delete(id);
      tabOfLine.delete(id);
      lines.set(t, lines.get(t).filter(r => r.id !== id));
      return true;
    },
    /* order values 1, 2, 3 … again, same sequence -> {id: order} */
    reorder(tab) {
      const out = {};
      tx(() => lines.get(tab).forEach((r, i) => {
        out[r.id] = i + 1;
        if (r.d.order === i + 1) return;
        r.d = { ...r.d, order: i + 1 };
        q.put.run(tab, r.id, i + 1, JSON.stringify(r.d));
      }));
      return out;
    },
    /* removes every line of one tab (all tabs without an argument); returns their ids */
    clear(tab) {
      if (tab !== undefined) return dropLines(tab);
      return [...lines.keys()].flatMap(dropLines);
    },
    /* up to n non-empty text lines (images skipped) before id in its tab, in the given language (falling back to each line's source) */
    contextBefore(id, lang, n = 4) {
      const rows = lines.get(tabOfLine.get(id)) || [];
      const i = rows.findIndex(r => r.id === id);
      if (i <= 0) return [];
      return rows.slice(Math.max(0, i - 3 * n), i)
        .map(r => (r.d[lang]?.t || r.d[r.d.src]?.t || "")).filter(s => s.trim() && !imageOf(s)).slice(-n);
    },

    /* ---- documents and tabs ---- */
    docs: ({ trash = false } = {}) => [...docs.values()].filter(d => !!d.deleted === trash)
      .sort((a, b) => trash ? b.deleted - a.deleted : b.updated - a.updated)
      .map(d => ({ ...d, tabs: tabsOf(d.id).map(t => ({ id: t.id, title: t.title })), lines: tabsOf(d.id).reduce((n, t) => n + lines.get(t.id).filter(r => !isBlank(r.d)).length, 0) })),
    doc: id => docs.get(id) || null,
    tab: id => tabs.get(id) || null,
    docOf: tab => tabs.get(tab)?.doc || null,
    tabsOf: doc => tabsOf(doc).map(t => ({ ...t })),
    liveTab: tab => { const t = tabs.get(tab); return !!t && !!docs.get(t.doc) && !docs.get(t.doc).deleted; },
    defaultTab() {
      for (const d of liveDocs()) { const t = tabsOf(d.id)[0]; if (t) return t.id; }
      return null;
    },
    createDoc(title, tabTitle0 = tabTitle) {
      const now = Date.now();
      const doc = { id: newId(), title: cleanTitle(title) || docTitle, created: now, updated: now, deleted: null };
      const tab = { id: newId(), doc: doc.id, title: cleanTitle(tabTitle0) || tabTitle, ord: 1 };
      tx(() => { saveDoc(doc); saveTab(tab); });
      docs.set(doc.id, doc); tabs.set(tab.id, tab); lines.set(tab.id, []);
      return { doc: doc.id, tab: tab.id };
    },
    renameDoc(id, title) {
      const d = docs.get(id); const t = cleanTitle(title);
      if (!d || !t) return false;
      d.title = t; saveDoc(d); return true;
    },
    touch(id, at = Date.now()) { const d = docs.get(id); if (d) { d.updated = at; saveDoc(d); } },
    trashDoc(id, at = Date.now()) { const d = docs.get(id); if (!d || d.deleted) return false; d.deleted = at; saveDoc(d); return true; },
    untrashDoc(id) { const d = docs.get(id); if (!d || !d.deleted) return false; d.deleted = null; d.updated = Date.now(); saveDoc(d); return true; },
    /* gone for good: its tabs, lines and versions. Returns the removed line ids */
    purgeDoc(id) {
      if (!docs.has(id)) return null;
      return tx(() => {
        const ids = tabsOf(id).flatMap(t => removeTab(t.id));
        q.vDelDoc.run(id);
        q.docDel.run(id);
        docs.delete(id);
        return ids;
      });
    },
    /* trashed documents older than maxAgeMs; returns the removed line ids */
    purgeTrash(maxAgeMs, now = Date.now()) {
      const old = [...docs.values()].filter(d => d.deleted && now - d.deleted > maxAgeMs);
      return old.flatMap(d => api.purgeDoc(d.id));
    },
    createTab(doc, title) {
      if (!docs.has(doc)) return null;
      const list = tabsOf(doc);
      const tab = { id: newId(), doc, title: cleanTitle(title) || `${tabTitle.replace(/\d+$/, "")}${list.length + 1}`, ord: (list.at(-1)?.ord || 0) + 1 };
      saveTab(tab); tabs.set(tab.id, tab); lines.set(tab.id, []);
      return tab.id;
    },
    renameTab(id, title) {
      const t = tabs.get(id); const s = cleanTitle(title);
      if (!t || !s) return false;
      t.title = s; saveTab(t); return true;
    },
    /* the last tab of a document is never deleted; returns the removed line ids, or null */
    deleteTab(id) {
      const t = tabs.get(id);
      if (!t || tabsOf(t.doc).length <= 1) return null;
      return tx(() => removeTab(id));
    },
    /* move a tab to position `to` (0-based) among its document's tabs */
    moveTab(id, to) {
      const t = tabs.get(id);
      if (!t || !Number.isInteger(to)) return false;
      const list = tabsOf(t.doc).filter(x => x.id !== id);
      list.splice(Math.max(0, Math.min(to, list.length)), 0, t);
      tx(() => list.forEach((x, i) => { if (x.ord !== i + 1) { x.ord = i + 1; saveTab(x); } }));
      return true;
    },
    /* a new document with the same tabs and lines (new ids; links to headings point into the copy) */
    copyDoc(src, title) {
      const from = docs.get(src);
      if (!from) return null;
      const now = Date.now();
      const doc = { id: newId(), title: cleanTitle(title) || from.title, created: now, updated: now, deleted: null };
      const ids = new Map();
      for (const t of tabsOf(src)) for (const r of lines.get(t.id)) ids.set(r.id, newId());
      const relink = s => typeof s === "string" ? s.replace(/\]\(#([a-z0-9]{6,40})\)/g, (m, id) => ids.has(id) ? `](#${ids.get(id)})` : m) : s;
      let first = null;
      tx(() => {
        saveDoc(doc); docs.set(doc.id, doc);
        for (const t of tabsOf(src)) {
          const tab = { id: newId(), doc: doc.id, title: t.title, ord: t.ord };
          saveTab(tab); tabs.set(tab.id, tab); lines.set(tab.id, []);
          first = first || tab.id;
          for (const r of lines.get(t.id)) {
            const d = structuredClone(r.d);
            for (const l of ALL) if (d[l]) d[l].t = relink(d[l].t);
            addLine(tab.id, ids.get(r.id), d);
          }
          lines.get(tab.id).sort(byOrder);
        }
      });
      return { doc: doc.id, tab: first };
    },
    linesOf: doc => tabsOf(doc).reduce((n, t) => n + lines.get(t.id).length, 0),
    /* the document as it is now: {tabs: [{id, title, lines}]} */
    data: doc => docs.has(doc) ? docData(doc) : null,
    /* headings of every tab of a document, for links to a heading: [{tab, id, pre, t: {ja, en, zh}}] */
    headings(doc) {
      const out = [];
      for (const t of tabsOf(doc)) for (const r of lines.get(t.id)) {
        if (!/^ *#{1,6} /.test(r.d.pre || "") || isBlank(r.d)) continue;
        out.push({ tab: t.id, id: r.id, pre: r.d.pre, t: Object.fromEntries(ALL.map(l => [l, textOf(r.d, l)])) });
      }
      return out;
    },

    /* ---- versions ---- */
    /* saves the document as it is now. Without a label, nothing is saved when it is the same as
       the last version; returns the new version's id, or null */
    /* authors: who edited since the last version; when nothing changed they are added to the last one */
    saveVersion(doc, { reason = "auto", label = "", at = Date.now(), authors = [] } = {}) {
      if (!docs.has(doc)) return null;
      const data = docData(doc);
      const json = JSON.stringify(data);
      const hash = createHash("sha256").update(json).digest("hex");
      label = cleanTitle(label, 80);
      const last = q.vLast.get(doc);
      if (last && last.hash === hash) {
        if (authors.length) {
          const had = parseAuthors(q.vGet.get(last.id).authors);
          const all = [...new Set([...had, ...authors])];
          if (all.length !== had.length) q.vAuthors.run(JSON.stringify(all), last.id);
        }
        if (label) { q.vLabel.run(label, last.id); return Number(last.id); }
        return null;
      }
      const imgs = new Set();
      let n = 0;
      for (const t of data.tabs) for (const r of t.lines) { if (!isBlank(r.d)) n++; for (const l of ALL) { const m = imageOf(textOf(r.d, l)); if (m) imgs.add(m); } }
      const r = q.vAdd.run(doc, at, reason, label, hash, n, [...imgs].join(" "), gzipSync(json), JSON.stringify([...new Set(authors)].slice(0, 50)));
      q.vPrune.run(doc, doc, keepVersions);
      return Number(r.lastInsertRowid);
    },
    versions: doc => q.vList.all(doc).map(v => ({ ...v, id: Number(v.id), authors: parseAuthors(v.authors) })),
    version(id) {
      const v = q.vGet.get(id);
      if (!v) return null;
      return { id: Number(v.id), doc: v.doc, at: v.at, reason: v.reason, label: v.label, lines: v.lines, authors: parseAuthors(v.authors), data: JSON.parse(gunzipSync(v.data).toString("utf8")) };
    },
    /* the version saved just before this one, for showing what changed */
    prevVersion(id) {
      const v = q.vGet.get(id);
      const p = v && q.vPrev.get(v.doc, id);
      return p ? api.version(Number(p.id)) : null;
    },
    labelVersion(id, label) { return q.vLabel.run(cleanTitle(label, 80), id).changes > 0; },
    /* images any version still shows (kept by the image sweep, so restoring brings them back) */
    versionImages() { const s = new Set(); for (const r of q.vImgs.all()) for (const n of r.imgs.split(" ")) if (n) s.add(n); return s; },
    /* the document's tabs and lines become those of the version.
       Returns {doc, removed: [line ids no longer there], tabs: [ids of tabs that changed or went]} */
    restoreVersion(id) {
      const v = api.version(id);
      if (!v || !docs.has(v.doc)) return null;
      const doc = v.doc;
      const want = new Map(v.data.tabs.map(t => [t.id, t]));
      return tx(() => {
        const removed = [], changed = [];
        for (const t of tabsOf(doc)) if (!want.has(t.id)) { removed.push(...removeTab(t.id)); changed.push(t.id); }
        v.data.tabs.forEach((vt, i) => {
          let t = tabs.get(vt.id);
          if (t && t.doc !== doc) return;                                    // never take a tab from another document
          if (!t) { t = { id: vt.id, doc, title: vt.title, ord: i + 1 }; tabs.set(t.id, t); lines.set(t.id, []); }
          t.title = vt.title; t.ord = i + 1; saveTab(t);
          removed.push(...dropLines(t.id));
          for (const r of vt.lines) if (!byId.has(r.id)) addLine(t.id, r.id, r.d);
          lines.get(t.id).sort(byOrder);
          changed.push(t.id);
        });
        const back = new Set(byId.keys());
        return { doc, removed: removed.filter(x => !back.has(x)), tabs: changed };
      });
    },
    close: () => db.close(),
  };
  return api;
}
