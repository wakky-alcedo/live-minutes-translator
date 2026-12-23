// Browser end-to-end test. Run with test/e2e/run.sh (repo mounted at /app in the Playwright image).
import { chromium } from "playwright";
import { app, sleep, ok, until, texts } from "./lib.mjs";

const S = app(8791), startServer = () => S.start();

await startServer();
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

// type three lines in Japanese, Enter commits the line the caret leaves
await A.click(".ed");
await A.keyboard.type("# 定例会議");
await A.keyboard.press("Enter");
await A.keyboard.type("- 予算を確認する");
await A.keyboard.press("Enter");
await A.keyboard.type("次回は金曜日");
await A.keyboard.press("Enter");
await sleep(1500);

const colText = (p, lang) => p.$$eval(`.ed[data-lang="${lang}"] > .blk`, ds => ds.map(d => d.textContent));
ok(JSON.stringify(await colText(B, "ja")).includes("定例会議"), "B sees A's heading in the ja column");
const jaB = await colText(B, "ja");
ok(jaB.filter(t => t.trim()).length === 3, "B has 3 lines: " + JSON.stringify(jaB));
ok(await B.$eval('.ed[data-lang="ja"] > .blk', d => d.classList.contains("k-h1")), "heading marker parsed on B");
const enClass = await B.$$eval('.ed[data-lang="en"] > .blk', ds => ds.map(d => d.className));
console.log("  en classes:", JSON.stringify(enClass));
ok(enClass.length >= 3 && enClass.slice(0, 3).every(c => /\b(err|stale|busy)\b/.test(c)), "untranslated lines show a status dot on B");
ok((await B.textContent("#summary")).includes("3"), "summary counts lines: " + (await B.textContent("#summary")));

// list continuation: after "- 予算..." Enter created "- " continuation? (checked on A)
const jaA = await colText(A, "ja");
console.log("  A ja:", JSON.stringify(jaA));

// B edits line 3 in the 3-language view (ja column); A sees it
await B.click('.ed[data-lang="ja"] > .blk:nth-child(3)');
await B.keyboard.press("End");
await B.keyboard.type("に決定");
await B.click('.ed[data-lang="ja"] > .blk:nth-child(1)');
await sleep(800);
ok((await colText(A, "ja")).some(t => t.endsWith("次回は金曜日に決定")), "A sees B's edit");

// disconnect: kill the server, type on A, restart, the line arrives
S.stop();
await sleep(800);
await A.click('.ed[data-lang="ja"] > .blk:last-child');
await A.keyboard.type("オフライン中に書いた行");
await A.keyboard.press("Enter");
await sleep(500);
const off = await A.textContent("#notices");
ok(/接続が切れ|再接続/.test(off), "A shows the disconnected notice: " + off.slice(0, 40));
ok((await A.textContent("#summary")).includes("未送信"), "A shows unsent count");
await startServer();
// reconnect backoff grows up to 10 s, so wait for the result instead of a fixed time
for (let t = 0; t < 30 && !((await colText(B, "ja")).some(t => t.endsWith("オフライン中に書いた行")) && !(await A.textContent("#summary")).includes("未送信")); t++) await sleep(500);
ok((await colText(B, "ja")).some(t => t.endsWith("オフライン中に書いた行")), "line written offline reaches B after reconnect");
ok(!(await A.textContent("#summary")).includes("未送信"), "outbox drained");

// export: Markdown download from the 3-language view on B? use A (ja)
const [dl] = await Promise.all([A.waitForEvent("download"), A.click("#btn-export")]);
const path = await dl.path();
const md = (await import("node:fs")).readFileSync(path, "utf8");
ok(dl.suggestedFilename() === "議事録-ja.md" && md.startsWith("# 定例会議\n\n- 予算を確認する"), "markdown export: " + JSON.stringify(md.slice(0, 60)));

ok(!(await A.$("#btn-clear")), "there is no button to empty a tab");

