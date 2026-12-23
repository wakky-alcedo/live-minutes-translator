import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeQueue } from "../server/queue.mjs";
import { makeMemory } from "../server/memory.mjs";
import { openStore } from "../server/store.mjs";
import { makeHub } from "../server/hub.mjs";
import { loadProfile, makeProfileTranslator } from "../server/llm/index.mjs";
import { ALL, textOf, verOf } from "../public/line.mjs";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 2000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await sleep(5); } };
const limits = { maxLineChars: 10000, maxStoreChars: 20000, maxLines: 5000, ratePerMin: 6000, maxPendingPerUser: 5000 };

/* store + hub + queue with a translator that logs what it is asked */
function rig({ ms = 5, view = null, ...opt } = {}) {
  const store = openStore(":memory:");
  const tab = store.defaultTab();
  const asked = [];
  const translator = { async translate({ targets, body, signal, onPartial }) {
    asked.push(targets[0] + ":" + body);
    onPartial?.(targets[0], body.slice(0, 1));
    await new Promise((ok, ng) => { const t = setTimeout(ok, ms); signal?.addEventListener("abort", () => { clearTimeout(t); ng(Object.assign(new Error(), { code: "aborted" })); }); });
    return Object.fromEntries(targets.map(t => [t, `[${t}] ${body}`]));
  } };
  const memory = makeMemory();
  let queue;
  const hub = makeHub({ store, getQueue: () => queue, limits, memory });
  queue = makeQueue({ store, translator, limits, memory, onStatus: hub.onStatus, onUpdate: hub.onUpdate, ...(view ? { wanted: () => new Set(view) } : {}), ...opt });
  const me = hub.agent("t");
  const put = (id, text, more = {}) => hub.exec(me, { t: "commit", id, lang: "ja", text, tab, ...more });
  const done = id => { const d = store.get(id); return d && ALL.every(l => verOf(d, l) === d.ver); };
  return { store, tab, asked, hub, queue, me, put, done, close: () => { queue.stop(); hub.stop(); store.close(); } };
}

test("languages on screen are translated first, for every line", async () => {
  const r = rig({ view: ["ja", "zh"] });
  for (const i of [1, 2, 3]) r.put("line000" + i, "行" + i);
  await until(() => r.queue.idle());
  assert.deepEqual(r.asked.map(x => x.slice(0, 2)), ["zh", "zh", "zh", "en", "en", "en"]);
  r.close();
});

test("a background translation gives way to one somebody waits for, and is done later", async () => {
  const r = rig({ ms: 60, wanted: id => new Set(id === "line0002" ? ["en"] : []) });
  r.put("line0001", "裏");
  await sleep(20);
  r.put("line0002", "表");
  await until(() => r.queue.idle());
  assert.equal(r.asked[1], "en:表", JSON.stringify(r.asked));
  assert.ok(r.done("line0001") && r.done("line0002"));
  r.close();
});

test("typing: nothing is translated while held; settle starts it; an edit stops the old translation", async () => {
  const r = rig({ ms: 80 });
  r.put("line0001", "よ", { hold: 5000 });
  r.put("line0001", "予算", { hold: 5000 });
  await sleep(30);
  assert.deepEqual(r.asked, []);
  assert.equal(r.store.get("line0001").ja.t, "予算", "but it is saved at once");
  r.hub.exec(r.me, { t: "settle", id: "line0001" });
  await until(() => r.asked.length === 1);
  const t0 = Date.now();
  r.put("line0001", "予算案");
  await until(() => r.done("line0001"));
  assert.ok(Date.now() - t0 < 230, "the old one was cut short");
  assert.equal(r.store.get("line0001").en.t, "[en] 予算案");
  r.put("line0002", "短い", { hold: 40 });
  await until(() => r.done("line0002"));
  r.close();
});

test("undo: the earlier text gets its translations back without the model, also after a delete", async () => {
  const r = rig();
  r.put("line0001", "予算");
  await until(() => r.queue.idle());
  r.put("line0001", "予算案");
  await until(() => r.queue.idle());
  const n = r.asked.length;
  r.put("line0001", "予算", { hold: 5000 });
  assert.ok(r.done("line0001"), "at once");
  assert.equal(r.store.get("line0001").zh.t, "[zh] 予算");
  r.hub.exec(r.me, { t: "delete", id: "line0001" });
  r.put("line0001", "予算", { after: "" });
  assert.ok(r.done("line0001"));
  assert.equal(r.asked.length, n);
  r.close();
});

