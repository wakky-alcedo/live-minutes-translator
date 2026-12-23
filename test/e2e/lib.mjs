// Shared by the browser tests: start the app, and read what is really stored.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const ok = (cond, msg) => { console.log((cond ? "PASS " : "FAIL ") + msg); if (!cond) process.exitCode = 1; };
export const until = async (fn, ms = 8000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(60); } };

export function app(port, env = {}) {
  const DATA = "/tmp/e2edata-" + port;
  rmSync(DATA, { recursive: true, force: true });
  let srv;
  return {
    DATA, url: `http://127.0.0.1:${port}/?as=`,
    start() {
      srv = spawn("node", ["--disable-warning=ExperimentalWarning", "/app/server/main.mjs"], {
        env: { ...process.env, DEV_NO_AUTH: "1", DATA_DIR: DATA, ENV_FILE: "/nonexistent", DEV_PORT: String(port), LLM_PROFILE: "", ...env },
        stdio: ["ignore", "pipe", "inherit"],
      });
      return new Promise(r => srv.stdout.on("data", d => { if (String(d).includes('"listen"')) r(); }));
    },
    stop: () => srv.kill("SIGTERM"),
  };
}
/* the open tab's lines as the server has them (Markdown): [{id, text, d}] */
export const stored = (p, lang = "ja") => p.evaluate(lang => new Promise(done => {
  const tab = location.hash.split("/")[1];
  const ws = new WebSocket(`ws://${location.host}/ws?as=reader&tab=${tab}`);
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.t === "snapshot") { ws.close(); done(m.blocks.map(b => ({ id: b.id, text: (b.d.pre || "") + (b.d[lang]?.t || ""), d: b.d }))); } };
}), lang);
export const texts = async (p, lang) => (await stored(p, lang)).map(x => x.text);
export const ED = '#sheets .ed[contenteditable="true"]';
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/* a new, empty document in this page */
export async function newDoc(p, base, who = "alice") {
  await p.goto(base + who + "#/");
  await p.waitForSelector("#home-list");
  await p.click("#home-new");
  await p.waitForSelector(ED);
  await sleep(150);
  await p.click("#sheets .ed");
  await sleep(250);          // the editor undoes a caret jump to the very top right after it gets the focus (a browser quirk)
}
