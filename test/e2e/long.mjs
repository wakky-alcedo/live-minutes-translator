// Long documents, blank lines, Japanese input. Run with test/e2e/run.sh.
import { chromium } from "playwright";
import { app, sleep, ok, until, stored, texts, ED, same, newDoc } from "./lib.mjs";

const S = app(8795, { LLM_PROFILE: "fake", FAKE_LLM_MS: "30" });
await S.start();
const browser = await chromium.launch();
const ctx = await browser.newContext({ locale: "ja-JP", viewport: { width: 1300, height: 900 } });
await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
const A = await ctx.newPage(), B = await (await browser.newContext({ locale: "ja-JP", viewport: { width: 1300, height: 900 } })).newPage();
const errs = [];
for (const p of [A, B]) p.on("pageerror", e => errs.push(String(e.stack || e)));
const K = async (...ks) => { for (const k of ks) await A.keyboard.press(k); };
const T = s => A.keyboard.type(s);
const seen = p => p.$$eval("#sheets .ed:first-of-type > .blk", ds => ds.map(d => d.textContent));
const kinds = p => p.$$eval("#sheets .ed > .blk", ds => ds.map(d => [...d.classList].find(c => c.startsWith("k-")).slice(2) + getComputedStyle(d).getPropertyValue("--lvl")));
const is = async (want, msg) => { const r = await until(async () => { const x = await texts(A); return same(x, want) && x; }, 4000) || await texts(A); ok(same(r, want), msg + (same(r, want) ? "" : `\n  want ${JSON.stringify(want)}\n  got  ${JSON.stringify(r)}`)); };
const paste = (html, text) => A.evaluate(([html, text]) => {
  const dt = new DataTransfer(); if (html) dt.setData("text/html", html); if (text) dt.setData("text/plain", text);
  document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
}, [html, text]);

// 7. long documents: 1500 lines pasted at once, 80 lines inserted one by one at one place
await newDoc(A, S.url);
const big = Array.from({ length: 1500 }, (_, i) => `${i + 1}行目の本文です。`);
let t0 = Date.now();
await paste("", big.join("\n"));
await is(big, "1500 pasted lines are all stored, in order");
console.log(`  stored after ${Date.now() - t0} ms`);
ok(!(await A.textContent("#notices")), "without any error");
t0 = Date.now(); await T("あいうえお"); const typing = (Date.now() - t0) / 5;
ok(typing < 120, `typing stays quick in 1500 lines: ${typing.toFixed(0)} ms per key`);
await newDoc(A, S.url);
await T("上"); await K("Enter"); await T("下"); await K("ArrowUp", "End");
for (let i = 0; i < 80; i++) { await K("Home"); await K("End"); await K("Enter"); await T("x" + i); await K("ArrowUp", "End"); if (i % 8 === 7) await sleep(420); }
const want80 = ["上", ...Array.from({ length: 80 }, (_, i) => "x" + (79 - i)), "下"];
await is(want80, "80 lines inserted one after another at the same place keep their order");
await A.reload(); await A.waitForSelector(ED); await sleep(300);
ok(same(await seen(A), want80), "also after a reload");
// one very long line, translated in pieces
await newDoc(A, S.url);
const long = "これは長い文章の一部です。".repeat(120);
await paste("", long); await K("Enter");
ok(await until(async () => { const d = (await stored(A))[0]?.d; return d?.ja.t === long && d.en?.ver === d.ver && d.zh?.ver === d.ver && d.zh.t.length > 800; }, 15000), `a line of ${long.length} characters is stored and translated`);

// 8. blank lines stay; Japanese input (composition)
await newDoc(A, S.url);
await T("上"); await K("Enter", "Enter"); await T("下");
await is(["上", "", "下"], "a blank line is kept"); await A.reload(); await A.waitForSelector(ED); await sleep(300);
ok(same(await seen(A), ["上", "", "下"]), "and is there after a reload");
const cdp = await ctx.newCDPSession(A);
await A.click("#sheets .ed > .blk:last-child"); await K("End");
await cdp.send("Input.imeSetComposition", { text: "かいぎ", selectionStart: 3, selectionEnd: 3 });
await sleep(600);
await cdp.send("Input.insertText", { text: "会議" });
await is(["上", "", "下会議"], "Japanese input arrives once, converted");

ok(!errs.length, "no page errors " + errs.join(" | "));
await browser.close();
S.stop();
