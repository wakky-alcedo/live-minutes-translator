/* Translation queue: the LLM handles one line into one language at a time.
   - Jobs are line ids; the text is read when a job starts, so a line edited several times while
     waiting is translated once, in its latest form.
   - Order: languages somebody is looking at come first (`wanted`), then the rest in the background.
     Within that, people take turns, so one person's bulk paste does not hold up everyone else.
   - A line being typed can be held back (`hold` ms); settle(id) or the end of the hold starts it.
   - A translation that is no longer needed (the line was edited or deleted) is stopped at once, and
     a background one also gives way to a line somebody is waiting for.
   - `ready` (a promise) holds the worker until the model is loaded.
   - Timeouts and an unreachable server are tried once more right away, then again by themselves
     after a while (autoRetryMs, doubling), so an outage repairs itself. */
import { ALL, parse, textOf, verOf, needsTranslation } from "../public/line.mjs";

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

export const RETRY_CODES = new Set(["timeout", "unavailable"]);

export function makeQueue({ store, translator, limits, memory = null, ready = null, retryDelayMs = 2000, autoRetryMs = 60_000, partialMs = 150,
  wanted = () => null, onStatus = () => {}, onUpdate = () => {}, onPartial = () => {}, log = () => {} }) {
  const jobs = new Map();           // id -> {user, ver, failed: Map(lang -> code), tries, t0}
  const perUser = new Map();        // user -> [id]
  const turn = [];                  // users with queued jobs, in round-robin order
  const holds = new Map();          // id -> {user, timer}
  const buckets = new Map();        // user -> {tokens, at}
  const failed = new Map();         // id -> {ver, msg, code}
  const later = new Map();          // id -> {timer, n}: automatic retries
  let busy = null;                  // {id, ver, langs, ac, wanted}
  let running = false, isReady = !ready;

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
    failed.set(id, { ver, msg, code: FAIL_MSG[code] ? code : "error" });   // msg: Japanese, kept for older clients; the page shows code in its own UI language
    onStatus(id);
  }
  function clearFail(id) { if (failed.delete(id)) onStatus(id); }
  function clearHold(id) { const h = holds.get(id); if (h) { clearTimeout(h.timer); holds.delete(id); } return h; }
  function clearLater(id) { const x = later.get(id); if (x) { clearTimeout(x.timer); later.delete(id); } }

  function drop(id) {                                        // out of the waiting list
    const j = jobs.get(id);
    if (!j) return;
    jobs.delete(id);
    const list = perUser.get(j.user).filter(x => x !== id);
    if (list.length) perUser.set(j.user, list);
    else { perUser.delete(j.user); turn.splice(turn.indexOf(j.user), 1); }
  }
  const stopIfOld = (id, ver) => { if (busy && busy.id === id && busy.ver !== ver) busy.ac.abort(); };

  /* returns null when queued (or nothing to do), or a failure code */
  function enqueue(id, user, { hold = 0, auto = false } = {}) {
    const d = store.get(id);
    stopIfOld(id, d?.ver);
    clearHold(id);
    if (!auto) clearLater(id);
    if (!d || !needsTranslation(d)) { drop(id); clearFail(id); return null; }
    if (textOf(d, d.src).length > limits.maxLineChars) { drop(id); setFail(id, d.ver, "too_long"); return "too_long"; }
    if (hold > 0) {
      drop(id); clearFail(id);
      const timer = setTimeout(() => { holds.delete(id); enqueue(id, user); }, hold);
      timer.unref?.();
      holds.set(id, { user, timer });
      return null;
    }
    const old = jobs.get(id);
    if (old) {                                               // already waiting; it will pick up the latest text
      old.ver = d.ver; old.failed.clear();
      clearFail(id); kick(); return null;
    }
    const list = perUser.get(user) || [];
    if (user !== "system" && list.length >= limits.maxPendingPerUser) { setFail(id, d.ver, "queue_full"); return "queue_full"; }
    if (!take(user)) { setFail(id, d.ver, "rate_limited"); return "rate_limited"; }
    clearFail(id);
    list.push(id);
    perUser.set(user, list);
    jobs.set(id, { user, ver: d.ver, failed: new Map(), tries: 0, ms: 0 });
    if (!turn.includes(user)) turn.push(user);
    if (busy && !busy.wanted && isWanted(id)) busy.ac.abort("later");
    kick();
    return null;
  }
  /* the typing pause is over (the caret left the line): translate now */
  function settle(id) { const h = clearHold(id); if (h) enqueue(id, h.user); }
  function settleUser(user) { for (const [id, h] of [...holds]) if (h.user === user) settle(id); }

  function forget(id) {
    clearHold(id); clearLater(id); drop(id);
    failed.delete(id);
    if (busy?.id === id) busy.ac.abort();
  }

  function missing(id) {
    const d = store.get(id), j = jobs.get(id);
    if (!d) return [];
    return ALL.filter(l => l !== d.src && verOf(d, l) !== d.ver && !j?.failed.has(l));
  }
  function isWanted(id) { const w = wanted(id); return !w || missing(id).some(l => w.has(l)); }

  /* the next line and the languages to do: first something being looked at, then anything */
  function next() {
    for (const pass of [1, 2]) {
      for (let k = 0; k < turn.length; k++) {
        const user = turn[k];
        for (const id of perUser.get(user)) {
          const miss = missing(id), w = wanted(id);
          const pick = pass === 1 && w ? miss.filter(l => w.has(l)) : miss;
          if (!pick.length && miss.length) continue;
          turn.splice(k, 1); turn.push(user);                // this person's turn is used
          return { id, langs: translator.batch ? miss : pick.slice(0, 1), wanted: pass === 1 };
        }
      }
    }
    return null;
  }

  function finish(id) {
    const j = jobs.get(id), d = store.get(id);
    drop(id);
    if (!d) return;
    const codes = [...j.failed.values()];
    if (!codes.length) { clearFail(id); clearLater(id); }
    else {
      const others = ALL.filter(l => l !== d.src).length;
      const code = codes.find(c => RETRY_CODES.has(c)) || codes[0];
      setFail(id, d.ver, codes.length < others ? "partial" : code);
      if (RETRY_CODES.has(code) && autoRetryMs > 0) {
        const n = (later.get(id)?.n || 0) + 1;
        clearLater(id);
        if (n <= 6) {
          const timer = setTimeout(() => enqueue(id, "system", { auto: true }), autoRetryMs * 2 ** (n - 1));
          timer.unref?.();
          later.set(id, { timer, n });
        }
      }
    }
    log({ ev: "translate", ms: j.ms, chars: textOf(d, d.src).length, ok: !codes.length, code: codes[0], tries: j.tries > 1 ? j.tries : undefined });
  }

  async function runOne({ id, langs, wanted: w }) {
    const d = store.get(id), j = jobs.get(id);
    if (!d || !langs.length) return finish(id);
    const { ver, src } = d;
    const body = textOf(d, src);
    const ac = new AbortController();
    busy = { id, ver, langs, ac, wanted: w };
    onStatus(id);
    const t0 = Date.now();
    let shown = 0;
    let out = {}, code = null, want = langs, tries = 0;
    for (;;) {
      tries++;
      code = null;
      try {
        const r = await translator.translate({
          src, targets: want, body, signal: ac.signal,
          kind: parse(d.pre + body).kind,
          context: store.contextBefore(id, src, 4),
          onPartial: (lang, text) => { const now = Date.now(); if (!ac.signal.aborted && now - shown >= partialMs) { shown = now; onPartial(id, lang, ver, text); } },
        });
        Object.assign(out, r);
        code = r?.error?.code || null;                     // partial result: why the rest failed
      } catch (e) {
        code = (e && e.code) || "error";
      }
      if (ac.signal.aborted) break;
      want = want.filter(t => !(typeof out[t] === "string" && out[t]));
      if (!want.length || !RETRY_CODES.has(code) || tries >= 2) break;
      await new Promise(r => setTimeout(r, retryDelayMs));
      if (ac.signal.aborted) break;
    }
    busy = null;
    j.ms += Date.now() - t0;
    j.tries = Math.max(j.tries, tries);
    const now = store.get(id);
    if (!now || now.ver !== ver) {                          // edited or deleted meanwhile: drop it (the new text has its own job)
      log({ ev: "translate_dropped", ms: Date.now() - t0 });
      if (jobs.get(id) === j && j.ver === ver) drop(id);
      onStatus(id);
      return;
    }
    if (ac.signal.aborted) { onStatus(id); return; }        // gave way to another line; still in the list
    const patch = {};
    for (const t of langs) if (typeof out[t] === "string" && out[t]) patch[t] = { t: out[t], ver };
    if (Object.keys(patch).length) {
      const full = { ...now, ...patch };
      store.put(id, full);
      memory?.learn(full);
      onUpdate(id);
    }
    for (const t of langs) if (!patch[t]) j.failed.set(t, code || "invalid_output");
    if (jobs.get(id) === j && !missing(id).length) finish(id);
    onStatus(id);
  }

  async function kick() {
    if (running) return;
    running = true;
    try {
      if (!isReady) { await ready; isReady = true; }
      for (let x = next(); x; x = next()) {
        try { await runOne(x); } catch (e) { busy = null; drop(x.id); log({ ev: "queue_error", err: String(e?.message || e) }); }
      }
    } finally { running = false; }
  }

  return {
    enqueue, settle, settleUser, forget,
    fail: setFail,
    status: id => ({
      busy: busy && busy.id === id ? busy.ver : null,
      langs: busy && busy.id === id ? busy.langs : undefined,
      fail: failed.get(id) || null,
    }),
    pending: () => jobs.size,
    idle: () => !running && !jobs.size && !holds.size,
    stop: () => { for (const id of [...holds.keys()]) clearHold(id); for (const id of [...later.keys()]) clearLater(id); busy?.ac.abort(); },
  };
}
