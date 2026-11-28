import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, writeFileSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } from "jose";
import WebSocket from "ws";
import { startApp } from "../server/main.mjs";
import { sniff, openImages } from "../server/images.mjs";
import { openStore } from "../server/store.mjs";
import { imageOf, imageBody, needsTranslation, parse } from "../public/line.mjs";
import { parseInline } from "../public/inline.mjs";
import { zip, crc32 } from "../public/zip.mjs";

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "a".repeat(64);
const HOST = "minutes.example.test";
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

let app, base, devBase, priv, dir, calls = 0;
const translator = { async translate({ targets, body }) { calls++; return Object.fromEntries(targets.map(t => [t, `[${t}] ${body}`])); } };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "lmt-img-"));
  const kp = await generateKeyPair("RS256");
  priv = kp.privateKey;
  const jwk = { ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  app = await startApp({
    root: new URL("..", import.meta.url).pathname,
    host: "127.0.0.1", port: 0, dataDir: dir,
    access: { teamDomain: TEAM, aud: [AUD], publicHostname: HOST },
    dev: { noAuth: true, port: 0 },
    limits: { maxLineChars: 500, maxStoreChars: 4000, maxLines: 5000, ratePerMin: 60, maxPendingPerUser: 50, maxImageBytes: 64 * 1024, imagesPerMin: 1000 },
    logSalt: "t",
  }, { keys: createLocalJWKSet({ keys: [jwk] }), translator, quiet: true });
  base = `http://127.0.0.1:${app.ports[0]}`;
  devBase = `http://127.0.0.1:${app.ports[1]}`;
});
after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

const token = () => new SignJWT({ email: "someone@example.test" }).setProtectedHeader({ alg: "RS256", kid: "k1" })
  .setIssuer(TEAM).setAudience(AUD).setSubject("user-1").setIssuedAt().setExpirationTime("1h").sign(priv);
const post = async (body, { auth = true, origin = `https://${HOST}`, type = "image/png" } = {}) => {
  const headers = { "content-type": type };
  if (auth) headers["cf-access-jwt-assertion"] = await token();
  if (origin) headers.origin = origin;
  return fetch(base + "/api/img", { method: "POST", headers, body });
};

test("sniff: only PNG, JPEG, GIF and WebP by their first bytes", () => {
  assert.equal(sniff(PNG), "png");
  assert.equal(sniff(JPG), "jpg");
  assert.equal(sniff(GIF), "gif");
  assert.equal(sniff(WEBP), "webp");
  assert.equal(sniff(SVG), null);
  assert.equal(sniff(Buffer.from("hello")), null);
  assert.equal(sniff(Buffer.alloc(0)), null);
});

test("image line model", () => {
  const n = "a".repeat(64) + ".png";
  assert.equal(imageOf(imageBody(n)), n);
  assert.equal(imageOf("![](img/" + "A".repeat(64) + ".png)"), null);
  assert.equal(imageOf("![](img/../../etc/passwd)"), null);
  assert.equal(imageOf("![](https://example.com/x.png)"), null);
  assert.equal(imageOf("see ![](img/" + n + ")"), null);
  assert.equal(imageOf(parse("- " + imageBody(n)).body), n);
});

test("upload needs a valid token (401) and our own Origin (403)", async () => {
  assert.equal((await post(PNG, { auth: false })).status, 401);
  assert.equal((await post(PNG, { origin: null })).status, 403);
  assert.equal((await post(PNG, { origin: "https://evil.example" })).status, 403);
  assert.equal((await post(PNG, { origin: `http://${HOST}` })).status, 403);
  assert.equal(readdirSync(join(dir, "img")).length, 0, "nothing stored");
});

test("dev listener: upload only from its own origin", async () => {
  const r = await fetch(devBase + "/api/img", { method: "POST", headers: { origin: "https://evil.example" }, body: PNG });
  assert.equal(r.status, 403);
  const ok = await fetch(devBase + "/api/img", { method: "POST", headers: { origin: devBase }, body: PNG });
  assert.equal(ok.status, 200);
});

test("a PNG is stored by its hash and served back", async () => {
  const r = await post(PNG);
  assert.equal(r.status, 200);
  const { ok, name } = await r.json();
  assert.ok(ok);
  assert.match(name, /^[0-9a-f]{64}\.png$/);
  const again = await (await post(PNG)).json();
  assert.equal(again.name, name, "same bytes, same name");

  const g = await fetch(base + "/img/" + name, { headers: { "cf-access-jwt-assertion": await token() } });
  assert.equal(g.status, 200);
  assert.equal(g.headers.get("content-type"), "image/png");
  assert.equal(g.headers.get("x-content-type-options"), "nosniff");
  assert.match(g.headers.get("content-security-policy"), /sandbox/);
  assert.deepEqual(Buffer.from(await g.arrayBuffer()), PNG);
  assert.equal((await fetch(base + "/img/" + name)).status, 401, "images need the login too");
});

