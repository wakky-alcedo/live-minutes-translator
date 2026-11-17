import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanLine, acceptable, extractJson } from "../server/llm/parse.mjs";
import { fill, loadProfile, makeProfileTranslator } from "../server/llm/index.mjs";
import http from "node:http";

test("cleanLine", () => {
  assert.equal(cleanLine("```\nCheck the budget\n```"), "Check the budget");
  assert.equal(cleanLine("<think>hmm</think>\nCheck the budget"), "Check the budget");
  assert.equal(cleanLine("Translation: Check the budget\n\nNote: I kept it short."), "Check the budget");
  assert.equal(cleanLine("「予算を確認する」", "Check the budget"), "予算を確認する");
  assert.equal(cleanLine("「予算」", "「budget」"), "「予算」");
  assert.equal(cleanLine("   "), null);
  assert.equal(cleanLine(undefined), null);
});

test("acceptable", () => {
  assert.ok(acceptable("Check the budget", "予算を確認する"));
  assert.ok(!acceptable("x".repeat(200), "予算"));
  assert.ok(!acceptable("LINE: <<< 予算 >>>", "予算"));
  assert.ok(!acceptable("", "予算"));
  const zh = "佐藤提出，年底咨询会增加，希望提前发布";
  assert.ok(acceptable("Sato suggested that since there will be more year-end consultation meetings, it would be better to release it early.", zh, { tgt: "en" }));
  assert.ok(!acceptable("x".repeat(300), zh, { tgt: "en" }));
  assert.ok(!acceptable("x".repeat(110), zh, { tgt: "ja" }));
});

test("extractJson", () => {
  assert.deepEqual(extractJson('Sure! {"en": "Hi {there}", "zh": "你好"} done'), { en: "Hi {there}", zh: "你好" });
  assert.deepEqual(extractJson('```json\n{"en":"a\\"b"}\n```'), { en: 'a"b' });
  assert.deepEqual(extractJson('{"en": "cut off", "zh": "你'), { en: "cut off" });
  assert.equal(extractJson("no json here"), null);
});

test("fill: single pass and optional blocks", () => {
  assert.equal(fill("A {text} B", { text: "{context}" , context: "X" }), "A {context} B");
  assert.equal(fill("{?context}ctx:{context}|{/context}{text}", { context: "", text: "t" }), "t");
  assert.equal(fill("{?context}ctx:{context}|{/context}{text}", { context: "c", text: "t" }), "ctx:c|t");
});

function fakeLlm(handler) {
  return new Promise(ok => {
    const reqs = [];
    const s = http.createServer(async (req, res) => {
      let b = ""; for await (const c of req) b += c;
      const body = JSON.parse(b); reqs.push(body);
      const out = handler(body);
      if (out === "hang") return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    }).listen(0, "127.0.0.1", () => ok({ s, reqs, url: `http://127.0.0.1:${s.address().port}` }));
  });
}
const root = new URL("..", import.meta.url).pathname;
const reply = (content, finish = "stop") => ({ choices: [{ message: { content }, finish_reason: finish }] });

test("plamo profile: per-language calls with template kwargs and context", async () => {
  const f = await fakeLlm(b => reply(b.chat_template_kwargs.target_lang === "en" ? "Check the budget" : "确认预算"));
  const p = loadProfile(root, { LLM_PROFILE: "plamo3-2b", LLM_BASE_URL: f.url });
  const t = makeProfileTranslator(p);
  const out = await t.translate({ src: "ja", targets: ["en", "zh"], body: "予算を確認する", kind: "ul", context: ["定例会議"] });
  assert.deepEqual(out, { en: "Check the budget", zh: "确认预算" });
  assert.equal(f.reqs.length, 2);
  assert.deepEqual(f.reqs[1].chat_template_kwargs, { source_lang: "ja", target_lang: "zh-hans" });
  assert.equal(f.reqs[0].messages[0].content, "定例会議");
  assert.equal(f.reqs[0].messages.at(-1).content, "予算を確認する");
  f.s.close();
});

test("hy-mt profile: no context block when there is no context", async () => {
  const f = await fakeLlm(() => reply("Check the budget"));
  const t = makeProfileTranslator(loadProfile(root, { LLM_PROFILE: "hy-mt2-1.8b", LLM_BASE_URL: f.url }));
  await t.translate({ src: "ja", targets: ["en"], body: "予算を確認する", kind: "p", context: [] });
  const u = f.reqs[0].messages.at(-1).content;
  assert.ok(u.startsWith("Translate the following text into English."), u);
  assert.ok(!u.includes("Background"));
  f.s.close();
});

test("json profile: one call, schema, partial and bad outputs", async () => {
  let n = 0;
  const f = await fakeLlm(() => [reply('{"en":"Check the budget","zh":"确认预算"}'), reply('{"en":"Only English"}'), reply("I cannot do that.")][n++]);
  const t = makeProfileTranslator(loadProfile(root, { LLM_PROFILE: "qwen3.5-4b", LLM_BASE_URL: f.url }));
  const job = { src: "ja", targets: ["en", "zh"], body: "予算を確認する", kind: "p", context: [] };
  assert.deepEqual(await t.translate(job), { en: "Check the budget", zh: "确认预算" });
  assert.equal(f.reqs[0].response_format.type, "json_schema");
  assert.deepEqual(await t.translate(job), { en: "Only English" });
  await assert.rejects(t.translate(job), { code: "invalid_output" });
  f.s.close();
});

test("errors: truncated output, server down, timeout", async () => {
  const f = await fakeLlm(b => b.messages.at(-1).content.includes("slow") ? "hang" : reply("cut", "length"));
  const t = makeProfileTranslator(loadProfile(root, { LLM_PROFILE: "plamo3-2b", LLM_BASE_URL: f.url, LLM_TIMEOUT_MS: "300" }));
  try {
    await assert.rejects(t.translate({ src: "ja", targets: ["en"], body: "予算", kind: "p", context: [] }), { code: "invalid_output" });
    await assert.rejects(t.translate({ src: "ja", targets: ["en"], body: "slow", kind: "p", context: [] }), { code: "timeout" });
  } finally { f.s.closeAllConnections(); f.s.close(); }
  const down = makeProfileTranslator(loadProfile(root, { LLM_PROFILE: "plamo3-2b", LLM_BASE_URL: "http://127.0.0.1:9" }));
  await assert.rejects(down.translate({ src: "ja", targets: ["en"], body: "予算", kind: "p", context: [] }), { code: "unavailable" });
});
