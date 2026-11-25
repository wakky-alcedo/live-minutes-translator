/* Entry point. Listens on 127.0.0.1 only.
   - APP_PORT: every HTTP request and WebSocket upgrade needs a valid Cloudflare Access JWT.
   - DEV_PORT: only when DEV_NO_AUTH=1, never reachable through the tunnel (requests that
     carry Cloudflare headers are refused). The tunnel must point at APP_PORT.            */
import http from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { loadConfig } from "./config.mjs";
import { makeVerifier, originOk, logId, viaCloudflare, tailscaleIdent, originIs } from "./auth.mjs";
import { openStore } from "./store.mjs";
import { makeQueue } from "./queue.mjs";
import { makeHub } from "./hub.mjs";
import { makeTranslator } from "./llm/index.mjs";
import { needsTranslation } from "../public/line.mjs";

export async function startApp(cfg = loadConfig(), { keys, translator: tr, quiet = false } = {}) {
  const log = rec => {
    if (quiet) return;
    const r = { time: new Date().toISOString(), ...rec };
    if (r.user) r.user = logId(r.user, cfg.logSalt);   // never log e-mail addresses or names
    console.log(JSON.stringify(r));
  };

  const store = openStore(cfg.dataDir);
  const translator = tr || await makeTranslator(cfg, log);
  let queue;
  const hub = makeHub({ store, getQueue: () => queue, limits: cfg.limits, log });
  const ready = typeof translator.warmup === "function" ? translator.warmup({ log }) : null;   // lines wait until the model is loaded
  queue = makeQueue({ store, translator, limits: cfg.limits, ready, onStatus: hub.onStatus, onUpdate: hub.onUpdate, log });
  for (const r of store.list()) if (needsTranslation(r.d)) queue.enqueue(r.id, "system");   // resume after a restart

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const servers = [];

  if (cfg.access) {
    const verify = makeVerifier(cfg.access, { keys });
    const server = http.createServer(async (req, res) => {
      let ident;
      try { ident = await verify(req.headers); }
      catch { return deny(res, 401); }                  // nothing past this point runs without a valid token
      serve(req, res, ident);
    });
    server.on("upgrade", async (req, socket, head) => {
      if (pathOf(req) !== "/ws") return reject(socket, 404);
      if (!originOk(req.headers, cfg.access.publicHostname)) { log({ ev: "ws_bad_origin" }); return reject(socket, 403); }
      let ident;
      try { ident = await verify(req.headers); }
      catch { return reject(socket, 401); }
      wss.handleUpgrade(req, socket, head, ws => { log({ ev: "ws_open", user: ident.sub }); hub.attach(ws, ident); });
    });
    servers.push(await listen(server, cfg.port));
  }

  if (cfg.tailscale?.enabled) {
    const ts = cfg.tailscale;
    const server = http.createServer((req, res) => {
      const ident = viaCloudflare(req.headers) ? null : tailscaleIdent(req.headers, ts.allowed);
      if (!ident) return deny(res, 401);
      serve(req, res, ident);
    });
    server.on("upgrade", (req, socket, head) => {
      const ident = viaCloudflare(req.headers) ? null : tailscaleIdent(req.headers, ts.allowed);
      if (!ident) return reject(socket, 401);
      if (pathOf(req) !== "/ws") return reject(socket, 404);
      if (!originIs(req.headers, ts.hostname)) { log({ ev: "ws_bad_origin" }); return reject(socket, 403); }
      wss.handleUpgrade(req, socket, head, ws => { log({ ev: "ws_open", user: ident.sub }); hub.attach(ws, ident); });
    });
    servers.push(await listen(server, ts.port));
  }

  if (cfg.dev.noAuth) {
    let devOrigins = new Set();
    const devIdent = req => ({ sub: "dev:" + ((new URL(req.url, "http://x").searchParams.get("as") || "local").replace(/[^a-z0-9_-]/gi, "").slice(0, 20) || "local"), exp: 0 });
    const server = http.createServer((req, res) => {
      if (viaCloudflare(req.headers)) return deny(res, 401);
      serve(req, res, devIdent(req));
    });
    server.on("upgrade", (req, socket, head) => {
      if (viaCloudflare(req.headers)) return reject(socket, 401);
      if (pathOf(req) !== "/ws") return reject(socket, 404);
      if (!devOrigins.has(req.headers.origin)) return reject(socket, 403);
      wss.handleUpgrade(req, socket, head, ws => hub.attach(ws, devIdent(req)));
    });
    servers.push(await listen(server, cfg.dev.port));
    const p = server.address().port;
    devOrigins = new Set([`http://127.0.0.1:${p}`, `http://localhost:${p}`]);
    if (!quiet) console.warn(`WARNING: DEV_NO_AUTH is on. http://127.0.0.1:${p} has no login. Do not point the tunnel at it.`);
  }

  function listen(server, port) {
    return new Promise((ok, ng) => {
      server.once("error", ng);
      server.listen(port, cfg.host, () => { log({ ev: "listen", port: server.address().port }); ok(server); });
    });
  }

  async function serve(req, res, ident) {
    const path = pathOf(req);
    if (req.method !== "GET" && req.method !== "HEAD") return deny(res, 405);
    if (path === "/api/me") return send(res, 200, "application/json", JSON.stringify({ ok: true, exp: ident.exp || null }));
    const file = path === "/" ? "index.html" : (/^\/[a-z0-9_-]+\.(mjs|js|css|svg)$/.test(path) ? path.slice(1) : null);
    if (!file) return deny(res, 404);
    try {
      const body = await readFile(join(cfg.root, "public", file));
      const type = { html: "text/html; charset=utf-8", mjs: "text/javascript; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", svg: "image/svg+xml" }[file.split(".").pop()];
      send(res, 200, type, req.method === "HEAD" ? "" : body);
    } catch { deny(res, 404); }
  }

  async function close() {
    hub.stop();
    for (const ws of hub.clients) ws.terminate();
    await Promise.all(servers.map(s => new Promise(r => s.close(r))));
    store.close();
  }

  return { servers, store, queue, hub, close, ports: servers.map(s => s.address().port) };
}

const pathOf = req => { try { return new URL(req.url, "http://x").pathname; } catch { return ""; } };

const SEC_HEADERS = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
};
function send(res, status, type, body) {
  res.writeHead(status, { ...SEC_HEADERS, "content-type": type });
  res.end(body);
}
function deny(res, status) {
  const text = { 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed" }[status] || "Error";
  send(res, status, "text/plain; charset=utf-8", text + "\n");
}
function reject(socket, status) {
  const text = { 401: "Unauthorized", 403: "Forbidden", 404: "Not Found" }[status] || "Error";
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = await startApp();
  const stop = async () => { await app.close(); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
