// Browser end-to-end test. Run with test/e2e/run.sh (repo mounted at /app in the Playwright image).
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";

const DATA = "/tmp/e2edata";
rmSync(DATA, { recursive: true, force: true });
let srv;
function startServer() {
  srv = spawn("node", ["--disable-warning=ExperimentalWarning", "/app/server/main.mjs"], {
    env: { ...process.env, DEV_NO_AUTH: "1", DATA_DIR: DATA, ENV_FILE: "/nonexistent", LLM_PROFILE: process.env.LLM_PROFILE || "" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise(r => srv.stdout.on("data", d => { if (String(d).includes('"listen"')) r(); }));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ok = (cond, msg) => { console.log((cond ? "PASS " : "FAIL ") + msg); if (!cond) process.exitCode = 1; };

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
srv.kill("SIGTERM");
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

// inline formatting: Ctrl+B / I / Shift+X / ` / K (the portfolio editor's keys)
{
  const ed = '.ed[data-lang="ja"]';
  const last = () => A.$(`${ed} > .blk:last-child`);
  const raw = async () => (await (await last()).textContent()).replace(/\u00a0/g, " ");
  async function freshLine() {
    await (await last()).click();
    await A.keyboard.press("End");
    for (let i = 0; i < 3 && (await raw()).trim(); i++) await A.keyboard.press("Enter");
  }
  const sel = () => A.evaluate(() => String(getSelection()));
  const left = async (n, shift = false) => { for (let i = 0; i < n; i++) await A.keyboard.press((shift ? "Shift+" : "") + "ArrowLeft"); };

  await freshLine();
  await A.keyboard.type("予算を確認する");
  await left(5); await left(2, true);
  ok(await sel() === "予算", "selected 予算");
  await A.keyboard.press("Control+b");
  ok(await raw() === "**予算**を確認する" && await sel() === "予算", "Ctrl+B wraps the selection, keeps it selected: " + await raw());
  await A.keyboard.press("Control+b");
  ok(await raw() === "予算を確認する", "Ctrl+B again unwraps: " + await raw());
  await A.keyboard.press("Control+b");
  await A.keyboard.press("End");
  await A.keyboard.press("Control+i");
  await A.keyboard.type("案");
  ok(await raw() === "**予算**を確認する*案*", "Ctrl+I with no selection puts the caret between the markers: " + await raw());
  await A.keyboard.press("Control+u");
  ok(await raw() === "**予算**を確認する*案*", "Ctrl+U changes nothing");
  const idBold = await (await last()).getAttribute("data-id");

  await freshLine();
  await A.keyboard.type("月曜日");
  await left(3, true);
  await A.keyboard.press("Control+Shift+x");
  await A.keyboard.press("End");
  await A.keyboard.type("水曜日に変更");
  ok(await raw() === "~~月曜日~~水曜日に変更", "Ctrl+Shift+X strikes through: " + await raw());

  await freshLine();
  await A.keyboard.type("npm test を実行");
  await left(4); await left(8, true);
  await A.keyboard.press("Control+`");
  ok(await raw() === "`npm test` を実行", "Ctrl+` makes code: " + await raw());

  await freshLine();
  await A.keyboard.type("議事録を見る");
  await left(3); await left(3, true);
  await A.keyboard.press("Control+k");
  await A.keyboard.type("https://example.com");
  ok(await raw() === "[議事録](https://example.com)を見る", "Ctrl+K makes a link, caret in the URL: " + await raw());

  await freshLine();
  await A.keyboard.type("- 項目");
  await A.keyboard.press("Shift+Home");
  await A.keyboard.press("Control+b");
  ok(await raw() === "- **項目**", "the line marker is never wrapped: " + await raw());
  await A.keyboard.press("End");
  await A.keyboard.press("Enter");
  await A.keyboard.press("Enter");          // leave the list
  await sleep(800);

  // display: off the active line the markers hide and the formatting shows; on it the markers show
  const look = (p, id) => p.evaluate(([ed, id]) => {
    const d = document.querySelector(`${ed} > .blk[data-id="${id}"]`);
    if (!d) return null;
    const st = d.querySelector("strong.il-strong"), em = d.querySelector("em.il-em"), im = d.querySelector(".im");
    return { text: d.textContent, strong: st && st.textContent.replace(/\*/g, ""), em: em && em.textContent.replace(/\*/g, ""),
      weight: st && getComputedStyle(st.childNodes[1].parentNode).fontWeight, markShown: im && getComputedStyle(im).display !== "none" };
  }, [ed, id]);
  const onA = await look(A, idBold);
  ok(onA && onA.strong === "予算" && onA.em === "案" && Number(onA.weight) >= 600 && onA.markShown === false, "formatted display off the active line: " + JSON.stringify(onA));
  const onB = await look(B, idBold);
  ok(onB && onB.text === "**予算**を確認する*案*" && onB.strong === "予算", "the other page gets the raw Markdown and shows it formatted");
  await A.click(`${ed} > .blk[data-id="${idBold}"]`);
  await sleep(200);
  ok((await look(A, idBold)).markShown === true, "markers show on the active line");
  ok(await A.$eval(ed, e => !e.querySelector("b,i,u,font,span[style]")), "no browser rich-text markup in the editor");
  const help = await A.textContent(".help");
  ok(help.includes("ショートカット") && help.includes("Ctrl+B") || /Ctrl\s*\+\s*B/.test(help), "help lists the shortcuts");
}

// Ctrl+click on a [text](url) link opens it in a new tab; a plain click only places the caret
{
  const ed = '.ed[data-lang="ja"]';
  const last = () => A.$(`${ed} > .blk:last-child`);
  const raw = async () => (await (await last()).textContent()).replace(/\u00a0/g, " ");
  await (await last()).click();
  await A.keyboard.press("End");
  for (let i = 0; i < 3 && (await raw()).trim(); i++) await A.keyboard.press("Enter");
  const ctrlClick = async q => { await A.keyboard.down("Control"); await A.mouse.click(q.x, q.y); await A.keyboard.up("Control"); };   // mouse.click has no modifiers option
  const url = "http://127.0.0.1:8791/api/me?as=link";
  await A.keyboard.type(`資料は[こちら](${url})とメモ`);
  const id = await (await last()).getAttribute("data-id");
  // still the active, unrendered line: Ctrl+click on the link text works too
  const linkText = () => A.$(`${ed} > .blk[data-id="${id}"]`);
  const box = async () => (await linkText()).boundingBox();
  const textPos = async needle => A.evaluate(([ed, id, needle]) => {
    const d = document.querySelector(`${ed} > .blk[data-id="${id}"]`);
    const w = document.createTreeWalker(d, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode());) {
      const i = n.textContent.indexOf(needle);
      if (i >= 0) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 1); const b = r.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; }
    }
    return null;
  }, [ed, id, needle]);
  let pos = await textPos("ち");
  let [pop] = await Promise.all([A.waitForEvent("popup", { timeout: 5000 }).catch(() => null), ctrlClick(pos)]);
  ok(pop && (await pop.waitForLoadState().then(() => pop.url())) === url, "Ctrl+click on a link in the line being edited opens it");
  if (pop) await pop.close();
  await A.keyboard.press("End");
  await A.keyboard.press("Enter");             // leave the line: it renders with the link styled
  await sleep(300);
  ok(!!(await A.$(`${ed} > .blk[data-id="${id}"] .il-link[title]`)), "rendered link has a hint title");
  pos = await textPos("こ");
  [pop] = await Promise.all([A.waitForEvent("popup", { timeout: 5000 }).catch(() => null), ctrlClick(pos)]);
  ok(pop && (await pop.waitForLoadState().then(() => pop.url())) === url, "Ctrl+click on a rendered link opens it");
  if (pop) await pop.close();
  pos = await textPos("こ");
  [pop] = await Promise.all([A.waitForEvent("popup", { timeout: 1500 }).catch(() => null), A.mouse.click(pos.x, pos.y)]);
  ok(!pop && await A.evaluate(() => getSelection().isCollapsed), "plain click does not open the link");
  pos = await textPos("メ");
  [pop] = await Promise.all([A.waitForEvent("popup", { timeout: 1500 }).catch(() => null), ctrlClick(pos)]);
  ok(!pop, "Ctrl+click outside the link opens nothing");
  // an address without https:// opens as https; a link inside bold works too
  await (await last()).click();
  await A.keyboard.press("End");
  for (let i = 0; i < 3 && (await raw()).trim(); i++) await A.keyboard.press("Enter");
  await A.keyboard.type(`**[太字の中](www.example.org/x)** と [省略](example.com)`);
  const id3 = await (await last()).getAttribute("data-id");
  await A.keyboard.press("Enter");
  await sleep(300);
  const pos3 = await A.evaluate(([ed, id]) => [...document.querySelector(`${ed} > .blk[data-id="${id}"]`).querySelectorAll(".il-link")]
    .map(e => { const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; }), [ed, id3]);
  ok(pos3.length === 2, "a link inside bold renders as a link too");
  await A.evaluate(() => { window._open = window.open; window._opened = []; window.open = u => { window._opened.push(u); return null; }; });
  await ctrlClick(pos3[1]);
  await ctrlClick(pos3[0]);
  const opened = await A.evaluate(() => { window.open = window._open; return window._opened; });
  ok(JSON.stringify(opened) === JSON.stringify(["https://example.com/", "https://www.example.org/x"]), "Ctrl+click opens bare addresses as https, also inside bold: " + JSON.stringify(opened));
  // only http(s) and mailto
  await (await last()).click();
  await A.keyboard.press("End");
  for (let i = 0; i < 3 && (await raw()).trim(); i++) await A.keyboard.press("Enter");
  await A.keyboard.type("[危険](javascript:alert(1))");
  const id2 = await (await last()).getAttribute("data-id");
  await A.keyboard.press("Enter");
  await sleep(300);
  const p2 = await A.evaluate(([ed, id]) => { const el = document.querySelector(`${ed} > .blk[data-id="${id}"]`); const r = el.getBoundingClientRect(); return { x: r.x + 40, y: r.y + r.height / 2 }; }, [ed, id2]);
  let dialog = false; A.once("dialog", d => { dialog = true; d.dismiss(); });
  [pop] = await Promise.all([A.waitForEvent("popup", { timeout: 1500 }).catch(() => null), ctrlClick(p2)]);
  ok(!pop && !dialog, "javascript: links are not opened");
  ok((await A.textContent(".help")).includes("Ctrl+クリック"), "help mentions Ctrl+click");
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
    exp: document.getElementById("btn-export").textContent, help: document.querySelector(".help h2").textContent, sum: document.getElementById("summary").textContent,
    dark: document.querySelector('#opt-theme [data-i18n]').textContent, sel: document.getElementById("opt-ui").value }));
  let [c, p] = await page("en-US");
  let u = await ui(p);
  ok(u.lang === "en" && u.title.endsWith("Trilingual Minutes") && u.all === "All three" && u.exp === "Save as Markdown" && u.help === "Writing" && /lines/.test(u.sum) && u.dark === "Dark" && u.sel === "en", "English browser: English UI " + JSON.stringify(u));
  const enHelp = await p.textContent(".help");
  ok(!/[\u3040-\u30ff]/.test(enHelp) && enHelp.includes("Shortcuts") && enHelp.includes(" (Ctrl+B)"), "English help has no Japanese left");
  await p.selectOption("#opt-ui", "zh");
  u = await ui(p);
  ok(u.lang === "zh-Hans" && u.title.endsWith("三语会议纪要") && u.all === "三语并列" && u.help === "写法" && /行/.test(u.sum) && u.dark === "深色", "switch to Chinese without reload " + JSON.stringify(u));
  await p.reload(); await p.waitForSelector("#summary b");
  ok((await ui(p)).sel === "zh" && (await ui(p)).all === "三语并列", "Chinese choice kept after reload");
  ok((await p.textContent("#btn-hist")).includes("版本历史"), "buttons follow the UI language");
  await c.close();
  [c, p] = await page("zh-CN");
  ok((await ui(p)).title.endsWith("三语会议纪要"), "Chinese browser: Chinese UI");
  await c.close();
  [c, p] = await page("ja-JP");
  ok((await ui(p)).title.endsWith("三言語議事録") && (await ui(p)).help === "書き方", "Japanese browser: Japanese UI");
  await c.close();
  [c, p] = await page("fr-FR");
  ok((await ui(p)).title.endsWith("Trilingual Minutes"), "other languages fall back to English");
  await c.close();
}

ok(!errs.length, "no page errors " + errs.join(" | "));
await browser.close();
srv.kill("SIGTERM");
