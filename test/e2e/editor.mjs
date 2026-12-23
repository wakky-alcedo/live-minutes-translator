// The editor: formatting without Markdown, lists, undo, paste, long documents. Run with test/e2e/run.sh.
import { chromium } from "playwright";
import { app, sleep, ok, until, stored, texts, ED, same, newDoc } from "./lib.mjs";

const S = app(8794, { LLM_PROFILE: "fake", FAKE_LLM_MS: "30" });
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

// 1. the toolbar makes headings, bold and lists; no symbol ever shows
await newDoc(A, S.url);
await A.click(".tb-style"); await A.click(".menu .st-h1");
await T("定例会議"); await K("Enter");
ok(same(await kinds(A), ["h10", "p0"]), "the style menu makes a heading, and the next line is normal text: " + await kinds(A));
await A.click(".tb-bold"); await T("重要"); await A.click(".tb-bold"); await T("な話"); await K("Enter");
await A.click(".tb-ul"); await T("予算"); await K("Enter"); await T("日程"); await K("Enter", "Enter");
await A.click(".tb-task"); await T("確認する"); await K("Enter", "Enter");
await is(["# 定例会議", "**重要**な話", "- 予算", "- 日程", "- [ ] 確認する", ""], "toolbar: heading, bold, bullets, checkbox are stored as Markdown");
ok(!/[#*]|- |\[/.test((await seen(A)).join("")), "no Markdown symbol on screen: " + JSON.stringify(await seen(A)));
await A.click("#sheets .k-task", { position: { x: 32, y: 14 } });
ok(await until(async () => (await texts(A))[4] === "- [x] 確認する"), "a click on the box ticks it");
const dot = await A.$eval(".blk.k-ul", d => { const b = getComputedStyle(d, "::before"); return { w: parseFloat(b.width), bg: b.backgroundColor, ink: getComputedStyle(d).color }; });
ok(dot.w >= 5.5 && dot.bg === dot.ink, "the bullet is a solid dot in the text colour: " + JSON.stringify(dot));

// 2. Ctrl+B: with a selection, over several lines, with nothing selected
await newDoc(A, S.url);
await T("一行目"); await K("Enter"); await T("二行目"); await K("Enter"); await T("三行目");
await K("Control+a", "Control+b");
await is(["**一行目**", "**二行目**", "**三行目**"], "Ctrl+B over several lines makes them all bold");
ok(await A.getAttribute(".tb-bold", "aria-pressed") === "true", "the B button shows it is on");
await K("Control+b");
await is(["一行目", "二行目", "三行目"], "Ctrl+B again takes it off");
await K("Control+End", "Control+b"); await T("太い"); await K("Control+b"); await T("細い");
await is(["一行目", "二行目", "三行目**太い**細い"], "Ctrl+B with nothing selected: what is typed next is bold");
await K("Control+a"); await A.click(".tb-color"); await A.click(".menu .c-red");
await K("Control+Shift+H");
await is(["[==一行目==]{.red}", "[==二行目==]{.red}", "[==三行目**太い**細い==]{.red}"], "colour and highlight over several lines");
await K("Control+\\");
await is(["一行目", "二行目", "三行目太い細い"], "clear formatting");

// 3. undo and redo, also after the translation arrived
await K("Control+z");
ok(await until(async () => (await texts(A))[0] === "[==一行目==]{.red}"), "Ctrl+Z brings the formatting back");
await K("Control+y");
await is(["一行目", "二行目", "三行目太い細い"], "Ctrl+Y repeats it");
await newDoc(A, S.url);
await T("予算を確認する"); await K("Enter");
const tr = () => stored(A).then(x => x[0]?.d);
ok(await until(async () => { const d = await tr(); return d.en?.ver === d.ver && d.zh?.ver === d.ver; }), "translated");
const en1 = (await tr()).en.t;
await sleep(700);                    // a pause, so that the next edit is an undo step of its own
await K("ArrowUp", "End"); await T("人を決める"); await K("ArrowDown");
ok(await until(async () => { const d = await tr(); return d.ja.t.endsWith("人を決める") && d.en?.ver === d.ver; }), "edited and translated again: " + JSON.stringify([await texts(A), await seen(A)]));
await sleep(700);
await K("Control+z");
ok(await until(async () => { const d = await tr(); return d.ja.t === "予算を確認する" && d.en.ver === d.ver && d.en.t === en1 && d.zh.ver === d.ver; }, 1500), "Ctrl+Z after the translation: text and translations are back at once");
await K("Control+Shift+Z");
ok(await until(async () => (await tr()).ja.t === "予算を確認する人を決める"), "Ctrl+Shift+Z redoes it");
// switching the view does not lose the undo history; someone else's edit is not undone
await A.click('#tabs a[data-view="en"]'); await sleep(300); await A.click('#tabs a[data-view="ja"]'); await sleep(300);
await B.goto(A.url().replace("as=alice", "as=bob")); await B.waitForSelector(ED);
await B.click("#sheets .ed > .blk:last-child"); await B.keyboard.type("ボブの行"); await B.keyboard.press("Enter");
await until(async () => (await seen(A)).includes("ボブの行"));
await A.click("#sheets .ed > .blk:first-child"); await K("Control+z");
ok(await until(async () => { const x = await seen(A); return x[0] === "予算を確認する" && x.includes("ボブの行"); }), "undo works after switching views and leaves Bob's line alone: " + JSON.stringify(await seen(A)));

// 4. lists the way Obsidian does them
await newDoc(A, S.url);
await T("1. 一"); await K("Enter"); await T("二"); await K("Enter"); await K("Tab"); await T("二の一"); await K("Enter"); await T("二の二"); await K("Enter", "Enter"); await T("三");
await is(["1. 一", "1. 二", "  1. 二の一", "  1. 二の二", "1. 三"].map((s, i, a) => s), "numbered lists nest with Tab; Enter on an empty item steps out one level");
const nums = () => A.$$eval("#sheets .k-ol", d => d.map(x => x.dataset.num));
ok(same(await nums(), ["1", "2", "1", "2", "3"]), "shown as 1 2 (1 2) 3: " + await nums());
await A.click("#sheets .ed > .blk:nth-child(2)"); await K("End", "Tab");
ok(same(await kinds(A), ["ol0", "ol1", "ol2", "ol2", "ol0"]) && same(await nums(), ["1", "1", "1", "2", "2"]), "Tab takes the nested items along, numbers follow: " + await nums());
await K("Shift+Tab");
ok(same(await kinds(A), ["ol0", "ol0", "ol1", "ol1", "ol0"]), "Shift+Tab brings them back");
await K("Home", "Backspace");
ok(same(await kinds(A), ["ol0", "p0", "ol1", "ol1", "ol0"]), "Backspace at the start of an item takes the number off");
await K("Control+z");
const x0 = await A.$$eval("#sheets .k-ol", d => d.map(x => parseFloat(getComputedStyle(x).paddingLeft)));
ok(x0[2] - x0[1] >= 30, "one level is " + (x0[2] - x0[1]) + "px");
await A.click("#sheets .ed > .blk:last-child"); await K("End", "Enter", "Enter"); await T("普通の文");
ok((await kinds(A)).at(-1) === "p0", "Enter on an empty item at the top level leaves the list");
// typed Markdown turns into formatting
await newDoc(A, S.url);
await T("## 見出し"); await K("Enter"); await T("- 点"); await K("Enter", "Enter"); await T("これは**太字**と`code`と[リンク](https://example.com)です");
ok(!(await seen(A)).join("").includes("*"), "typed Markdown becomes formatting: " + JSON.stringify(await seen(A)));
await is(["## 見出し", "- 点", "これは**太字**と`code`と[リンク](https://example.com)です"], "and is stored as it was typed");

// 5. paste: Google Docs HTML, Markdown text, copying inside the page
await newDoc(A, S.url);
await paste(`<meta charset="utf-8"><b style="font-weight:normal" id="docs-internal-guid-1"><h1 dir="ltr"><span style="font-weight:400">題</span></h1><p dir="ltr"><span style="font-weight:400">ふつう</span><span style="font-weight:700">太い</span></p><ul><li dir="ltr" aria-level="1"><p><span style="font-weight:400">A</span></p></li><ul><li dir="ltr" aria-level="2"><p><span>B</span></p></li></ul></ul><ol><li aria-level="1"><p><span>C</span></p></li></ol></b>`, "題\nふつう太い");
await is(["# 題", "ふつう**太い**", "- A", "  - B", "1. C"], "pasting from Google Docs keeps headings, bold and lists");
await K("Enter", "Enter");
await paste("", "# 二\n\n- a\n    - b\n1. c\n\tメモ **強**");
await is(["# 題", "ふつう**太い**", "- A", "  - B", "1. C", "# 二", "", "- a", "  - b", "1. c", "    メモ **強**"], "pasted Markdown becomes formatting");
await K("Control+a", "Control+c", "Control+End", "Enter", "Control+v");
const dbl = await until(async () => { const x = await texts(A); return x.length === 22 && x; });
ok(dbl && dbl[11] === "# 題" && dbl[14] === "  - B" && new Set((await stored(A)).map(x => x.id)).size === 22, "copy and paste inside the page keeps everything, with new line ids: " + JSON.stringify((dbl || await texts(A)).slice(11, 16)));
await newDoc(A, S.url);
await T("金額は"); await paste("", "- 5 円"); await is(["金額は- 5 円"], "text pasted into a line loses nothing");

// 6. links: Ctrl+K, the box at a link
await newDoc(A, S.url);
await T("議事録を見る"); await K("Home", "Shift+ArrowRight", "Shift+ArrowRight", "Shift+ArrowRight", "Control+k");
await A.waitForSelector(".bb-form"); await T("example.com/a"); await K("Enter");
await is(["[議事録](example.com/a)を見る"], "Ctrl+K: selected text becomes a link");
await K("ArrowLeft"); await A.waitForSelector(".bubble .bb-open");
ok((await A.textContent(".bubble")).includes("example.com/a"), "with the caret in a link, its address shows");
await A.click(".bubble >> text=リンクを外す");
await is(["議事録を見る"], "and it can be removed");

ok(!errs.length, "no page errors " + errs.join(" | "));
await browser.close();
S.stop();
