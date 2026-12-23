import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { loadProfile, makeProfileTranslator } from "../server/llm/index.mjs";
import { makeQueue } from "../server/queue.mjs";

const sleep = ms => new Promise(r => setTimeout(r, ms));

test("warmup waits for a slow first load, then succeeds", async () => {
  let calls = 0;
  const s = http.createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      calls++;
      if (calls === 1) await sleep(400);                 // model loading: slower than the per-line timeout
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "Hello" }, finish_reason: "stop" }] }));
    });
  });
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  try {
    const p = { ...loadProfile(process.cwd(), { LLM_PROFILE: "plamo3-2b" }), baseUrl: `http://127.0.0.1:${s.address().port}`, timeoutMs: 100 };
    const tr = makeProfileTranslator(p);
    const ev = [];
    assert.equal(await tr.warmup({ warmupMs: 5000, log: e => ev.push(e) }), true);
    assert.equal(ev[0].ev, "llm_warm");
  } finally { s.close(); }
});

test("warmup gives up when the server never answers", async () => {
  const p = { ...loadProfile(process.cwd(), { LLM_PROFILE: "plamo3-2b" }), baseUrl: "http://127.0.0.1:1", timeoutMs: 100 };
  const ev = [];
  assert.equal(await makeProfileTranslator(p).warmup({ warmupMs: 500, log: e => ev.push(e) }), false);
  assert.equal(ev[0].ev, "llm_warm_failed");
});

function memStore(d) {
  const m = new Map([["line01", d]]);
  return { get: id => m.get(id), put: (id, v) => m.set(id, v), contextBefore: () => [] };
}
const limits = { maxLineChars: 500, ratePerMin: 60, maxPendingPerUser: 50 };
const doc = () => ({ src: "ja", ver: 1, pre: "", ja: { t: "予算", ver: 1 } });

test("queue: holds until ready, then retries a timeout once", async () => {
  const store = memStore(doc());
  let n = 0, release;
  const ready = new Promise(r => { release = r; });
  const translator = { async translate({ targets }) {
    n++;
    if (n === 1) throw Object.assign(new Error("timeout"), { code: "timeout", llm: true });
    return Object.fromEntries(targets.map(t => [t, "budget-" + t]));
  } };
  const ev = [];
  const q = makeQueue({ store, translator, limits, ready, retryDelayMs: 10, log: e => ev.push(e) });
  q.enqueue("line01", "u");
  await sleep(50);
  assert.equal(n, 0, "nothing runs before the model is ready");
  release(true);
  for (let i = 0; i < 50 && !q.idle(); i++) await sleep(10);
  assert.equal(n, 3, "one retry, then the other language");
  assert.equal(store.get("line01").en.t, "budget-en");
  assert.equal(q.status("line01").fail, null);
  assert.equal(ev.at(-1).tries, 2);
});

test("queue: a second timeout fails; other errors are not retried (two languages each)", async () => {
  for (const [code, want] of [["timeout", 4], ["invalid_output", 2]]) {
    const store = memStore(doc());
    let n = 0;
    const translator = { async translate() { n++; throw Object.assign(new Error(code), { code, llm: true }); } };
    const q = makeQueue({ store, translator, limits, retryDelayMs: 10 });
    q.enqueue("line01", "u");
    for (let i = 0; i < 50 && !q.idle(); i++) await sleep(10);
    await sleep(20);
    assert.equal(n, want, code);
    assert.ok(q.status("line01").fail, code);
  }
});

test("queue: a partial result retries only the missing language", async () => {
  const store = memStore(doc());
  const asked = [];
  const translator = { batch: true, async translate({ targets }) {
    asked.push(targets.join(","));
    if (asked.length === 1) {
      const out = { zh: "预算" };
      Object.defineProperty(out, "error", { value: { code: "timeout" } });
      return out;
    }
    return { en: "Budget" };
  } };
  const q = makeQueue({ store, translator, limits, retryDelayMs: 10 });
  q.enqueue("line01", "u");
  for (let i = 0; i < 50 && !q.idle(); i++) await sleep(10);
  await sleep(20);
  assert.deepEqual(asked, ["en,zh", "en"]);
  assert.equal(store.get("line01").en.t, "Budget");
  assert.equal(store.get("line01").zh.t, "预算");
  assert.equal(q.status("line01").fail, null);
});
