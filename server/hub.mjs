/* Real-time sync over WebSocket. Each connection looks at one tab (or at none: the document list).
   The tab is chosen with ?tab=<id> on the WebSocket URL (none: ?tab=home), and changed with "open".
   client -> server:
     {t:"open", rid?, tab}                                   look at another tab (or "home")
     {t:"commit", rid, id, lang, text, order?, tab?}         tab: for a new line (default: the open tab)
     {t:"delete", rid, id}   {t:"retryAll", rid}   {t:"clearAll", rid}      (open tab)
     {t:"docs", rid}                                          -> data {docs, trash}
     {t:"docNew", rid, title?, tabTitle?}                     -> data {doc, tab}
     {t:"docRename", rid, doc, title}  {t:"docTrash"|"docRestore"|"docPurge", rid, doc}
     {t:"tabNew", rid, doc, title?} -> data {tab}   {t:"tabRename", rid, tab, title}
     {t:"tabDelete", rid, tab}   {t:"tabMove", rid, tab, to}
     {t:"headings", rid, doc}                                 -> data [{tab, id, pre, t}]
     {t:"locate", rid, id}                                    -> data {tab} (the tab holding a line)
     {t:"versions", rid, doc} -> data [{id, at, reason, label, lines}]
     {t:"version", rid, id} -> data {id, doc, at, reason, label, data:{tabs}}
     {t:"versionSave", rid, doc, label} -> data {id}   {t:"versionLabel", rid, id, label}
     {t:"restore", rid, id}
   server -> client:
     {t:"docs", docs}                                         every live document with its tabs; on connect and on every change
     {t:"snapshot", doc, tab, blocks:[{id,d}], status:{id:{busy,fail}}, limits}
     {t:"upsert", tab, id, d} | {t:"delete", tab, id} | {t:"status", tab, id, busy, fail}   (open tab only)
     {t:"versionsChanged", doc}
     {t:"gone"}                                              the open document went to the trash: back to the list
     {t:"ack", rid, ok, code?, data?}
   Close codes: 4401 = token expired (client reconnects; a lapsed Access session then shows login),
                4400 = protocol error, 4429 = too many messages.                                    */
import { randomBytes } from "node:crypto";
import { ALL, parse, norm, textOf, needsTranslation, imageOf } from "../public/line.mjs";

const ID_RE = /^[a-z0-9]{6,40}$/;
const rid = () => randomBytes(9).toString("base64url");
const TRASH_DAYS = 30;

