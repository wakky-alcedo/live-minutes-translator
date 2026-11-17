/* Translation queue: the LLM handles one line at a time.
   - Jobs are line ids. The version is read when the job starts, so a line edited
     several times while waiting is translated once, in its latest form.
   - Each person has their own FIFO; the worker takes turns between people, so one
     person's bulk paste does not hold up everyone else.
   - The version is checked again before writing back: a stale translation is dropped. */
import { ALL, parse, textOf, needsTranslation } from "../public/line.mjs";

export const FAIL_MSG = {
  rate_limited: "呼び出しが多すぎます。少し待って再翻訳してください",
  queue_full: "翻訳待ちの行が多すぎます。少し待って再翻訳してください",
  too_long: "長すぎるため翻訳しません",
  timeout: "翻訳に時間がかかりすぎました",
  unavailable: "翻訳サーバーに接続できません",
  invalid_output: "翻訳結果を読み取れませんでした",
  partial: "一部の言語を翻訳できませんでした",
  error: "一時的なエラー",
};

export function makeQueue({ store, translator, limits, onStatus = () => {}, onUpdate = () => {}, log = () => {} }) {
  const perUser = new Map();        // user -> [id]
  const owner = new Map();          // id -> user (queued jobs only)
  const turn = [];                  // users with queued jobs, in round-robin order
  const buckets = new Map();        // user -> {tokens, at}
  const failed = new Map();         // id -> {ver, msg}
  let busy = null;                  // {id, ver}
  let running = false;

  function take(user) {
    if (user === "system") return true;
    const now = Date.now(), cap = limits.ratePerMin;
    const b = buckets.get(user) || { tokens: cap, at: now };
    b.tokens = Math.min(cap, b.tokens + (now - b.at) * cap / 60_000);
    b.at = now;
    buckets.set(user, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  function setFail(id, ver, code) {
    const msg = code === "too_long" ? `${FAIL_MSG.too_long}（${limits.maxLineChars}文字まで）` : (FAIL_MSG[code] || FAIL_MSG.error);
    failed.set(id, { ver, msg });
    onStatus(id);
  }
  function clearFail(id) { if (failed.delete(id)) onStatus(id); }

  /* returns null when queued (or nothing to do), or a failure code */
  function enqueue(id, user) {
    const d = store.get(id);
    if (!d || !needsTranslation(d)) return null;
    if (textOf(d, d.src).length > limits.maxLineChars) { setFail(id, d.ver, "too_long"); return "too_long"; }
    if (owner.has(id)) { clearFail(id); return null; }       // already waiting; will pick up the latest version
    const list = perUser.get(user) || [];
    if (user !== "system" && list.length >= limits.maxPendingPerUser) { setFail(id, d.ver, "queue_full"); return "queue_full"; }
    if (!take(user)) { setFail(id, d.ver, "rate_limited"); return "rate_limited"; }
    clearFail(id);
    list.push(id);
    perUser.set(user, list);
    owner.set(id, user);
    if (!turn.includes(user)) turn.push(user);
    kick();
    return null;
  }

  function forget(id) {
    const user = owner.get(id);
    if (user) {
      owner.delete(id);
      const list = perUser.get(user).filter(x => x !== id);
      if (list.length) perUser.set(user, list); else { perUser.delete(user); turn.splice(turn.indexOf(user), 1); }
    }
    failed.delete(id);
  }

  function next() {
    while (turn.length) {
      const user = turn.shift();
      const list = perUser.get(user);
      const id = list.shift();
      owner.delete(id);
      if (list.length) turn.push(user); else perUser.delete(user);
      return id;
    }
    return null;
  }

  async function runOne(id) {
    const d = store.get(id);
    if (!d || !needsTranslation(d)) return;
    const { ver, src } = d;
    const body = textOf(d, src);
    const targets = ALL.filter(l => l !== src);
    busy = { id, ver };
    onStatus(id);
    const t0 = Date.now();
    let out = {}, code = null;
    try {
      out = await translator.translate({
        src, targets, body,
        kind: parse(d.pre + body).kind,
        context: store.contextBefore(id, src, 4),
      });
    } catch (e) {
      code = (e && e.code) || "error";
    }
    busy = null;
    const now = store.get(id);
    if (!now || now.ver !== ver) {                          // edited or deleted meanwhile: drop it
      log({ ev: "translate_dropped", ms: Date.now() - t0 });
      onStatus(id);
      return;
    }
    const patch = {};
    for (const t of targets) if (typeof out?.[t] === "string" && out[t]) patch[t] = { t: out[t], ver };
    if (Object.keys(patch).length) {
      store.put(id, { ...now, ...patch });
      onUpdate(id);
    }
    const missing = targets.filter(t => !patch[t]);
    if (missing.length) setFail(id, ver, code || (Object.keys(patch).length ? "partial" : "invalid_output"));
    else clearFail(id);
    log({ ev: "translate", ms: Date.now() - t0, chars: body.length, ok: !missing.length, code: code || undefined });
    onStatus(id);
  }

  async function kick() {
    if (running) return;
    running = true;
    try {
      for (let id = next(); id; id = next()) {
        try { await runOne(id); } catch (e) { busy = null; log({ ev: "queue_error", err: String(e?.message || e) }); }
      }
    } finally { running = false; }
  }

  return {
    enqueue, forget,
    fail: setFail,
    status: id => ({
      busy: busy && busy.id === id ? busy.ver : null,
      fail: failed.get(id) || null,
    }),
    snapshot: () => ({ busy, failed: Object.fromEntries(failed) }),
    pending: () => owner.size,
    idle: () => !running && !owner.size,
  };
}
