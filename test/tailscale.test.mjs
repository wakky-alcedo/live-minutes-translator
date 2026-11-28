import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { startApp } from "../server/main.mjs";

const TS = "deskmini.example-tailnet.ts.net";
let app, base;
before(async () => {
  app = await startApp({
    root: new URL("..", import.meta.url).pathname, host: "127.0.0.1", port: 0, dataDir: ":memory:",
    access: null,
    tailscale: { enabled: true, port: 0, hostname: TS, allowed: ["alice@example.test", "bob@example.test"] },
    dev: { noAuth: false, port: 0 },
    limits: { maxLineChars: 500, maxStoreChars: 4000, maxLines: 5000, ratePerMin: 60, maxPendingPerUser: 50 },
    logSalt: "t",
  }, { translator: { async translate({ targets, body }) { return Object.fromEntries(targets.map(t => [t, t + ":" + body])); } }, quiet: true });
  assert.equal(app.ports.length, 1, "only the Tailscale listener is open");
  base = `http://127.0.0.1:${app.ports[0]}`;
});
after(() => app.close());

const get = h => fetch(base + "/api/me", { headers: h }).then(r => r.status);
const ws = (headers) => new Promise(ok => {
  const w = new WebSocket(base.replace("http", "ws") + "/ws", { headers });
  w.on("open", () => { ok(101); w.close(); });
  w.on("unexpected-response", (_q, r) => ok(r.statusCode));
  w.on("error", () => {});
});

test("needs the identity header that tailscale serve adds", async () => {
  assert.equal(await get({}), 401);
  assert.equal(await get({ "tailscale-user-login": "alice@example.test" }), 200);
  assert.equal(await get({ "tailscale-user-login": "Alice@Example.test" }), 200);
});

test("only allowed logins", async () => {
  assert.equal(await get({ "tailscale-user-login": "mallory@example.test" }), 401);
});

test("refuses anything that came through Cloudflare", async () => {
  assert.equal(await get({ "tailscale-user-login": "alice@example.test", "cf-ray": "x" }), 401);
  assert.equal(await get({ "tailscale-user-login": "alice@example.test", "cf-access-jwt-assertion": "x" }), 401);
});

test("WebSocket: identity and Origin", async () => {
  assert.equal(await ws({ origin: `https://${TS}` }), 401);
  assert.equal(await ws({ origin: "https://evil.test", "tailscale-user-login": "alice@example.test" }), 403);
  assert.equal(await ws({ origin: `http://${TS}`, "tailscale-user-login": "alice@example.test" }), 403);
  assert.equal(await ws({ origin: `https://${TS}`, "tailscale-user-login": "alice@example.test" }), 101);
});

test("image upload: needs the identity header and the tailnet origin", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const up = h => fetch(base + "/api/img", { method: "POST", headers: h, body: png }).then(r => r.status);
  assert.equal(await up({ origin: `https://${TS}` }), 401);
  assert.equal(await up({ "tailscale-user-login": "alice@example.test", origin: "https://evil.example" }), 403);
  assert.equal(await up({ "tailscale-user-login": "alice@example.test" }), 403);
  assert.equal(await up({ "tailscale-user-login": "alice@example.test", origin: `https://${TS}` }), 200);
});