test("the type is checked from the bytes, not from Content-Type", async () => {
  const svg = await post(SVG, { type: "image/png" });
  assert.equal(svg.status, 415);
  assert.equal((await svg.json()).code, "img_type");
  const jpg = await (await post(JPG, { type: "text/plain" })).json();
  assert.match(jpg.name, /\.jpg$/);
});

test("too large is refused with 413", async () => {
  const big = Buffer.concat([PNG, Buffer.alloc(70 * 1024)]);
  const r = await post(big);
  assert.equal(r.status, 413);
});

test("bad image paths are 404", async () => {
  const h = { "cf-access-jwt-assertion": await token() };
  for (const p of ["/img/", "/img/x.png", "/img/..%2f..%2f.env", "/img/" + "a".repeat(64) + ".svg", "/img/" + "a".repeat(64) + ".png"]) {
    assert.equal((await fetch(base + p, { headers: h })).status, 404, p);
  }
});

test("GET and other methods on /api/img are 405", async () => {
  const r = await fetch(base + "/api/img", { headers: { "cf-access-jwt-assertion": await token() } });
  assert.equal(r.status, 405);
});

test("an image line is the same in every language and never translated", async () => {
  const { name } = await (await post(GIF)).json();
  const ws = new WebSocket(base.replace("http", "ws") + "/ws", { headers: { origin: `https://${HOST}`, "cf-access-jwt-assertion": await token() } });
  const msgs = [];
  ws.on("message", m => msgs.push(JSON.parse(m)));
  await new Promise(r => ws.once("open", r));
  await until(() => msgs.some(m => m.t === "snapshot"));
  const before = calls;
  ws.send(JSON.stringify({ t: "commit", rid: "1", id: "imgline1", lang: "en", text: "- " + imageBody(name) }));
  await until(() => msgs.some(m => m.t === "ack" && m.rid === "1"));
  await new Promise(r => setTimeout(r, 100));
  const d = app.store.get("imgline1");
  for (const l of ["ja", "en", "zh"]) assert.equal(d[l].t, imageBody(name));
  assert.equal(d.pre, "- ");
  assert.equal(needsTranslation(d), false);
  assert.equal(calls, before, "no LLM call");

  // the image is not sent as context for the next line
  ws.send(JSON.stringify({ t: "commit", rid: "2", id: "textline1", lang: "ja", text: "次の行", order: d.order + 1 }));
  await until(() => app.store.get("textline1")?.en?.t);
  assert.deepEqual(app.store.contextBefore("textline1", "en").filter(s => s.includes("img/")), []);
  ws.close();
});

test("sweep removes only unreferenced images past the grace period", () => {
  const d = mkdtempSync(join(tmpdir(), "lmt-sweep-"));
  try {
    const imgs = openImages(d, { graceMs: 60_000 });
    const used = "1".repeat(64) + ".png", old = "2".repeat(64) + ".png", fresh = "3".repeat(64) + ".png";
    for (const n of [used, old, fresh]) writeFileSync(join(d, "img", n), PNG);
    const past = new Date(Date.now() - 3600_000);
    utimesSync(join(d, "img", used), past, past);
    utimesSync(join(d, "img", old), past, past);
    writeFileSync(join(d, "img", "notes.txt"), "keep");
    const store = openStore(":memory:");
    store.put("a1b2c3", { order: 1, pre: "", src: "ja", ver: "v", ja: { t: imageBody(used), ver: "v" } });
    assert.equal(imgs.sweep(store.list()), 1);
    assert.ok(existsSync(join(d, "img", used)));
    assert.ok(!existsSync(join(d, "img", old)));
    assert.ok(existsSync(join(d, "img", fresh)), "recent upload kept (paste in flight)");
    assert.ok(existsSync(join(d, "img", "notes.txt")));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("inline parser leaves image text alone (no link)", () => {
  const toks = parseInline(imageBody("a".repeat(64) + ".png"));
  assert.equal(toks.map(t => t.type === "text" ? t.text : t.open + t.inner + t.close).join(""), imageBody("a".repeat(64) + ".png"));
});

test("zip: crc32 and a valid archive (checked with Python's zipfile)", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const files = [{ name: "議事録.md", data: new TextEncoder().encode("# 見出し\n\n![](img/x.png)\n") }, { name: "img/x.png", data: new Uint8Array(PNG) }];
  const d = mkdtempSync(join(tmpdir(), "lmt-zip-"));
  try {
    writeFileSync(join(d, "t.zip"), zip(files));
    const out = execFileSync("python3", ["-I", "-c", "import zipfile,sys,json;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(json.dumps({n:z.read(n).hex() for n in z.namelist()}))", join(d, "t.zip")], { encoding: "utf8" });
    const got = JSON.parse(out);
    assert.deepEqual(Object.keys(got), ["議事録.md", "img/x.png"]);
    assert.equal(Buffer.from(got["img/x.png"], "hex").compare(PNG), 0);
    assert.equal(Buffer.from(got["議事録.md"], "hex").toString(), "# 見出し\n\n![](img/x.png)\n");
  } finally { rmSync(d, { recursive: true, force: true }); }
});

async function until(f, ms = 3000) {
  const t0 = Date.now();
  while (!f()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await new Promise(r => setTimeout(r, 10)); }
}
