import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { loadProfile, makeProfileTranslator } from "../server/llm/index.mjs";

test("google-v2: request shape, zh code, key in the query only, no context sent", async () => {
  const seen = [];
  const s = http.createServer((req, res) => {
    let b = ""; req.on("data", c => b += c);
    req.on("end", () => {
      const body = JSON.parse(b), u = new URL(req.url, "http://x");
      seen.push({ path: u.pathname, key: u.searchParams.get("key"), auth: req.headers.authorization, body });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { translations: [{ translatedText: `Budget ${body.target}: ${body.q[0]}` }] } }));
    });
  });
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  process.env.GOOGLE_TRANSLATE_API_KEY = "test-key";
  try {
    const p = loadProfile(process.cwd(), { LLM_PROFILE: "google-v2", LLM_BASE_URL: "http://127.0.0.1:1", GOOGLE_TRANSLATE_BASE_URL: `http://127.0.0.1:${s.address().port}` });
    const out = await makeProfileTranslator(p).translate({ src: "ja", targets: ["en", "zh"], body: "**予算**を確認", kind: "p", context: ["前の行"] });
    assert.deepEqual(out, { en: "Budget en: **予算**を確認", zh: "Budget zh-CN: **予算**を確認" });
    assert.equal(seen.length, 2);
    for (const r of seen) {
      assert.equal(r.path, "/language/translate/v2");
      assert.equal(r.key, "test-key");
      assert.equal(r.auth, undefined);
      assert.equal(r.body.source, "ja");
      assert.equal(r.body.format, "text");
      assert.deepEqual(r.body.q, ["**予算**を確認"]);
      assert.ok(!JSON.stringify(r.body).includes("前の行"));
    }
  } finally { s.close(); delete process.env.GOOGLE_TRANSLATE_API_KEY; }
});

test("google-v2: no key -> unavailable, without calling out", async () => {
  delete process.env.GOOGLE_TRANSLATE_API_KEY;
  const p = loadProfile(process.cwd(), { LLM_PROFILE: "google-v2", GOOGLE_TRANSLATE_BASE_URL: "http://127.0.0.1:1" });
  await assert.rejects(makeProfileTranslator(p).translate({ src: "ja", targets: ["en"], body: "予算", kind: "p", context: [] }), e => e.code === "unavailable");
});
