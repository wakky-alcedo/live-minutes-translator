import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } from "jose";
import WebSocket from "ws";
import { startApp } from "../server/main.mjs";

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "a".repeat(64);
const HOST = "minutes.example.test";
let app, base, devBase, priv, otherPriv;

const cfg = (over = {}) => ({
  root: new URL("..", import.meta.url).pathname,
  host: "127.0.0.1", port: 0, dataDir: ":memory:",
  access: { teamDomain: TEAM, aud: [AUD], publicHostname: HOST },
  dev: { noAuth: true, port: 0 },
  limits: { maxLineChars: 500, maxStoreChars: 4000, maxLines: 5000, ratePerMin: 60, maxPendingPerUser: 50 },
  logSalt: "t",
  ...over,
});

async function token({ iss = TEAM, aud = AUD, exp = "1h", key = priv, sub = "user-1", alg = "RS256" } = {}) {
  const jwt = new SignJWT({ email: "someone@example.test", type: "app" })
    .setProtectedHeader({ alg, kid: "k1" }).setIssuer(iss).setAudience(aud).setSubject(sub).setIssuedAt();
  if (exp !== null) jwt.setExpirationTime(exp);
  return jwt.sign(key);
}

const fakeTranslator = {
  calls: 0,
  async translate({ targets, body }) {
    this.calls++;
    await new Promise(r => setTimeout(r, 20));
    return Object.fromEntries(targets.map(t => [t, `[${t}] ${body}`]));
  },
};

before(async () => {
  const kp = await generateKeyPair("RS256");
  const kp2 = await generateKeyPair("RS256");
  priv = kp.privateKey; otherPriv = kp2.privateKey;
  const jwk = { ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  app = await startApp(cfg(), { keys: createLocalJWKSet({ keys: [jwk] }), translator: fakeTranslator, quiet: true });
  base = `http://127.0.0.1:${app.ports[0]}`;
  devBase = `http://127.0.0.1:${app.ports[1]}`;
});
after(() => app.close());

const get = (path, headers = {}) => fetch(base + path, { headers });

test("HTTP without a token is refused with 401", async () => {
  assert.equal((await get("/")).status, 401);
  assert.equal((await get("/api/me")).status, 401);
  assert.equal((await get("/line.mjs")).status, 401);
});

test("HTTP with bad tokens is refused with 401", async () => {
  const cases = {
    garbage: "not-a-jwt",
    wrongIss: await token({ iss: "https://evil.cloudflareaccess.com" }),
    wrongAud: await token({ aud: "b".repeat(64) }),
    expired: await token({ exp: Math.floor(Date.now() / 1000) - 3600 }),
    noExp: await token({ exp: null }),
    wrongKey: await token({ key: otherPriv }),
    hs256: await token({ alg: "HS256", key: new TextEncoder().encode("x".repeat(32)) }),
  };
  for (const [name, t] of Object.entries(cases)) {
    const r = await get("/api/me", { "cf-access-jwt-assertion": t });
    assert.equal(r.status, 401, name);
  }
});

test("a cookie alone is not accepted", async () => {
  const r = await get("/api/me", { cookie: "CF_Authorization=" + await token() });
  assert.equal(r.status, 401);
});

test("HTTP with a valid token is served", async () => {
  const r = await get("/api/me", { "cf-access-jwt-assertion": await token() });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
  const s = await get("/line.mjs", { "cf-access-jwt-assertion": await token() });
  assert.equal(s.status, 200);
  assert.match(s.headers.get("content-security-policy"), /default-src 'self'/);
  assert.equal((await get("/../server/config.mjs", { "cf-access-jwt-assertion": await token() })).status, 404);
});

function openWs(url, headers) {
  return new Promise(resolve => {
    const ws = new WebSocket(url, { headers });
    const msgs = [];
    ws.on("message", m => msgs.push(JSON.parse(m)));
    ws.on("open", () => resolve({ ws, msgs, status: 101 }));
    ws.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode }));
    ws.on("error", () => {});
  });
}
const wsUrl = () => base.replace("http", "ws") + "/ws";
const until = async (fn, ms = 2000) => {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await new Promise(r => setTimeout(r, 10)); }
};

test("WebSocket upgrade without a token is refused with 401", async () => {
  assert.equal((await openWs(wsUrl(), { origin: `https://${HOST}` })).status, 401);
});

test("WebSocket upgrade from another origin is refused with 403", async () => {
  const t = await token();
  for (const origin of ["https://evil.test", `http://${HOST}`, `https://${HOST}.evil.test`, undefined]) {
    const h = { "cf-access-jwt-assertion": t };
    if (origin) h.origin = origin;
    assert.equal((await openWs(wsUrl(), h)).status, 403, String(origin));
  }
});