// links: Ctrl+click opens in a new tab, a plain click only places the caret
{
  const ed = '.ed[data-lang="ja"]';
  const ctrlClick = async q => { await A.keyboard.down("Control"); await A.mouse.click(q.x, q.y); await A.keyboard.up("Control"); };   // mouse.click has no modifiers option
  const end = async () => { await A.click(`${ed} > .blk:last-child`); await A.keyboard.press("End"); await A.keyboard.press("Enter"); };
  const mid = sel => A.$$eval(`${ed} ${sel}`, es => es.slice(-2).map(e => { const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; }));
  const url = "http://127.0.0.1:8791/api/me?as=link";
  await end();
  await A.keyboard.type(`資料は[こちら](${url})とメモ`);
  let pos = (await mid(".il-link")).at(-1);
  let [pop] = await Promise.all([A.waitForEvent("popup", { timeout: 5000 }).catch(() => null), ctrlClick(pos)]);
  ok(pop && (await pop.waitForLoadState().then(() => pop.url())) === url, "Ctrl+click on a link in the line being edited opens it");
  if (pop) await pop.close();
  await end();
  await sleep(300);
  pos = (await mid(".il-link")).at(-1);
  [pop] = await Promise.all([A.waitForEvent("popup", { timeout: 5000 }).catch(() => null), ctrlClick(pos)]);
  ok(pop && (await pop.waitForLoadState().then(() => pop.url())) === url, "and on another line");
  if (pop) await pop.close();
  [pop] = await Promise.all([A.waitForEvent("popup", { timeout: 1000 }).catch(() => null), A.mouse.click(pos.x, pos.y)]);
  ok(!pop && await A.evaluate(() => getSelection().isCollapsed), "a plain click does not open the link");
  [pop] = await Promise.all([A.waitForEvent("popup", { timeout: 5000 }).catch(() => null), A.click(".bubble .bb-open")]);
  ok(!!pop, "the address in the box at the link opens it (for touch screens)");
  if (pop) await pop.close();
  // an address without https:// opens as https; a link inside bold works too
  await end();
  await A.keyboard.type("**[太字の中](www.example.org/x)** と [省略](example.com)");
  const p2 = await mid(".il-link");
  await A.evaluate(() => { window._open = window.open; window._opened = []; window.open = u => { window._opened.push(u); return null; }; });
  await ctrlClick(p2[1]); await ctrlClick(p2[0]);
  await end();
  await A.keyboard.type("[危険](javascript:alert)");
  let dialog = false; A.once("dialog", d => { dialog = true; d.dismiss(); });
  await ctrlClick((await mid(".il-link")).at(-1));
  const opened = await A.evaluate(() => { window.open = window._open; return window._opened; });
  ok(JSON.stringify(opened) === JSON.stringify(["https://example.com/", "https://www.example.org/x"]) && !dialog, "bare addresses open as https, also inside bold; javascript: is not opened: " + JSON.stringify(opened));
  ok(await until(async () => (await texts(A)).includes("[**太字の中**](www.example.org/x) と [省略](example.com)")), "stored as Markdown: " + JSON.stringify((await texts(A)).slice(-4)));
  ok(await until(() => B.$$eval('.ed[data-lang="ja"] strong .il-link, .ed[data-lang="ja"] .il-link strong', e => e.length > 0)), "B sees it formatted");
}

