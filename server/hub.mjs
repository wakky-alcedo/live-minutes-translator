/* Real-time sync over WebSocket.
   client -> server: {t:"commit", rid, id, lang, text, order?} | {t:"delete", rid, id}
                     {t:"retryAll", rid} | {t:"clearAll", rid}
   server -> client: {t:"snapshot", blocks:[{id,d}], status:{id:{busy,fail}}, limits}
                     {t:"upsert", id, d} | {t:"delete", id} | {t:"status", id, busy, fail}
                     {t:"ack", rid, ok, code?}
   Close codes: 4401 = token expired (client reconnects; a lapsed Access session then shows login),
                4400 = protocol error, 4429 = too many messages.                                    */
import { randomBytes } from "node:crypto";
import { ALL, parse, norm, textOf, needsTranslation, imageOf } from "../public/line.mjs";

const ID_RE = /^[a-z0-9]{6,40}$/;
const rid = () => randomBytes(9).toString("base64url");

export function makeHub({ store, getQueue, limits, onClear = () => {}, log = () => {} }) {
  const clients = new Set();
  const queue = () => getQueue();

  const send = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
  const broadcast = m => { const s = JSON.stringify(m); for (const ws of clients) if (ws.readyState === 1) ws.send(s); };

  function statusAll() {
    const out = {};
    for (const r of store.list()) {
      const s = queue().status(r.id);
      if (s.busy || s.fail) out[r.id] = s;
    }
    return out;
  }
  const snapshot = () => ({ t: "snapshot", blocks: store.list(), status: statusAll(), limits: { maxLineChars: limits.maxLineChars, maxImageBytes: limits.maxImageBytes } });

  function onStatus(id) { broadcast({ t: "status", id, ...queue().status(id) }); }
  function onUpdate(id) { const d = store.get(id); if (d) broadcast({ t: "upsert", id, d }); }

  function commit(user, m) {
    const { id, lang } = m;
    if (!ID_RE.test(id) || !ALL.includes(lang) || typeof m.text !== "string") return "bad_request";
    const text = norm(m.text);
    if (text.length > limits.maxStoreChars) return "line_too_long";
    const known = store.get(id);

    if (!text.trim()) {                                  // emptied line: remove it everywhere
      if (known) { store.delete(id); queue().forget(id); broadcast({ t: "delete", id }); }
      return null;
    }
    const p = parse(text);
    if (known && p.body === textOf(known, lang)) {       // only the marker changed: no retranslation
      if (p.pre !== (known.pre || "")) { store.put(id, { ...known, pre: p.pre }); onUpdate(id); }
      return null;
    }
    if (!known && store.count() >= limits.maxLines) return "quota_exceeded";
    const ver = rid();
    const last = store.list().at(-1);
    const order = known ? known.order
      : (Number.isFinite(m.order) ? m.order : (last ? last.d.order + 1 : 1));
    const d = { ...(known || {}), order, pre: p.pre, src: lang, ver, at: Date.now(), [lang]: { t: p.body, ver } };
    if (imageOf(p.body)) for (const l of ALL) d[l] = { t: p.body, ver };   // an image is the same in every language
    store.put(id, d);
    onUpdate(id);
    queue().enqueue(id, user);
    return null;
  }

  function handle(ws, user, m) {
    switch (m.t) {
      case "commit": return commit(user, m);
      case "delete":
        if (!ID_RE.test(m.id)) return "bad_request";
        if (store.delete(m.id)) { queue().forget(m.id); broadcast({ t: "delete", id: m.id }); }
        return null;
      case "retryAll":
        for (const r of store.list()) {
          if (!needsTranslation(r.d) || queue().status(r.id).busy === r.d.ver) continue;
          const code = queue().enqueue(r.id, user);
          if (code === "rate_limited" || code === "queue_full") return code;
        }
        return null;
      case "clearAll":
        for (const r of store.list()) queue().forget(r.id);
        store.clear();
        broadcast(snapshot());
        onClear();
        log({ ev: "clear_all", user });
        return null;
      default: return "bad_request";
    }
  }

  function attach(ws, ident) {
    const user = ident.sub;
    clients.add(ws);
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
      let code;
      try { code = handle(ws, user, m); }
      catch (e) { code = "server_error"; log({ ev: "handle_error", t: m.t, err: String(e?.message || e) }); }
      if (m.rid !== undefined) send(ws, { t: "ack", rid: String(m.rid).slice(0, 40), ok: !code, code: code || undefined });
    });
    ws.on("close", () => { clients.delete(ws); clearTimeout(expTimer); });
    ws.on("error", () => {});
    send(ws, snapshot());
  }

  /* keep the tunnel from idling the connection out, and drop dead peers */
  const beat = setInterval(() => {
    for (const ws of clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, 25_000);
  beat.unref();

  return { attach, onStatus, onUpdate, clients, stop: () => clearInterval(beat) };
}
