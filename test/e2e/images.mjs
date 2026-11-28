// Browser test for pasted images. Run with test/e2e/run.sh (part of the ui run).
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { rmSync, readFileSync, readdirSync } from "node:fs";

const DATA = "/tmp/e2edata-img";
rmSync(DATA, { recursive: true, force: true });
const srv = spawn("node", ["--disable-warning=ExperimentalWarning", "/app/server/main.mjs"], {
  env: { ...process.env, DEV_NO_AUTH: "1", DATA_DIR: DATA, ENV_FILE: "/nonexistent", LLM_PROFILE: "", MAX_IMAGE_MB: "1" },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise(r => srv.stdout.on("data", d => { if (String(d).includes('"listen"')) r(); }));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ok = (cond, msg) => { console.log((cond ? "PASS " : "FAIL ") + msg); if (!cond) process.exitCode = 1; };

const browser = await chromium.launch();
const ctxA = await browser.newContext({ acceptDownloads: true, locale: "ja-JP" });
const ctxB = await browser.newContext({ locale: "ja-JP" });
const A = await ctxA.newPage(), B = await ctxB.newPage();
const errs = [];
for (const p of [A, B]) p.on("pageerror", e => errs.push(String(e)));
await A.goto("http://127.0.0.1:8791/?as=alice#ja");
await B.goto("http://127.0.0.1:8791/?as=bob#all");
await A.waitForSelector('.ed[contenteditable="true"]');
await B.waitForSelector('.ed[contenteditable="true"]');

/* paste a canvas-drawn PNG (w x h, colour) into the focused editor; text: also put text/plain on the clipboard */
const paste = (p, { w = 120, h = 80, color = "#c33", text = "", bytes = 0, type = "image/png" } = {}) => p.evaluate(async ({ w, h, color, text, bytes, type }) => {
  let blob;
  if (bytes) blob = new Blob([new Uint8Array(bytes).fill(7)], { type });
  else {
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const g = c.getContext("2d"); g.fillStyle = color; g.fillRect(0, 0, w, h);
    blob = await new Promise(r => c.toBlob(r, "image/png"));
  }
  const dt = new DataTransfer();
  dt.items.add(new File([blob], "shot.png", { type }));
  if (text) dt.setData("text/plain", text);
  const target = document.activeElement.closest(".ed") || document.querySelector(".ed");
  target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
}, { w, h, color, text, bytes, type });

const lines = (p, lang) => p.$$eval(`.ed[data-lang="${lang}"] > .blk`, ds => ds.map(d => ({
  text: d.textContent, img: !!d.querySelector("img.pimg"), loaded: d.querySelector("img.pimg")?.naturalWidth || 0, cls: d.className,
})));
const waitFor = async (f, ms = 8000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) return false; await sleep(100); } return true; };

// 1. a line of text, then paste an image after it
await A.click(".ed");
await A.keyboard.type("# 画像テスト");
await paste(A);
ok(await waitFor(async () => (await lines(A, "ja")).some(l => l.img && l.loaded === 120)), "pasted image shows on A (loaded, 120px wide)");
let la = await lines(A, "ja");
console.log("  A ja:", JSON.stringify(la.map(l => l.text.slice(0, 30))));
ok(la[0].text === "# 画像テスト" && la[1].img, "image line follows the line with text");
ok(/^!\[\]\(img\/[0-9a-f]{64}\.png\)$/.test(la[1].text), "line text is ![](img/<sha256>.png)");

// 2. B sees it in all three columns, untranslated, no status dot
ok(await waitFor(async () => {
  for (const l of ["ja", "en", "zh"]) if (!(await lines(B, l)).some(x => x.img && x.loaded > 0)) return false;
  return true;
}), "B sees the image in ja, en and zh");
const enB = (await lines(B, "en")).find(l => l.img);
ok(enB && !/\b(busy|stale|err)\b/.test(enB.cls), "no translation status on the image line: " + enB?.cls);
ok(await B.$eval('.ed[data-lang="en"] .blk.has-img .imsrc', e => getComputedStyle(e).display === "none"), "Markdown text of the image is hidden when the line is not active");

