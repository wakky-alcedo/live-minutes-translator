import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { startApp } from "../server/main.mjs";

const TOKEN = "t".repeat(40);
let app, mcpUrl, devPort;
const until = async (fn, ms = 2000) => {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await new Promise(r => setTimeout(r, 10)); }
};

before(async () => {
  const tr = { async translate({ targets, body }) { return Object.fromEntries(targets.map(t => [t, `[${t}] ${body}`])); } };
  app = await startApp({
    root: new URL("..", import.meta.url).pathname, host: "127.0.0.1", dataDir: ":memory:",
    access: null, dev: { noAuth: true, port: 0 }, logSalt: "t",
    mcp: { port: 0, token: TOKEN, name: "Claude" },
    limits: { maxLineChars: 500, maxStoreChars: 4000, maxLines: 5000, ratePerMin: 600, maxPendingPerUser: 50, versionQuietMs: 30, versionMaxMs: 1000 },
  }, { translator: tr, quiet: true });
  devPort = app.ports[0];
  mcpUrl = `http://127.0.0.1:${app.ports[1]}/mcp`;
});
after(() => app.close());

let n = 0;
async function rpc(method, params = {}, headers = {}) {
  const r = await fetch(mcpUrl, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${TOKEN}`, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }) });
  return { status: r.status, body: r.status === 200 ? await r.json() : null };
}
const call = async (name, args) => {
  const { body } = await rpc("tools/call", { name, arguments: args });
  const text = body.result.content[0].text;
  return { error: !!body.result.isError, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
};
function ws(query = "") {
  return new Promise(ok => {
    const w = new WebSocket(`ws://127.0.0.1:${devPort}/ws${query}`, { headers: { origin: `http://127.0.0.1:${devPort}` } });
    const c = { w, msgs: [] };
    w.on("message", m => c.msgs.push(JSON.parse(m)));
    w.on("open", () => ok(c));
  });
}

test("MCP: refuses a missing or wrong token, a browser Origin, and Cloudflare", async () => {
  const post = headers => fetch(mcpUrl, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ authorization: "Bearer wrong" })).status, 401);
  assert.equal((await post({ authorization: `Bearer ${TOKEN}`, origin: "https://evil.test" })).status, 403);
  assert.equal((await post({ authorization: `Bearer ${TOKEN}`, "cf-ray": "x" })).status, 401);
  assert.equal((await fetch(mcpUrl, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
});

test("MCP: initialize, tools, and edits that reach the open pages", async () => {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.ok(init.body.result.capabilities.tools);
  const note = await fetch(mcpUrl, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  assert.equal(note.status, 202);
  const names = (await rpc("tools/list")).body.result.tools.map(t => t.name);
  for (const t of ["list_documents", "read_document", "search", "add_lines", "update_line", "delete_lines", "create_document", "add_tab", "list_versions", "save_version"]) assert.ok(names.includes(t), t);

  const { json: nd } = await call("create_document", { title: "MCP の会議" });
  assert.ok(nd.doc && nd.tab);
  const page = await ws(`?tab=${nd.tab}&as=alice`);
  await until(() => page.msgs.some(m => m.t === "snapshot"));

  const { json: ids } = await call("add_lines", { tab: nd.tab, lang: "ja", lines: ["# 議題", "- 予算\n- 日程"] });
  assert.equal(ids.length, 3);
  await until(() => page.msgs.filter(m => m.t === "upsert" && m.d.en?.ver === m.d.ver).length >= 3);
  assert.equal(app.store.get(ids[0]).by, "Claude");

  const { json: mid } = await call("add_lines", { tab: nd.tab, lang: "en", lines: ["inserted"], after: ids[0] });
  const order = app.store.list(nd.tab).map(r => r.id);
  assert.deepEqual(order, [ids[0], mid[0], ids[1], ids[2]]);

  await until(() => app.store.list(nd.tab).every(r => r.d.ja.ver === r.d.ver && r.d.zh?.ver === r.d.ver));
  const read = (await call("read_document", { doc: nd.doc, lang: "en", with_ids: true })).text;
  assert.match(read, new RegExp(`L:${ids[0]}  # \\[en\\] 議題`));
  assert.match(read, /- \[en\] 予算/);

  assert.equal((await call("update_line", { id: ids[2], lang: "ja", text: "- 日程（金曜）" })).text, "updated");
  assert.deepEqual((await call("delete_lines", { ids: [mid[0]] })).json, { deleted: 1 });
  await until(() => page.msgs.some(m => m.t === "delete" && m.id === mid[0]));

  const hits = (await call("search", { query: "金曜" })).json;
  assert.equal(hits[0].id, ids[2]);

  // the automatic version names the editor
  await until(() => app.store.versions(nd.doc).length > 0);
  assert.deepEqual((await call("list_versions", { doc: nd.doc })).json[0].authors, ["Claude"]);

  const bad = await call("add_lines", { tab: "nosuchtab00", lang: "ja", lines: ["x"] });
  assert.ok(bad.error && /no tab/.test(bad.text));
  page.w.close();
});

test("presence: who has the document open, and where the caret is", async () => {
  const { json: nd } = await call("create_document", { title: "presence" });
  const a = await ws(`?tab=${nd.tab}&as=alice`), b = await ws(`?tab=${nd.tab}&as=bob`);
  await until(() => a.msgs.some(m => m.t === "snapshot") && b.msgs.some(m => m.t === "snapshot"));
  const you = a.msgs.find(m => m.t === "snapshot").you;
  assert.ok(you);
  a.w.send(JSON.stringify({ t: "cursor", id: "line000001", lang: "ja", a: 3, b: 3 }));
  await until(() => b.msgs.some(m => m.t === "presence" && m.peers.some(p => p.cid === you && p.cursor?.a === 3)));
  const p = b.msgs.filter(m => m.t === "presence").at(-1);
  assert.deepEqual(p.peers.map(x => x.name).sort(), ["alice", "bob"]);
  a.w.close();
  await until(() => b.msgs.filter(m => m.t === "presence").at(-1).peers.length === 1);
  b.w.close();
});

test("versions record who edited, and the previous version comes with ?prev", async () => {
  const { json: nd } = await call("create_document", { title: "authors" });
  const a = await ws(`?tab=${nd.tab}&as=alice`);
  await until(() => a.msgs.some(m => m.t === "snapshot"));
  a.w.send(JSON.stringify({ t: "commit", id: "auth000001", lang: "ja", text: "一行目", order: 1 }));
  await until(() => app.store.versions(nd.doc).length === 1);
  a.w.send(JSON.stringify({ t: "commit", id: "auth000002", lang: "ja", text: "二行目", order: 2 }));
  await until(() => app.store.versions(nd.doc).length === 2);
  const [v2, v1] = app.store.versions(nd.doc);
  assert.deepEqual(v1.authors, ["alice"]);
  a.w.send(JSON.stringify({ t: "version", rid: "v", id: v2.id, prev: true }));
  await until(() => a.msgs.some(m => m.t === "ack" && m.rid === "v"));
  const got = a.msgs.find(m => m.rid === "v").data;
  assert.equal(got.prev.id, v1.id);
  assert.equal(got.prev.data.tabs[0].lines.length, 1);
  assert.equal(got.data.tabs[0].lines.length, 2);
  assert.equal(app.store.get("auth000001").by, "alice");
  a.w.close();
});