test("200 lines pasted at one place keep their order and are all translated", async () => {
  const r = rig({ ms: 0 });
  r.put("line0001", "上"); r.put("line0002", "下");
  const ids = Array.from({ length: 200 }, (_, i) => "past" + String(i).padStart(4, "0"));
  // each new line goes right after the first one, so the gap is halved 200 times
  for (const id of ids) r.put(id, "行 " + id, { after: "line0001" });
  assert.deepEqual(r.store.list(r.tab).map(x => x.id), ["line0001", ...ids.toReversed(), "line0002"]);
  assert.equal(new Set(r.store.list(r.tab).map(x => x.d.order)).size, 202);
  await until(() => r.queue.idle(), 8000);
  assert.ok(ids.every(r.done));
  r.close();
});

test("blank lines can be kept, moved lines keep their translation", async () => {
  const r = rig();
  r.put("line0001", "一"); r.put("line0002", "", { keep: true, after: "line0001" }); r.put("line0003", "三", { after: "line0002" });
  await until(() => r.queue.idle());
  assert.equal(r.store.list(r.tab).length, 3);
  assert.equal(r.store.docs()[0].lines, 2, "blank lines are not counted");
  const n = r.asked.length;
  r.put("line0003", "三", { after: "", move: true });
  assert.deepEqual(r.store.list(r.tab).map(x => x.id), ["line0003", "line0001", "line0002"]);
  assert.equal(r.asked.length, n);
  r.put("line0002", "");
  assert.equal(r.store.get("line0002"), undefined, "without keep an empty text deletes");
  r.close();
});

test("an outage repairs itself", async () => {
  const store = openStore(":memory:");
  let up = false;
  const q = makeQueue({ store, limits, retryDelayMs: 1, autoRetryMs: 30, translator: { async translate({ targets }) {
    if (!up) throw Object.assign(new Error(), { code: "unavailable" });
    return { [targets[0]]: "ok" };
  } } });
  store.put("line0001", { order: 1, pre: "", src: "ja", ver: "1", ja: { t: "予算", ver: "1" } });
  q.enqueue("line0001", "u");
  await until(() => q.status("line0001").fail?.code === "unavailable");
  up = true;
  await until(() => textOf(store.get("line0001"), "zh") === "ok");
  assert.equal(q.status("line0001").fail, null);
  q.stop(); store.close();
});

test("LLM stream: pieces arrive as they are written; silence times out; abort cancels", async () => {
  const s = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const j = JSON.parse(b), text = j.messages.at(-1).content;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (content, finish_reason = null) => res.write("data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }) + "\n\n");
    for (const w of ["Check ", "the ", "budget"]) { send(w); await sleep(40); if (text === "止まる") return; }
    send("", "stop"); res.end("data: [DONE]\n\n");
  });
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  const p = { ...loadProfile(process.cwd(), { LLM_PROFILE: "plamo3-2b" }), baseUrl: `http://127.0.0.1:${s.address().port}`, timeoutMs: 100 };
  const tr = makeProfileTranslator(p), seen = [];
  const job = (body, more) => ({ src: "ja", targets: ["en"], body, kind: "p", context: [], onPartial: (l, t) => seen.push(t), ...more });
  try {
    assert.deepEqual(await tr.translate(job("予算を確認")), { en: "Check the budget" }, "120 ms in all, but never 100 ms silent");
    assert.deepEqual(seen, ["Check", "Check the", "Check the budget"]);
    await assert.rejects(tr.translate(job("止まる")), { code: "timeout" });
    const ac = new AbortController(); setTimeout(() => ac.abort(), 20);
    await assert.rejects(tr.translate(job("予算", { signal: ac.signal })), { code: "aborted" });
  } finally { s.closeAllConnections(); s.close(); }
});

test("context sent to the model stays short, however long the lines before are", async () => {
  let sys = null;
  const s = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    sys = JSON.parse(b).messages.find(m => m.role === "system")?.content || "";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: "Check the budget" }, finish_reason: "stop" }] }));
  });
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  try {
    const p = { ...loadProfile(process.cwd(), { LLM_PROFILE: "plamo3-2b" }), baseUrl: `http://127.0.0.1:${s.address().port}` };
    await makeProfileTranslator(p).translate({ src: "ja", targets: ["en"], body: "予算を確認", kind: "p", context: ["古い行", "長".repeat(5000) + "。最後の文です", "すぐ上の行"] });
    assert.ok(sys.length < 500, String(sys.length));
    assert.ok(sys.includes("すぐ上の行") && sys.includes("最後の文です"));
  } finally { s.closeAllConnections(); s.close(); }
});