test("sync and translation over WebSocket", async () => {
  const h = async sub => ({ origin: `https://${HOST}`, "cf-access-jwt-assertion": await token({ sub }) });
  const a = await openWs(wsUrl(), await h("alice"));
  const b = await openWs(wsUrl(), await h("bob"));
  assert.equal(a.status, 101);
  await until(() => a.msgs.length > 1 && b.msgs.length > 1);
  assert.equal(a.msgs[0].t, "docs");
  assert.equal(a.msgs[1].t, "snapshot");

  a.ws.send(JSON.stringify({ t: "commit", rid: "1", id: "line0001", lang: "ja", text: "- 予算を確認する", order: 1 }));
  await until(() => b.msgs.some(m => m.t === "upsert" && m.d.en?.ver === m.d.ver && m.d.zh?.ver === m.d.ver));
  const fin = b.msgs.filter(m => m.t === "upsert").at(-1).d;
  assert.equal(fin.pre, "- ");
  assert.equal(fin.ja.t, "予算を確認する");
  assert.equal(fin.en.t, "[en] 予算を確認する");
  assert.equal(fin.zh.t, "[zh] 予算を確認する");
  assert.ok(a.msgs.some(m => m.t === "ack" && m.rid === "1" && m.ok));
  assert.ok(b.msgs.some(m => m.t === "status" && m.busy));

  // marker-only change: no retranslation
  const calls = fakeTranslator.calls;
  a.ws.send(JSON.stringify({ t: "commit", rid: "2", id: "line0001", lang: "en", text: "## [en] 予算を確認する" }));
  await until(() => a.msgs.some(m => m.t === "ack" && m.rid === "2"));
  await new Promise(r => setTimeout(r, 60));
  assert.equal(fakeTranslator.calls, calls);
  assert.equal(app.store.get("line0001").pre, "## ");

  // too long: saved, not translated, marked failed
  a.ws.send(JSON.stringify({ t: "commit", rid: "3", id: "line0002", lang: "en", text: "x".repeat(600) }));
  await until(() => b.msgs.some(m => m.t === "status" && m.id === "line0002" && m.fail));
  assert.equal(fakeTranslator.calls, calls);

  // edited twice while queued: only the latest version is written
  a.ws.send(JSON.stringify({ t: "commit", id: "line0003", lang: "en", text: "first" }));
  a.ws.send(JSON.stringify({ t: "commit", id: "line0003", lang: "en", text: "second" }));
  await until(() => { const d = app.store.get("line0003"); return d && d.ja?.t?.includes("second") && d.ja.ver === d.ver; });
  assert.equal(app.store.get("line0003").ja.t, "[ja] second");

  a.ws.send(JSON.stringify({ t: "delete", rid: "4", id: "line0003" }));
  await until(() => b.msgs.some(m => m.t === "delete" && m.id === "line0003"));
  a.ws.close(); b.ws.close();
});

test("WebSocket is closed with 4401 when the token expires", async () => {
  const c = await openWs(wsUrl(), { origin: `https://${HOST}`, "cf-access-jwt-assertion": await token({ exp: Math.floor(Date.now() / 1000) + 2 }) });
  assert.equal(c.status, 101);
  const code = await new Promise(r => c.ws.on("close", r));
  assert.equal(code, 4401);
});

test("dev listener refuses anything that came through Cloudflare", async () => {
  assert.equal((await fetch(devBase + "/api/me")).status, 200);
  assert.equal((await fetch(devBase + "/api/me", { headers: { "cf-ray": "abc" } })).status, 401);
  assert.equal((await fetch(devBase + "/api/me", { headers: { "cf-connecting-ip": "1.2.3.4" } })).status, 401);
  const w = await openWs(devBase.replace("http", "ws") + "/ws", { origin: "https://evil.test" });
  assert.equal(w.status, 403);
});

test("rate limit per person", async () => {
  const small = await startApp(cfg({ dev: { noAuth: true, port: 0 }, access: null, limits: { maxLineChars: 500, maxStoreChars: 4000, maxLines: 5000, ratePerMin: 3, maxPendingPerUser: 50 } }),
    { translator: fakeTranslator, quiet: true });
  const url = `ws://127.0.0.1:${small.ports[0]}/ws`;
  const c = await openWs(url, { origin: `http://127.0.0.1:${small.ports[0]}` });
  for (let i = 0; i < 5; i++) c.ws.send(JSON.stringify({ t: "commit", id: "rate000" + i, lang: "ja", text: "行" + i }));
  await until(() => c.msgs.filter(m => m.t === "status" && m.fail?.msg.includes("多すぎ")).length >= 2);
  c.ws.close();
  await small.close();
});
