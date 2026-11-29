/* WebSocket client with an outbox.
   - Edits (commit/delete) go into an outbox kept in localStorage until the server acks them,
     so nothing typed is lost while offline or while the Access login is renewed.
   - On close it probes /api/me: if the Access session is gone (redirect to the login page,
     or 401/403) the state becomes "expired" and the page offers a reload (which shows the
     login); otherwise it reconnects with backoff. The outbox is flushed on every connect.
   - The connection looks at one tab (h.tab(); "home" = the document list): sent on the URL when
     connecting, and with "open" when it changes. Edits carry their tab, so an edit made in
     one tab and sent after switching to another still lands where it was written. */

const OUTBOX_KEY = "sangengo:outbox";

export function connect(h) {
  let ws = null, state = "connecting", backoff = 500, seq = 0, probeTimer = 0;
  const waiting = new Map();                  // rid -> {resolve, key}
  const outbox = new Map();                   // line id -> message (latest wins)
  try { for (const m of JSON.parse(localStorage.getItem(OUTBOX_KEY) || "[]")) if (m && m.id) outbox.set(m.id, m); } catch {}
  const save = () => { try { localStorage.setItem(OUTBOX_KEY, JSON.stringify([...outbox.values()])); } catch {} };

  const setState = s => { if (state !== s) { state = s; h.onState(s); } };
  const url = () => {
    const q = new URLSearchParams(location.search);
    const tab = h.tab();
    if (tab) q.set("tab", tab); else q.delete("tab");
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
      else if (m.t === "status") h.onStatus(m.id, { busy: m.busy, fail: m.fail }, m.tab);
      else if (m.t === "versionsChanged") h.onVersions?.(m.doc);
      else if (m.t === "presence") h.onPresence?.(m);
      else if (m.t === "gone") h.onGone?.();
      else if (m.t === "ack") ack(m);
    };
    ws.onclose = () => { ws = null; lost(); };
  }

  async function lost() {
    for (const w of waiting.values()) if (!w.key) w.resolve({ ok: false, code: "offline" });
    for (const [rid, w] of waiting) if (!w.key) waiting.delete(rid);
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
    if (w.key && outbox.get(w.key)?.rid === m.rid) { outbox.delete(w.key); save(); }
    if (!m.ok && h.onError) h.onError(m.code);
    if (h.onAck) h.onAck();
    w.resolve(m);
  }

  function sendRaw(m) {
    if (!ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify(m));
    return true;
  }

  function flush() {
    for (const [key, m] of outbox) {
      const rid = "o" + (++seq);
      m.rid = rid;
      waiting.set(rid, { key, resolve: () => {} });
      sendRaw(m);
    }
    save();
  }

  /* line edits: queued until acked, survive reloads */
  function edit(m) {
    const rid = "o" + (++seq);
    m.rid = rid;
    outbox.set(m.id, m);
    save();
    waiting.set(rid, { key: m.id, resolve: () => {} });
    sendRaw(m);
  }

  /* everything else (tabs, documents, versions): only while connected; resolves with the ack ({ok, code, data}) */
  function call(m) {
    return new Promise(resolve => {
      const rid = "c" + (++seq);
      if (!sendRaw({ ...m, rid })) return resolve({ ok: false, code: "offline" });
      waiting.set(rid, { key: null, resolve });
    });
  }

  open();
  return {
    commit: (id, lang, text, order, tab) => edit({ t: "commit", id, lang, text, order, tab }),
    open: tab => { sendRaw({ t: "open", tab: tab || "home" }); },
    cursor: c => { sendRaw({ t: "cursor", ...(c || {}) }); },        // where the caret is; lost when offline, which is fine
    call: (t, args = {}) => call({ ...args, t }),
    del: id => edit({ t: "delete", id }),
    retryAll: () => call({ t: "retryAll" }),
    clearAll: () => call({ t: "clearAll" }),
    pending: id => outbox.has(id),
    pendingCount: () => outbox.size,
    state: () => state,
    retryNow: () => { clearTimeout(probeTimer); open(); },
  };
}
