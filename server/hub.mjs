/* Real-time sync over WebSocket. Each connection looks at one tab (or at none: the document list).
   The tab is chosen with ?tab=<id> on the WebSocket URL (none: ?tab=home), and changed with "open".
   client -> server:
     {t:"open", rid?, tab}                                   look at another tab (or "home")
     {t:"view", langs}                                       the languages on screen: translated first; not acked
     {t:"edits", rid, items:[…]} -> data {codes:{id:code}}   several of these at once:
       {t:"commit", id, lang, text, after?, order?, tab?, keep?, hold?, move?}
            tab: for a new line (default: the open tab). after: the id of the line above ("" = top) for a new
            line, or with move:true for a known one. keep: an empty line stays as spacing (else it is deleted).
            hold: ms to wait before translating (still being typed); another commit starts the wait again.
       {t:"settle", id}                                      done typing: translate now
       {t:"delete", id}
     {t:"commit"|"delete", rid, …}  one alone   {t:"retryAll", rid}      (open tab)
     {t:"docs", rid}                                          -> data {docs, trash}
     {t:"docNew", rid, title?, tabTitle?}                     -> data {doc, tab}
     {t:"docCopy", rid, doc, title} -> data {doc, tab}   {t:"docData", rid, doc} -> data {title, tabs}
     {t:"docRename", rid, doc, title}  {t:"docTrash"|"docRestore"|"docPurge", rid, doc}
     {t:"tabNew", rid, doc, title?} -> data {tab}   {t:"tabRename", rid, tab, title}
     {t:"tabDelete", rid, tab}   {t:"tabMove", rid, tab, to}
     {t:"headings", rid, doc}                                 -> data [{tab, id, pre, t}]
     {t:"locate", rid, id}                                    -> data {tab} (the tab holding a line)
     {t:"versions", rid, doc} -> data [{id, at, reason, label, lines}]
     {t:"version", rid, id} -> data {id, doc, at, reason, label, data:{tabs}}
     {t:"versionSave", rid, doc, label} -> data {id}   {t:"versionLabel", rid, id, label}
     {t:"restore", rid, id}
     {t:"cursor", id?, lang?, a?, b?}                         where this person's caret is (no id: none); not acked
   server -> client:
     {t:"docs", docs}                                         every live document with its tabs; on connect and on every change
     {t:"snapshot", doc, tab, blocks:[{id,d}], status:{id:{busy,fail}}, limits, you}      you: this connection's id
     {t:"presence", doc, peers:[{cid, name, tab, cursor}]}    who has the document open, and where their caret is
     {t:"upsert", tab, id, d} | {t:"delete", tab, id} | {t:"status", tab, id, busy, fail}   (open tab only)
     {t:"partial", tab, id, lang, ver, text}                  a translation as it is being written
     {t:"order", tab, orders:{id:order}}                      the tab was renumbered (same sequence)
     {t:"versionsChanged", doc}
     {t:"gone"}                                              the open document went to the trash: back to the list
     {t:"ack", rid, ok, code?, data?}
   Close codes: 4401 = token expired (client reconnects; a lapsed Access session then shows login),
                4400 = protocol error, 4429 = too many messages.                                    */
import { randomBytes } from "node:crypto";
import { ALL, parse, norm, textOf, needsTranslation, imageOf } from "../public/line.mjs";
import { nameFrom } from "./auth.mjs";

const ID_RE = /^[a-z0-9]{6,40}$/;
const rid = () => randomBytes(9).toString("base64url");
const TRASH_DAYS = 30;
const MAX_HOLD = 10 * 60_000;

