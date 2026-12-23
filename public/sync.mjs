/* WebSocket client with an outbox.
   - Edits (commit/delete) go into an outbox kept in localStorage until the server acks them,
     so nothing typed is lost while offline or while the Access login is renewed. They travel in
     batches ({t:"edits", items}), so pasting thousands of lines is a handful of messages.
   - On close it probes /api/me: if the Access session is gone (redirect to the login page,
     or 401/403) the state becomes "expired" and the page offers a reload (which shows the
     login); otherwise it reconnects with backoff. The outbox is flushed on every connect.
   - The connection looks at one tab (h.tab(); "home" = the document list) in some languages
     (h.langs(): those are translated first): sent on the URL when connecting, and with "open" or
     "view" when it changes. Edits carry their tab, so an edit made in one tab and sent after
     switching to another still lands where it was written. */

const OUTBOX_KEY = "sangengo:outbox";
const BATCH_ITEMS = 100, BATCH_CHARS = 40_000;

export function connect(h) {
  let ws = null, state = "connecting", backoff = 500, seq = 0, probeTimer = 0;
  const waiting = new Map();                  // rid -> {resolve, ids: [line id] | null}
  const outbox = new Map();                   // line id -> {m: message (latest wins), rid: the batch it was last sent in}
  try { for (const m of JSON.parse(localStorage.getItem(OUTBOX_KEY) || "[]")) if (m && m.id && m.t) outbox.set(m.id, { m }); } catch {}
  const save = () => { try { localStorage.setItem(OUTBOX_KEY, JSON.stringify([...outbox.values()].map(x => x.m))); } catch {} };

  const setState = s => { if (state !== s) { state = s; h.onState(s); } };
  const url = () => {
    const q = new URLSearchParams(location.search);
    const tab = h.tab();
    if (tab) q.set("tab", tab); else q.delete("tab");
    q.set("langs", h.langs().join(","));
    return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?${q}`;
  };

  function open() {
    clearTimeout(probeTimer);
    setState(state === "expired" ? "expired" : "connecting");
    try { ws = new WebSocket(url()); } catch { return lost(); }
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === "docs") { backoff = 500; h.onDocs(m.docs); if (state !== "open") { setState("open"); flush(); } }
      else if (m.t === "snapshot") { backoff = 500; h.onSnapshot(m); if (state !== "open") { setState("open"); flush(); } }
      else if (m.t === "upsert") h.onUpsert(m.id, m.d, m.tab);
      else if (m.t === "delete") h.onDelete(m.id, m.tab);
      else if (m.t === "order") h.onOrder(m.orders, m.tab);
      else if (m.t === "status") h.onStatus(m.id, { busy: m.busy, langs: m.langs, fail: m.fail }, m.tab);
      else if (m.t === "partial") h.onPartial(m);
      else if (m.t === "versionsChanged") h.onVersions?.(m.doc);
      else if (m.t === "presence") h.onPresence?.(m);
      else if (m.t === "gone") h.onGone?.();
      else if (m.t === "ack") ack(m);
    };
    ws.onclose = () => { ws = null; lost(); };
  }

  async function lost() {
    for (const w of waiting.values()) if (!w.ids) w.resolve({ ok: false, code: "offline" });
    waiting.clear();                          // edits are still in the outbox and go out again on reconnect
    let alive = null;
    try {
      const r = await fetch("/api/me", { redirect: "manual", cache: "no-store", credentials: "same-origin" });
      alive = r.ok ? true : (r.type === "opaqueredirect" || r.status === 401 || r.status === 403) ? false : null;
    } catch { alive = null; }                  // network down, or the login page refused the request
    if (alive === false) { setState("expired"); probeTimer = setTimeout(lost, 30_000); return; }
    setState(alive ? "connecting" : "offline");
    probeTimer = setTimeout(open, alive ? 300 : backoff);
    backoff = Math.min(backoff * 2, 10_000);
  }

  function ack(m) {
    const w = waiting.get(m.rid);
    if (!w) return;
    waiting.delete(m.rid);
    if (w.ids) {
      for (const id of w.ids) if (outbox.get(id)?.rid === m.rid) outbox.delete(id);
      save();
      for (const code of new Set(m.ok ? Object.values(m.data?.codes || {}) : [m.code])) h.onError?.(code);
    }
    h.onAck?.();
    w.resolve?.(m);
  }

  function sendRaw(m) {
    if (!ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify(m));
    return true;
  }

  /* items: messages whose line is in the outbox, or a lone settle */
  function sendItems(items) {
    for (let i = 0; i < items.length;) {
      const batch = [];
      for (let n = 0; i < items.length && batch.length < BATCH_ITEMS && (!batch.length || n < BATCH_CHARS); i++) { batch.push(items[i]); n += (items[i].text || "").length + 80; }
      const rid = "o" + (++seq);
      if (!sendRaw({ t: "edits", rid, items: batch })) return;
      const ids = batch.filter(m => m.t !== "settle").map(m => m.id);
      for (const id of ids) outbox.get(id).rid = rid;
      waiting.set(rid, { ids });
    }
  }
  const flush = () => sendItems([...outbox.values()].map(x => x.m));

  /* line edits: queued until acked, survive reloads. A newer edit of a line replaces the one before it,
     but keeps where a line not yet on the server belongs */
  function edits(items) {
    const out = [];
    for (const m of items) {
      const old = outbox.get(m.id)?.m;
      if (m.t === "settle") { if (old?.hold) { const { hold, ...rest } = old; outbox.get(m.id).m = rest; } out.push(m); continue; }
      const next = m.t === "commit" && old?.t === "commit" && m.after === undefined && old.after !== undefined
        ? { ...m, after: old.after, ...(old.move ? { move: true } : {}) } : m;
      outbox.set(m.id, { m: next });
      out.push(next);
    }
    save();
    if (state === "open") sendItems(out);
  }

  /* everything else (tabs, documents, versions): only while connected; resolves with the ack ({ok, code, data}) */
  function call(m) {
    return new Promise(resolve => {
      const rid = "c" + (++seq);
      if (!sendRaw({ ...m, rid })) return resolve({ ok: false, code: "offline" });
      waiting.set(rid, { ids: null, resolve });
    });
  }

  open();
  return {
    edits,
    open: tab => { sendRaw({ t: "open", tab: tab || "home", langs: h.langs() }); },
    view: () => { sendRaw({ t: "view", langs: h.langs() }); },
    cursor: c => { sendRaw({ t: "cursor", ...(c || {}) }); },        // where the caret is; lost when offline, which is fine
    call: (t, args = {}) => call({ ...args, t }),
    retryAll: () => call({ t: "retryAll" }),
    pending: id => outbox.has(id),
    pendingCount: () => outbox.size,
    state: () => state,
    retryNow: () => { clearTimeout(probeTimer); open(); },
  };
}