export function makeHub({ store, getQueue, limits, onClear = () => {}, log = () => {} }) {
  const clients = new Map();               // ws -> {tab}   (tab null: the document list)
  const queue = () => getQueue();
  const L = { maxDocs: 500, maxTabsPerDoc: 50, versionQuietMs: 120_000, versionMaxMs: 600_000, ...limits };

  const send = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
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
  function look(ws, tab) {
    const c = clients.get(ws);
    if (!c) return;
    c.tab = tab;
    if (tab) send(ws, snapshot(tab));
  }
  /* after tabs or documents went away: anyone looking at a deleted tab goes to the first tab of its
     document (gone: tab -> doc); when the document itself is gone, back to the document list */
  function rehome(gone) {
    for (const [ws, c] of clients) {
      if (!c.tab || store.liveTab(c.tab)) continue;
      const doc = gone.get(c.tab);
      if (doc && docLive(doc)) look(ws, resolveTab(null, doc));
      else { c.tab = null; send(ws, { t: "gone" }); }
    }
  }

  /* ---- versions: one after editing pauses (quiet), at least every versionMaxMs while it goes on ---- */
  const dirty = new Map();                 // doc -> {first, timer}
  function edited(doc) {
    if (!doc) return;
    const now = Date.now();
    store.touch(doc, now);
    let s = dirty.get(doc);
    if (!s) { s = { first: now, timer: 0 }; dirty.set(doc, s); }
    clearTimeout(s.timer);
    s.timer = setTimeout(() => checkpoint(doc), Math.max(0, Math.min(L.versionQuietMs, s.first + L.versionMaxMs - now)));
    s.timer.unref?.();
  }
  function checkpoint(doc, reason = "auto", label = "") {
    const s = dirty.get(doc);
    if (s) { clearTimeout(s.timer); dirty.delete(doc); }
    const id = store.saveVersion(doc, { reason, label });
    if (id) toAll({ t: "versionsChanged", doc });
    return id;
  }
  function flushVersions() { for (const doc of [...dirty.keys()]) checkpoint(doc); }

  function forgetAll(ids) { for (const id of ids) queue().forget(id); }
  function resume(tabIds) {
    for (const tab of tabIds) for (const r of store.list(tab)) if (needsTranslation(r.d)) queue().enqueue(r.id, "system");
  }
  const docLive = doc => { const d = store.doc(doc); return !!d && !d.deleted; };

  function commit(user, c, m) {
    const { id, lang } = m;
    if (!ID_RE.test(id) || !ALL.includes(lang) || typeof m.text !== "string") return "bad_request";
    const text = norm(m.text);
    if (text.length > L.maxStoreChars) return "line_too_long";
    const known = store.get(id);
    const tab = known ? store.tabOf(id) : (typeof m.tab === "string" ? m.tab : c.tab);
    if (!tab || !store.liveTab(tab)) return "gone";

    if (!text.trim()) {                                  // emptied line: remove it everywhere
      if (known) { store.delete(id); queue().forget(id); toTab(tab, { t: "delete", tab, id }); edited(store.docOf(tab)); }
      return null;
    }
    const p = parse(text);
    if (known && p.body === textOf(known, lang)) {       // only the marker changed: no retranslation
      if (p.pre !== (known.pre || "")) { store.put(id, { ...known, pre: p.pre }); onUpdate(id); edited(store.docOf(tab)); }
      return null;
    }
    if (!known && store.count() >= L.maxLines) return "quota_exceeded";
    const ver = rid();
    const last = store.list(tab).at(-1);
    const order = known ? known.order
      : (Number.isFinite(m.order) ? m.order : (last ? last.d.order + 1 : 1));
    const d = { ...(known || {}), order, pre: p.pre, src: lang, ver, at: Date.now(), [lang]: { t: p.body, ver } };
    if (imageOf(p.body)) for (const l of ALL) d[l] = { t: p.body, ver };   // an image is the same in every language
    store.put(id, d, tab);
    onUpdate(id);
    edited(store.docOf(tab));
    queue().enqueue(id, user);
    return null;
  }

  /* returns an error code, or null, or {data} */
  function handle(ws, user, m) {
    const c = clients.get(ws);
    switch (m.t) {
      case "commit": return commit(user, c, m);
      case "delete": {
        if (!ID_RE.test(m.id)) return "bad_request";
        const tab = store.tabOf(m.id);
        if (tab && store.liveTab(tab) && store.delete(m.id)) { queue().forget(m.id); toTab(tab, { t: "delete", tab, id: m.id }); edited(store.docOf(tab)); }
        return null;
      }
      case "open": {
        if (typeof m.tab !== "string") return "bad_request";
        look(ws, resolveTab(m.tab));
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
      case "clearAll": {
        if (!c.tab) return "gone";
        const tab = c.tab, doc = store.docOf(tab);
        checkpoint(doc, "clear");                        // what is thrown away stays in the history
        forgetAll(store.clear(tab));
        edited(doc);
        toTab(tab, snapshot(tab));
        docsChanged();
        onClear();
        log({ ev: "clear_tab", user });
        return null;
      }

      /* ---- documents ---- */
      case "docs": return { data: { docs: store.docs(), trash: store.docs({ trash: true }), trashDays: TRASH_DAYS } };
      case "docNew": {
        if (store.docs().length >= L.maxDocs) return "too_many_docs";
        const r = store.createDoc(m.title, m.tabTitle);
        docsChanged();
        log({ ev: "doc_new", user });
        return { data: r };
      }
      case "docRename":
        if (!store.renameDoc(m.doc, m.title)) return "bad_request";
        docsChanged();
        return null;
      case "docTrash": {
        if (!docLive(m.doc)) return "bad_request";
        checkpoint(m.doc, "trash");
        store.trashDoc(m.doc);
        for (const id of store.tabsOf(m.doc).flatMap(t => store.list(t.id).map(r => r.id))) queue().forget(id);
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
        return v ? { data: v } : "not_found";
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
        for (const [ws, cc] of clients) if (cc.tab && r.tabs.includes(cc.tab) && store.liveTab(cc.tab)) send(ws, snapshot(cc.tab));
        rehome(before);
        toAll({ t: "versionsChanged", doc: v.doc });
        log({ ev: "restore", user });
        return null;
      }
      default: return "bad_request";
    }
  }

  function attach(ws, ident, { tab } = {}) {
    const user = ident.sub;
    clients.set(ws, { tab: null });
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
      try { r = handle(ws, user, m); }
      catch (e) { r = "server_error"; log({ ev: "handle_error", t: m.t, err: String(e?.message || e) }); }
      const code = typeof r === "string" ? r : null;
      if (m.rid !== undefined) send(ws, { t: "ack", rid: String(m.rid).slice(0, 40), ok: !code, code: code || undefined, data: r && typeof r === "object" ? r.data : undefined });
    });
    ws.on("close", () => { clients.delete(ws); clearTimeout(expTimer); });
    ws.on("error", () => {});
    send(ws, docsMsg());
    look(ws, resolveTab(typeof tab === "string" && tab ? tab : null));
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

  return { attach, onStatus, onUpdate, clients: clients.keys.bind(clients), flushVersions, stop: () => { clearInterval(beat); clearInterval(purgeTimer); flushVersions(); } };
}