export function makeHub({ store, getQueue, limits, memory = null, onClear = () => {}, log = () => {} }) {
  const clients = new Map();               // ws -> client {ws, tab, user, name, cid, cursor}   (tab null: the document list)
  let actor = null;                        // the client whose message is being handled (for "who edited")
  const queue = () => getQueue();
  const L = { maxDocs: 500, maxTabsPerDoc: 50, versionQuietMs: 120_000, versionMaxMs: 600_000, ...limits };

  const send = (ws, m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
  const toTab = (tab, m) => { if (!tab) return; const s = JSON.stringify(m); for (const [ws, c] of clients) if (c.tab === tab && ws.readyState === 1) ws.send(s); };
  const toAll = m => { const s = JSON.stringify(m); for (const ws of clients.keys()) if (ws.readyState === 1) ws.send(s); };

  function statusOf(tab) {
    const out = {};
    for (const r of store.list(tab)) {
      const s = queue().status(r.id);
      if (s.busy || s.fail) out[r.id] = s;
    }
    return out;
  }
  const snapshot = tab => ({ t: "snapshot", doc: store.docOf(tab), tab, blocks: store.list(tab), status: statusOf(tab), limits: { maxLineChars: L.maxLineChars, maxImageBytes: L.maxImageBytes } });
  const docsMsg = () => ({ t: "docs", docs: store.docs() });
  const docsChanged = () => toAll(docsMsg());

  function onStatus(id) { const tab = store.tabOf(id); if (tab) toTab(tab, { t: "status", tab, id, ...queue().status(id) }); }
  function onPartial(id, lang, ver, text) {
    const tab = store.tabOf(id);
    if (!tab) return;
    const s = JSON.stringify({ t: "partial", tab, id, lang, ver, text });
    for (const [ws, c] of clients) if (c.tab === tab && c.langs.includes(lang) && ws.readyState === 1) ws.send(s);
  }
  /* languages somebody has on screen for this line's tab */
  function wanted(id) {
    const tab = store.tabOf(id), out = new Set();
    for (const c of clients.values()) if (c.tab === tab) for (const l of c.langs) out.add(l);
    return out;
  }
  const langsOf = x => { const a = (Array.isArray(x) ? x : String(x || "").split(",")).filter(l => ALL.includes(l)); return a.length ? a : ALL; };
  function onUpdate(id) { const d = store.get(id), tab = store.tabOf(id); if (d) toTab(tab, { t: "upsert", tab, id, d }); }

  /* the tab a connection should look at: the one asked for if it still exists, else the first tab of
     that document, else of the newest document. "home" (the document list): none */
  function resolveTab(want, fallbackDoc) {
    if (want === "home") return null;
    if (want && store.liveTab(want)) return want;
    const doc = fallbackDoc && store.doc(fallbackDoc) && !store.doc(fallbackDoc).deleted ? fallbackDoc : null;
    if (doc) return store.tabsOf(doc)[0]?.id || store.defaultTab();
    return store.defaultTab() || store.createDoc().tab;
  }
  function look(c, tab) {
    const before = c.tab ? store.docOf(c.tab) : null;
    c.tab = tab; c.cursor = null;
    if (tab && c.ws) send(c.ws, { ...snapshot(tab), you: c.cid });
    presenceChanged(before);
    presenceChanged(tab ? store.docOf(tab) : null);
  }

  /* ---- presence: who has each document open, and where their caret is (sent at most every 60 ms) ---- */
  const presencePending = new Set();
  let presenceTimer = null;
  function presenceChanged(doc) {
    if (!doc) return;
    presencePending.add(doc);
    if (!presenceTimer) presenceTimer = setTimeout(flushPresence, 60);
  }
  function flushPresence() {
    presenceTimer = null;
    const docs = [...presencePending]; presencePending.clear();
    const all = [...clients.values()].filter(c => c.tab);
    for (const doc of docs) {
      const on = all.filter(c => store.docOf(c.tab) === doc);
      const m = JSON.stringify({ t: "presence", doc, peers: on.map(c => ({ cid: c.cid, name: c.name, tab: c.tab, cursor: c.cursor })) });
      for (const c of on) if (c.ws.readyState === 1) c.ws.send(m);
    }
  }
  const okOff = n => Number.isInteger(n) && n >= 0 && n <= 100_000;
  function setCursor(c, m) {
    const cur = (typeof m.id === "string" && ID_RE.test(m.id) && ALL.includes(m.lang) && okOff(m.a) && okOff(m.b))
      ? { id: m.id, lang: m.lang, a: m.a, b: m.b } : null;
    if (JSON.stringify(cur) === JSON.stringify(c.cursor)) return;
    c.cursor = cur;
    if (c.tab) presenceChanged(store.docOf(c.tab));
  }
  /* after tabs or documents went away: anyone looking at a deleted tab goes to the first tab of its
     document (gone: tab -> doc); when the document itself is gone, back to the document list */
  function rehome(gone) {
    for (const c of clients.values()) {
      if (!c.tab || store.liveTab(c.tab)) continue;
      const doc = gone.get(c.tab);
      if (doc && docLive(doc)) look(c, resolveTab(null, doc));
      else { look(c, null); send(c.ws, { t: "gone" }); }
    }
  }

  /* ---- versions: one after editing pauses (quiet), at least every versionMaxMs while it goes on ---- */
  const dirty = new Map();                 // doc -> {first, timer, authors}
  function edited(doc) {
    if (!doc) return;
    const now = Date.now();
    store.touch(doc, now);
    let s = dirty.get(doc);
    if (!s) { s = { first: now, timer: 0, authors: new Set() }; dirty.set(doc, s); }
    if (actor) s.authors.add(actor.name);
    clearTimeout(s.timer);
    s.timer = setTimeout(() => checkpoint(doc), Math.max(0, Math.min(L.versionQuietMs, s.first + L.versionMaxMs - now)));
    s.timer.unref?.();
  }
  function checkpoint(doc, reason = "auto", label = "") {
    const s = dirty.get(doc);
    if (s) { clearTimeout(s.timer); dirty.delete(doc); }
    const id = store.saveVersion(doc, { reason, label, authors: s ? [...s.authors] : [] });
    if (id) toAll({ t: "versionsChanged", doc });
    return id;
  }
  function flushVersions() { for (const doc of [...dirty.keys()]) checkpoint(doc); }

  /* the order value for a line that goes right after `after` ("" = first; unknown: last). Halving the gap
     between two neighbours runs out of digits after some 50 inserts at one place: renumber the tab first */
  function orderAfter(tab, after, id) {
    const at = () => {
      const rows = store.list(tab).filter(x => x.id !== id);
      if (!rows.length) return [0, 2];
      if (after === "") return [rows[0].d.order - 2, rows[0].d.order];
      const i = rows.findIndex(x => x.id === after);
      const k = i < 0 ? rows.length - 1 : i;
      return [rows[k].d.order, rows[k + 1]?.d.order ?? rows[k].d.order + 2];
    };
    let [lo, hi] = at();
    if (hi - lo < 1e-6) {
      const orders = store.reorder(tab);
      toTab(tab, { t: "order", tab, orders });
      [lo, hi] = at();
    }
    return (lo + hi) / 2;
  }

  function forgetAll(ids) { for (const id of ids) queue().forget(id); }
  function resume(tabIds) {
    for (const tab of tabIds) for (const r of store.list(tab)) if (needsTranslation(r.d)) queue().enqueue(r.id, "system");
  }
  const docLive = doc => { const d = store.doc(doc); return !!d && !d.deleted; };

  function commit(c, m) {
    const { id, lang } = m;
    if (!ID_RE.test(id) || !ALL.includes(lang) || typeof m.text !== "string") return "bad_request";
    const text = norm(m.text);
    if (text.length > L.maxStoreChars) return "line_too_long";
    const known = store.get(id);
    const tab = known ? store.tabOf(id) : (typeof m.tab === "string" ? m.tab : c.tab);
    if (!tab || !store.liveTab(tab)) return "gone";

    if (!text.trim() && !m.keep) return remove(id);      // emptied line: remove it everywhere
    const p = parse(text);
    const move = known && m.move && typeof m.after === "string";
    const hold = Math.max(0, Math.min(Number(m.hold) || 0, MAX_HOLD));
    if (known && p.body === textOf(known, lang)) {       // only the marker (or the place) changed: no retranslation
      if (p.pre !== (known.pre || "") || move) {
        store.put(id, { ...store.get(id), pre: p.pre, order: move ? orderAfter(tab, m.after, id) : known.order });
        onUpdate(id); edited(store.docOf(tab));
      }
      if (!hold) queue().settle(id);
      return { data: { id, tab } };
    }
    if (!known && store.count() >= L.maxLines) return "quota_exceeded";
    if (known) memory?.learn(known);                     // so that undoing this brings the translations back
    const ver = rid();
    const last = store.list(tab).at(-1);
    const order = (!known || move) && typeof m.after === "string" ? orderAfter(tab, m.after, id)
      : known ? store.get(id).order
      : (Number.isFinite(m.order) ? m.order : (last ? last.d.order + 1 : 1));
    const d = { ...(known || {}), order, pre: p.pre, src: lang, ver, at: Date.now(), by: c.name, [lang]: { t: p.body, ver } };
    if (imageOf(p.body) || !p.body.trim()) for (const l of ALL) d[l] = { t: p.body, ver };   // an image (or nothing) is the same in every language
    else for (const [l, t] of Object.entries(memory?.recall(lang, p.body) || {})) d[l] = { t, ver };
    store.put(id, d, tab);
    onUpdate(id);
    edited(store.docOf(tab));
    queue().enqueue(id, c.agent ? "system" : c.user, { hold });
    return { data: { id, tab } };
  }
  function remove(id) {
    const tab = store.tabOf(id);
    if (!tab || !store.liveTab(tab)) return null;
    memory?.learn(store.get(id));
    if (store.delete(id)) { queue().forget(id); toTab(tab, { t: "delete", tab, id }); edited(store.docOf(tab)); }
    return null;
  }

  /* runs one message for a client (a WebSocket, or an agent such as the MCP server).
     Returns an error code, or null, or {data} */
  function exec(c, m) {
    actor = c;
    try { return handle(c, m); } finally { actor = null; }
  }
  function handle(c, m) {
    const user = c.user;
    switch (m.t) {
      case "commit": return commit(c, m);
      case "cursor": setCursor(c, m); return null;
      case "delete": return ID_RE.test(m.id) ? remove(m.id) : "bad_request";
      case "settle":
        if (!ID_RE.test(m.id)) return "bad_request";
        queue().settle(m.id);
        return null;
      case "edits": {
        if (!Array.isArray(m.items) || m.items.length > 500) return "bad_request";
        const codes = {};
        for (const x of m.items) {
          if (!x || typeof x !== "object" || !["commit", "delete", "settle"].includes(x.t)) return "bad_request";
          const r = handle(c, x);
          if (typeof r === "string") codes[x.id] = r;
        }
        return { data: { codes } };
      }
      case "view": c.langs = langsOf(m.langs); return null;
      case "open": {
        if (typeof m.tab !== "string") return "bad_request";
        if (m.langs) c.langs = langsOf(m.langs);
        look(c, resolveTab(m.tab));
        return null;
      }
      case "retryAll":
        if (!c.tab) return "gone";
        for (const r of store.list(c.tab)) {
          if (!needsTranslation(r.d) || queue().status(r.id).busy === r.d.ver) continue;
          const code = queue().enqueue(r.id, user);
          if (code === "rate_limited" || code === "queue_full") return code;
        }
        return null;
      /* ---- documents ---- */
      case "docs": return { data: { docs: store.docs(), trash: store.docs({ trash: true }), trashDays: TRASH_DAYS } };
      case "docNew": {
        if (store.docs().length >= L.maxDocs) return "too_many_docs";
        const r = store.createDoc(m.title, m.tabTitle);
        docsChanged();
        log({ ev: "doc_new", user });
        return { data: r };
      }
      case "docCopy": {
        if (!docLive(m.doc)) return "bad_request";
        if (store.docs().length >= L.maxDocs) return "too_many_docs";
        if (store.count() + store.linesOf(m.doc) > L.maxLines) return "quota_exceeded";
        const r = store.copyDoc(m.doc, m.title);
        resume(store.tabsOf(r.doc).map(t => t.id));     // lines still waiting for a translation
        docsChanged();
        log({ ev: "doc_copy", user });
        return { data: r };
      }
      case "docData": {                                 // the whole document, for a download
        const d = store.doc(m.doc);
        if (!d || d.deleted) return "bad_request";
        return { data: { title: d.title, ...store.data(m.doc) } };
      }
      case "docRename":
        if (!store.renameDoc(m.doc, m.title)) return "bad_request";
        docsChanged();
        return null;
      case "docTrash": {
        if (!docLive(m.doc)) return "bad_request";
        checkpoint(m.doc, "trash");
        store.trashDoc(m.doc);
        forgetAll(store.tabsOf(m.doc).flatMap(t => store.list(t.id).map(r => r.id)));
        docsChanged();
        rehome(new Map());
        log({ ev: "doc_trash", user });
        return null;
      }
      case "docRestore":
        if (!store.untrashDoc(m.doc)) return "bad_request";
        resume(store.tabsOf(m.doc).map(t => t.id));
        docsChanged();
        return null;
      case "docPurge": {
        const d = store.doc(m.doc);
        if (!d || !d.deleted) return "bad_request";      // only from the trash
        forgetAll(store.purgeDoc(m.doc));
        docsChanged();
        onClear();
        log({ ev: "doc_purge", user });
        return null;
      }

      /* ---- tabs ---- */
      case "tabNew": {
        if (!docLive(m.doc)) return "bad_request";
        if (store.tabsOf(m.doc).length >= L.maxTabsPerDoc) return "too_many_tabs";
        const tab = store.createTab(m.doc, m.title);
        edited(m.doc);
        docsChanged();
        return { data: { tab } };
      }
      case "tabRename": {
        if (!store.liveTab(m.tab) || !store.renameTab(m.tab, m.title)) return "bad_request";
        edited(store.docOf(m.tab));
        docsChanged();
        return null;
      }
      case "tabDelete": {
        if (!store.liveTab(m.tab)) return "bad_request";
        const doc = store.docOf(m.tab);
        if (store.tabsOf(doc).length <= 1) return "last_tab";
        checkpoint(doc, "tab_delete");
        forgetAll(store.deleteTab(m.tab));
        edited(doc);
        docsChanged();
        rehome(new Map([[m.tab, doc]]));
        log({ ev: "tab_delete", user });
        return null;
      }
      case "tabMove": {
        if (!store.liveTab(m.tab) || !store.moveTab(m.tab, m.to)) return "bad_request";
        edited(store.docOf(m.tab));
        docsChanged();
        return null;
      }
      case "headings":
        if (!docLive(m.doc)) return "bad_request";
        return { data: store.headings(m.doc) };
      case "locate": {
        const tab = typeof m.id === "string" ? store.tabOf(m.id) : null;
        if (!tab || !store.liveTab(tab)) return "not_found";
        return { data: { tab, doc: store.docOf(tab) } };
      }

      /* ---- versions ---- */
      case "versions":
        if (!store.doc(m.doc)) return "bad_request";
        return { data: store.versions(m.doc) };
      case "version": {
        const v = Number.isInteger(m.id) ? store.version(m.id) : null;
        if (!v) return "not_found";
        if (m.prev) v.prev = store.prevVersion(m.id);     // to show what changed in this version
        return { data: v };
      }
      case "versionSave": {
        if (!docLive(m.doc)) return "bad_request";
        const id = checkpoint(m.doc, "manual", m.label || "");
        return { data: { id } };
      }
      case "versionLabel":
        if (!Number.isInteger(m.id) || typeof m.label !== "string" || !store.labelVersion(m.id, m.label)) return "bad_request";
        toAll({ t: "versionsChanged", doc: store.version(m.id)?.doc });
        return null;
      case "restore": {
        const v = Number.isInteger(m.id) ? store.version(m.id) : null;
        if (!v || !docLive(v.doc)) return "not_found";
        const before = new Map(store.tabsOf(v.doc).map(t => [t.id, v.doc]));
        checkpoint(v.doc, "restore");                    // the state before the restore stays in the history
        const r = store.restoreVersion(m.id);
        forgetAll(r.removed);
        resume(r.tabs.filter(t => store.liveTab(t)));
        store.touch(v.doc);
        docsChanged();
        for (const cc of clients.values()) if (cc.tab && r.tabs.includes(cc.tab) && store.liveTab(cc.tab)) send(cc.ws, { ...snapshot(cc.tab), you: cc.cid });
        rehome(before);
        toAll({ t: "versionsChanged", doc: v.doc });
        log({ ev: "restore", user });
        return null;
      }
      default: return "bad_request";
    }
  }

  function attach(ws, ident, { tab, langs } = {}) {
    const c = { ws, tab: null, user: ident.sub, name: ident.name || nameFrom(ident.sub), cid: rid(), cursor: null, langs: langsOf(langs) };
    clients.set(ws, c);
    ws.isAlive = true;
    let budget = { n: 0, at: Date.now() };
    let expTimer = null;
    if (ident.exp) {
      const ms = Math.max(1000, ident.exp * 1000 - Date.now());
      expTimer = setTimeout(() => ws.close(4401, "token expired"), Math.min(ms, 2 ** 31 - 1));
    }
    ws.on("pong", () => { ws.isAlive = true; });
    ws.on("message", (raw, isBinary) => {
      const now = Date.now();
      if (now - budget.at > 60_000) budget = { n: 0, at: now };
      if (++budget.n > 600) { ws.close(4429, "too many messages"); return; }
      let m;
      try { m = isBinary ? null : JSON.parse(raw.toString("utf8")); } catch { m = null; }
      if (!m || typeof m !== "object" || typeof m.t !== "string") { ws.close(4400, "bad message"); return; }
      let r;
      if (m.t === "cursor") {                          // caret moves: cheap, frequent, no ack, own limit
        const now2 = Date.now();
        if (now2 - (c.cursorAt || 0) < 80) return;
        c.cursorAt = now2;
        budget.n--;
      }
      try { r = exec(c, m); }
      catch (e) { r = "server_error"; log({ ev: "handle_error", t: m.t, err: String(e?.message || e) }); }
      const code = typeof r === "string" ? r : null;
      if (m.rid !== undefined) send(ws, { t: "ack", rid: String(m.rid).slice(0, 40), ok: !code, code: code || undefined, data: r && typeof r === "object" ? r.data : undefined });
    });
    ws.on("close", () => { clients.delete(ws); clearTimeout(expTimer);
      if (![...clients.values()].some(x => x.user === c.user)) queue()?.settleUser?.(c.user);      // nobody is typing any more
       if (c.tab) presenceChanged(store.docOf(c.tab)); });
    ws.on("error", () => {});
    send(ws, docsMsg());
    look(c, resolveTab(typeof tab === "string" && tab ? tab : null));
  }

  /* keep the tunnel from idling the connection out, and drop dead peers */
  const beat = setInterval(() => {
    for (const ws of clients.keys()) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, 25_000);
  beat.unref();

  /* the trash empties itself */
  const purge = () => {
    const ids = store.purgeTrash(TRASH_DAYS * 86_400_000);
    if (ids.length) { if (queue()) forgetAll(ids); onClear(); }
  };
  setTimeout(purge, 0).unref?.();
  const purgeTimer = setInterval(purge, 6 * 3600_000); purgeTimer.unref();

  /* a client without a connection, for the MCP server: same rules, shown as `name` in the history */
  const agent = (name, user = "agent:" + name) => ({ ws: null, tab: null, user, name, cid: rid(), cursor: null, langs: [], agent: true });
  return { attach, exec, agent, onStatus, onUpdate, onPartial, wanted, clients: clients.keys.bind(clients), flushVersions, stop: () => { clearInterval(beat); clearInterval(purgeTimer); flushVersions(); } };
}