// 3. paste on an empty line: the image goes above, the caret stays on the empty line below
await A.click('.ed[data-lang="ja"] > .blk:last-child');
await A.keyboard.press("End");
await A.keyboard.press("Enter");
await A.keyboard.press("Enter");
await A.keyboard.press("ArrowUp");
await paste(A, { color: "#33c", w: 60, h: 40 });
ok(await waitFor(async () => (await lines(A, "ja")).filter(l => l.img).length === 2), "second image pasted");
await A.keyboard.type("画像の下の行");
await A.keyboard.press("Enter");
await sleep(400);
la = await lines(A, "ja");
console.log("  A ja:", JSON.stringify(la.map(l => l.img ? "[img]" : l.text)));
const i2 = la.findIndex((l, i) => l.img && i > 1);
ok(i2 > 0 && la[i2 + 1]?.text === "画像の下の行", "on an empty line, the image goes above and typing continues below it");

// 4. text on the clipboard wins (cells copied from a spreadsheet carry a picture too)
await A.click('.ed[data-lang="ja"] > .blk:last-child');
const nImg = (await lines(A, "ja")).filter(l => l.img).length;
await paste(A, { text: "表のセル" });
await sleep(500);
ok((await lines(A, "ja")).filter(l => l.img).length === nImg, "no image when the clipboard also has text");

// 5. too large and wrong type: refused with a message, nothing inserted
await paste(A, { bytes: 1.5 * 1024 * 1024 });
await sleep(400);
ok((await A.textContent("#notices")).includes("大きすぎ"), "too large: message shown");
await paste(A, { bytes: 1000, type: "image/png" });       // not really a PNG
ok(await waitFor(async () => (await A.textContent("#notices")).includes("PNG・JPEG")), "not an image: message shown");
ok((await lines(A, "ja")).filter(l => l.img).length === nImg, "nothing inserted for refused images");

// 6. export: zip with the .md and the images
const [dl] = await Promise.all([A.waitForEvent("download"), A.click("#btn-export")]);
ok(dl.suggestedFilename() === "minutes-ja.zip", "export is a zip: " + dl.suggestedFilename());
const z = readFileSync(await dl.path());
const entries = readZip(z);
console.log("  zip:", JSON.stringify(Object.keys(entries).map(n => n.replace(/[0-9a-f]{64}/, "<hash>"))));
const md = entries["minutes-ja.md"]?.toString("utf8") || "";
const refs = [...md.matchAll(/!\[\]\((img\/[^)]+)\)/g)].map(m => m[1]);
ok(refs.length === 2 && refs.every(r => entries[r] && entries[r].subarray(0, 4).toString("hex") === "89504e47"), "every image the .md refers to is in the zip");
ok(md.startsWith("# 画像テスト"), "md text kept");

// 7. delete an image line: click it, Backspace; it disappears on B
await A.click('.ed[data-lang="ja"] > .blk.has-img img');
ok(await A.$eval('.ed[data-lang="ja"] > .blk.has-img', d => d.classList.contains("active")), "clicking an image puts the caret on its line");
ok(await A.$eval('.ed[data-lang="ja"] > .blk.has-img .imsrc', e => getComputedStyle(e).display !== "none"), "its Markdown text shows while active");
await A.keyboard.press("Backspace");
ok((await lines(A, "ja")).filter(l => l.img).length === 1, "one Backspace removes the whole image");
await A.click('.ed[data-lang="ja"] > .blk:first-child');
ok(await waitFor(async () => (await lines(B, "zh")).filter(l => l.img).length === 1), "deleted image line disappears on B");

// 8. after a reload the images are still there (served from the server, cached)
await B.reload();
await B.waitForSelector('.ed[contenteditable="true"]');
ok(await waitFor(async () => (await lines(B, "ja")).filter(l => l.img && l.loaded > 0).length === 1), "images survive a reload");
ok(readdirSync(DATA + "/img").filter(f => /\.png$/.test(f)).length === 2, "two files stored (the deleted one is swept later)");

ok(errs.length === 0, "no page errors: " + errs.join(" | "));
await browser.close();
srv.kill("SIGTERM");

/* stored entries only (what public/zip.mjs writes) */
function readZip(b) {
  const out = {};
  let p = 0;
  while (b.readUInt32LE(p) === 0x04034b50) {
    const size = b.readUInt32LE(p + 18), n = b.readUInt16LE(p + 26), x = b.readUInt16LE(p + 28);
    const name = b.subarray(p + 30, p + 30 + n).toString("utf8");
    out[name] = b.subarray(p + 30 + n + x, p + 30 + n + x + size);
    p += 30 + n + x + size;
  }
  return out;
}