// theme switch: the OS setting when the page opens (no saved choice), the saved choice after a flip
{
  const LIGHT = "rgb(238, 241, 244)", DARK = "rgb(15, 18, 23)";
  const ctx = await browser.newContext({ colorScheme: "dark", locale: "ja-JP" });
  const P = await ctx.newPage();
  await P.goto("http://127.0.0.1:8791/?as=carol#ja");
  const bg = () => P.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const on = () => P.getAttribute("#opt-theme", "aria-checked");
  ok(await bg() === DARK && await on() === "true", "opens dark when the OS is dark");
  await P.emulateMedia({ colorScheme: "light" });
  await sleep(300);
  ok(await bg() === DARK, "an open page does not follow later OS changes");
  await P.reload();
  ok(await bg() === LIGHT && await on() === "false", "reopened with the OS light and no choice saved: light");
  await P.click("#opt-theme");
  await sleep(300);
  const knob = await P.$eval("#opt-theme .knob", k => getComputedStyle(k).transform);
  ok(await bg() === DARK && await on() === "true" && knob !== "none", "the switch turns dark and the knob slides: " + knob);
  await P.reload();
  ok(await bg() === DARK && await on() === "true", "saved dark wins over the OS light on the next open");
  await P.keyboard.press("Tab");
  await P.focus("#opt-theme");
  await P.keyboard.press("Space");
  await sleep(200);
  await P.emulateMedia({ colorScheme: "dark" });
  await P.reload();
  ok(await bg() === LIGHT && await on() === "false", "saved light (by keyboard) wins over the OS dark");
  await ctx.close();
}

// UI language: the browser's language first, then the header select (kept per browser)
{
  const page = async locale => { const c = await browser.newContext({ locale }); const p = await c.newPage(); p.on("pageerror", e => errs.push(String(e))); await p.goto("http://127.0.0.1:8791/?as=dave#all"); await p.waitForSelector("#summary b"); return [c, p]; };
  const ui = p => p.evaluate(() => ({ lang: document.documentElement.lang, title: document.title, all: document.querySelector('[data-view="all"]').textContent,
    exp: document.getElementById("btn-export").textContent, help: document.querySelector(".help h2").textContent, bold: document.querySelector(".tb-bold").title, sum: document.getElementById("summary").textContent,
    dark: document.querySelector('#opt-theme [data-i18n]').textContent, sel: document.getElementById("opt-ui").value }));
  let [c, p] = await page("en-US");
  let u = await ui(p);
  ok(u.lang === "en" && u.title.endsWith("Trilingual Minutes") && u.all === "All three" && u.exp === "Save as Markdown" && u.help === "Basics" && u.bold.startsWith("Bold") && /lines/.test(u.sum) && u.dark === "Dark" && u.sel === "en", "English browser: English UI " + JSON.stringify(u));
  const enHelp = await p.textContent(".help");
  ok(!/[\u3040-\u30ff]/.test(enHelp) && enHelp.includes("Shortcuts") && /Ctrl\s*\+\s*B/.test(enHelp), "English help has no Japanese left");
  await p.selectOption("#opt-ui", "zh");
  u = await ui(p);
  ok(u.lang === "zh-Hans" && u.title.endsWith("三语会议纪要") && u.all === "三语并列" && u.help === "使用方法" && u.bold.startsWith("粗体") && /行/.test(u.sum) && u.dark === "深色", "switch to Chinese without reload " + JSON.stringify(u));
  await p.reload(); await p.waitForSelector("#summary b");
  ok((await ui(p)).sel === "zh" && (await ui(p)).all === "三语并列", "Chinese choice kept after reload");
  ok((await p.textContent("#btn-hist")).includes("版本历史"), "buttons follow the UI language");
  await c.close();
  [c, p] = await page("zh-CN");
  ok((await ui(p)).title.endsWith("三语会议纪要"), "Chinese browser: Chinese UI");
  await c.close();
  [c, p] = await page("ja-JP");
  ok((await ui(p)).title.endsWith("三言語議事録") && (await ui(p)).help === "使い方", "Japanese browser: Japanese UI");
  await c.close();
  [c, p] = await page("fr-FR");
  ok((await ui(p)).title.endsWith("Trilingual Minutes"), "other languages fall back to English");
  await c.close();
}

ok(!errs.length, "no page errors " + errs.join(" | "));
await browser.close();
S.stop();
