// Documents, tabs, outline, links to headings, version history. Run with test/e2e/run.sh.
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";

const DATA = "/tmp/e2edata-docs";
rmSync(DATA, { recursive: true, force: true });
const srv = spawn("node", ["--disable-warning=ExperimentalWarning", "/app/server/main.mjs"], {
  env: { ...process.env, DEV_NO_AUTH: "1", DATA_DIR: DATA, ENV_FILE: "/nonexistent", DEV_PORT: "8792", VERSION_QUIET_SEC: "1", LLM_PROFILE: process.env.LLM_PROFILE || "" },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise(r => srv.stdout.on("data", d => { if (String(d).includes('"listen"')) r(); }));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ok = (cond, msg) => { console.log((cond ? "PASS " : "FAIL ") + msg); if (!cond) process.exitCode = 1; };
const URL0 = "http://127.0.0.1:8792/?as=";

const browser = await chromium.launch();
const ctxA = await browser.newContext({ locale: "ja-JP", viewport: { width: 1400, height: 900 } });
await ctxA.grantPermissions(["clipboard-read", "clipboard-write"]);
const A = await ctxA.newPage();
const B = await (await browser.newContext({ locale: "ja-JP", viewport: { width: 1400, height: 900 } })).newPage();
const errs = [];
for (const p of [A, B]) p.on("pageerror", e => errs.push(String(e)));
const lines = p => p.$$eval("#sheets .ed .blk", ds => ds.map(d => d.textContent));
const typeLines = async (p, arr) => { for (const s of arr) { await p.keyboard.type(s); await p.keyboard.press("Enter"); } };

// 1. the top page is the document list
await A.goto(URL0 + "alice");
await A.waitForSelector("#home-list .docitem");
ok(await A.isVisible("#home") && !(await A.isVisible("#sheets")), "the top page is the document list");
ok((await A.textContent("#home-list")).includes("議事録"), "the first document is listed");

// 2. a new document opens with its title ready to type
await A.click("#home-new");
await A.waitForSelector('#sheets .ed[contenteditable="true"]');
ok(/^#\/[a-z0-9]+\/ja$/.test(new URL(A.url()).hash), "the URL names the tab: " + new URL(A.url()).hash);
ok(await A.evaluate(() => document.activeElement.id === "doc-title"), "the caret is in the title");
await A.keyboard.type("第3回 定例");
await A.keyboard.press("Enter");
await sleep(300);

// 3. write headings: the outline follows
await A.click("#sheets .ed");
await typeLines(A, ["# 議題", "予算について", "## 予算", "来期の予算案", "## 日程", "次回は金曜"]);
await sleep(400);
const outline = await A.$$eval("#outline .ol-link", as => as.map(a => a.textContent));
ok(JSON.stringify(outline) === JSON.stringify(["議題", "予算", "日程"]), "outline lists the headings: " + JSON.stringify(outline));
ok(await A.$eval("#outline .ol-item.lv2", li => getComputedStyle(li).paddingLeft !== "0px"), "level-2 headings are indented");

// 4. a second tab, with a link back to a heading of the first
await A.click("#tab-add");
await sleep(600);
ok((await A.$$("#tablist .tab")).length === 2, "a second tab");
const tab1 = await A.$eval("#tablist .tab", li => li.dataset.tab);
ok((await lines(A)).join("") === "", "the new tab is empty");
await A.click("#sheets .ed");
await A.keyboard.type("詳しくは ");
await A.keyboard.press("Control+Shift+K");
await A.waitForSelector(".picker .pk-item");
const picks = await A.$$eval(".picker .pk-item", li => li.map(x => x.textContent));
ok(picks.length === 3 && picks[1].includes("予算"), "the picker lists the first tab's headings: " + JSON.stringify(picks));
await A.keyboard.type("日程");
await A.keyboard.press("Enter");
await sleep(200);
const linked = (await lines(A))[0];
ok(/^詳しくは \[日程\]\(#[a-z0-9]+\)$/.test(linked), "a heading link was inserted: " + linked);
await A.keyboard.press("Enter");
await A.keyboard.type("次の行");
await sleep(600);

// 5. one click on the link jumps to the first tab and the heading
await A.click("#sheets .il-hlink");
await sleep(1000);
ok(new URL(A.url()).hash.startsWith("#/" + tab1), "the click opened the first tab");
const flashed = await A.$$eval("#sheets .blk.flash", ds => ds.map(d => d.textContent));
ok(flashed.length && flashed[0].includes("日程"), "the heading is highlighted: " + JSON.stringify(flashed));

// 6. outline click scrolls; the link button copies [heading](#id), which pastes as a link
await A.click("#sheets .ed .blk:nth-child(2)");                  // "予算について"
await A.keyboard.press("End");
await A.keyboard.type(" → ");
await A.click("#outline .ol-item:nth-child(3) .ol-ins", { force: true });
await sleep(200);
const clip = await A.evaluate(() => navigator.clipboard.readText());
ok(/^\[日程\]\(#[a-z0-9]+\)$/.test(clip), "the outline link button copies the heading link: " + clip);
ok((await lines(A))[1] === "予算について → ", "copying does not change the text: " + (await lines(A))[1]);
ok((await A.textContent("#notices")).includes("コピーしました"), "a notice says it was copied");
await A.keyboard.press("Control+V");
await sleep(200);
ok((await lines(A))[1] === "予算について → " + clip, "pasting puts the link at the caret: " + (await lines(A))[1]);
await A.keyboard.press("Enter");
await sleep(500);

// 7. B sees the document, its tabs and only the open tab's lines
await B.goto(URL0 + "bob");
await B.waitForSelector("#home-list .docitem");
const titles = await B.$$eval("#home-list .docitem-title", s => s.map(x => x.textContent));
ok(titles[0] === "第3回 定例", "B lists the new document first: " + JSON.stringify(titles));
await B.click("#home-list .doc-link");
await B.waitForSelector('#sheets .ed[contenteditable="true"]');
await sleep(500);
ok((await B.$$("#tablist .tab")).length === 2, "B sees both tabs");
ok((await B.inputValue("#doc-title")) === "第3回 定例", "B sees the title");

// 7b. presence: B sees A's face and caret; A sees B
await A.click("#sheets .ed .blk:first-child");
await A.keyboard.press("End");
await sleep(900);
const faces = await B.$$eval("#peers .peer", ps => ps.map(p => p.title));
ok(faces.some(f => f.startsWith("alice")), "B sees alice in the header: " + JSON.stringify(faces));
const carets = await B.$$eval("#sheets .rcaret .rname", e => e.map(x => x.textContent));
ok(carets.includes("alice"), "B sees alice's caret: " + JSON.stringify(carets));
const caretBox = await B.$eval("#sheets .rcaret", e => { const r = e.getBoundingClientRect(); return [r.width, r.height]; }).catch(() => [0, 0]);
ok(caretBox[1] > 10, "the caret has the height of a line: " + caretBox);
ok((await A.$$eval("#peers .peer", ps => ps.map(p => p.title))).some(f => f.startsWith("bob")), "A sees bob");
ok((await A.$$("#tablist .tab-peer")).length >= 1, "the tab list shows who is on which tab");

// 8. rename a tab (double click), B follows
await A.dblclick("#tablist .tab:nth-child(2) .tab-name");
await A.keyboard.press("Control+A");
await A.keyboard.type("メモ");
await A.keyboard.press("Enter");
await sleep(500);
ok((await B.textContent("#tablist .tab:nth-child(2) .tab-name")) === "メモ", "B sees the renamed tab");
await A.click("#tablist .tab:nth-child(1) .tab-name");            // (the double click also opened that tab)
await A.waitForSelector('#sheets .ed[contenteditable="true"]');

// 9. history: wait for an automatic version, change something, restore
await sleep(1800);
await A.click("#btn-hist");
await A.waitForSelector("#hist .vitem");
const nv = (await A.$$("#hist .vitem")).length;
ok(nv >= 1, "the history lists versions: " + nv);
await A.click("#sheets .ed .blk:first-child", { force: true }).catch(() => {});
await A.click("#btn-hist");                                       // close, edit, open again
await A.click("#sheets .ed .blk:first-child");
await A.keyboard.press("End");
await A.keyboard.type("（変更）");
await A.keyboard.press("Enter");
await sleep(2500);
await A.click("#btn-hist");
await A.waitForSelector("#hist .vitem");
let vitems = await A.$$("#hist .vitem");
await vitems[0].click();                                            // the newest: has the change
await A.waitForSelector("#preview .ed.ro .blk");
await sleep(200);
ok((await A.$$("#preview .ed.diff .df-chg")).length >= 1, "the change is marked in the preview");
ok((await A.textContent("#preview .pv-sum")).includes("変更 1"), "a summary of the changes: " + await A.textContent("#preview .pv-sum"));
ok((await A.textContent("#preview .pv-title")).includes("alice"), "who edited is shown");
ok((await A.textContent("#hist .vlist")).includes("alice"), "the list shows who edited");
ok(((await A.getAttribute("#preview .df-chg", "title")) || "").includes("変更前"), "the old text is in the tooltip");
await A.click("#preview .pv-toggle input");
ok((await A.$$("#preview .ed.diff")).length === 0, "changes can be hidden");
await A.click("#preview .pv-toggle input");
vitems = await A.$$("#hist .vitem");
await vitems[vitems.length > 1 ? 1 : 0].click();                   // the version before the change
await A.waitForSelector("#preview .ed.ro .blk");
const pv = await A.$$eval("#preview .ed.ro .blk", ds => ds.map(d => d.textContent));
ok(pv[0] === "議題" || pv[0] === "# 議題", "the preview shows the old text: " + JSON.stringify(pv.slice(0, 2)));
ok(await A.$eval("#preview .ed.ro", e => e.contentEditable !== "true"), "the preview cannot be edited");
ok((await A.$$("#preview .pv-tabs .chip")).length === 2, "the preview lets you pick the tab");
await A.click("#preview .btn.primary");
ok(await A.isVisible("#preview .pv-note"), "restore asks first");
await A.click("#preview .btn.primary");
await sleep(800);
ok(!(await A.isVisible("#preview")), "history closes after the restore");
ok(!(await lines(A))[0].includes("（変更）"), "A is back to the old text: " + (await lines(A))[0]);
ok(!(await lines(B)).some(s => s.includes("（変更）")), "B follows the restore");

// 10. name the current version
await A.click("#btn-hist");
await A.waitForSelector("#hist .hist-save .btn");
await A.click("#hist .hist-save .btn");
await A.keyboard.type("確定版");
await A.keyboard.press("Enter");
await sleep(600);
ok((await A.textContent("#hist .vlist")).includes("確定版"), "a named version is listed");
await A.click("#btn-hist");

// 11. delete a tab: B, looking at it, moves to the first tab
await B.click("#tablist .tab:nth-child(2) .tab-name");
await sleep(600);
await A.click("#tablist .tab:nth-child(2) .tab-more");
await A.click(".menu .menu-item.danger");
await A.click(".menu .menu-item.danger");                           // second click confirms
await sleep(800);
ok((await A.$$("#tablist .tab")).length === 1, "the tab is gone");
ok(new URL(B.url()).hash.startsWith("#/" + tab1), "B was moved to the remaining tab");

// 11b. the toolbar over selected text: colour, highlight
await A.click("#sheets .ed");
await A.keyboard.press("Control+End");
await A.keyboard.press("Enter");
await A.keyboard.type("予算は来週まで");
for (let i = 0; i < 5; i++) await A.keyboard.press("ArrowLeft");
for (let i = 0; i < 2; i++) await A.keyboard.press("Shift+ArrowLeft");
await sleep(200);
ok(await A.isVisible(".fmtbar"), "selecting text shows the toolbar");
await A.click(".fmtbar .sw.c-red");
await sleep(150);
const colored = (await lines(A)).at(-1);
ok(colored === "[予算]{.red}は来週まで", "the red dot colours the selection: " + colored);
await A.click(".fmtbar .sw.c-blue");
ok((await lines(A)).at(-1) === "[予算]{.blue}は来週まで", "another dot changes the colour");
await A.keyboard.press("Control+Shift+H");
ok((await lines(A)).at(-1) === "[==予算==]{.blue}は来週まで", "Ctrl+Shift+H highlights: " + (await lines(A)).at(-1));
await A.keyboard.press("End");
await A.keyboard.press("Enter");
await sleep(600);
const shown = await A.$eval("#sheets .ed .blk:nth-last-child(2)", d => { const c = d.querySelector(".il-color"); const m = d.querySelector(".il-mark"); return { color: c && getComputedStyle(c).color, mark: !!m, text: d.innerText }; });
ok(shown.color === "rgb(26, 102, 210)" && shown.mark && shown.text.trim() === "予算は来週まで", "shown blue and highlighted, marks hidden: " + JSON.stringify(shown));
ok((await B.$$("#sheets .il-color.c-blue")).length >= 1, "B sees the colour");
await A.click("#sheets .ed .blk:last-child");
ok(!(await A.isVisible(".fmtbar")), "no toolbar without a selection");

// 12. trash: B goes back to the list; restore from the trash
await A.click(".home-link");
await A.waitForSelector("#home-list .docitem");
await A.click("#home-list .docitem:first-child .doc-more");
await A.click(".menu .menu-item.danger");
await A.click(".menu .menu-item.danger");
await sleep(800);
ok(await B.isVisible("#home"), "B is sent back to the document list");
ok(await A.isVisible("#home-trash"), "the trash is shown");
await A.click("#home-trash summary");
await A.click("#home-trash-list .btn:not(.danger)");
await sleep(600);
ok((await A.$$eval("#home-list .docitem-title", s => s.map(x => x.textContent))).includes("第3回 定例"), "restored from the trash");

// 12b. the list's menu: the usual actions
await A.click("#home-list .docitem:first-child .doc-more");
const items = await A.$$eval(".menu .menu-item", b => b.map(x => x.textContent));
ok(JSON.stringify(items) === JSON.stringify(["開く", "新しいタブで開く", "名前を変更", "コピーを作成", "ダウンロード（Markdown）", "ゴミ箱へ移動"]), "menu items: " + JSON.stringify(items));
await A.click(".menu >> text=コピーを作成");
await sleep(600);
let names = await A.$$eval("#home-list .docitem-title", s => s.map(x => x.textContent));
ok(names.includes("第3回 定例 のコピー"), "a copy is listed: " + JSON.stringify(names));
const copyRow = `#home-list .docitem:has(.docitem-title:text-is("第3回 定例 のコピー"))`;
await A.click(`${copyRow} .doc-more`);
await A.click(".menu >> text=名前を変更");
await A.keyboard.press("Control+A");
await A.keyboard.type("第4回 定例");
await A.keyboard.press("Enter");
await sleep(500);
names = await A.$$eval("#home-list .docitem-title", s => s.map(x => x.textContent));
ok(names.includes("第4回 定例") && names.includes("第3回 定例"), "renamed from the list: " + JSON.stringify(names));
await A.click(`#home-list .docitem:has(.docitem-title:text-is("第4回 定例")) .doc-more`);
const [dl] = await Promise.all([A.waitForEvent("download"), A.click(".menu >> text=ダウンロード（Markdown）")]);
const md = (await import("node:fs")).readFileSync(await dl.path(), "utf8");
ok(dl.suggestedFilename() === "第4回 定例-ja.md" && md.startsWith("# 議題") && md.includes('<span style="color:#1a73e8"><mark>予算</mark></span>'), "download: " + dl.suggestedFilename() + " " + JSON.stringify(md.slice(-80)));
await A.click(`#home-list .docitem:has(.docitem-title:text-is("第4回 定例")) .doc-link`);
await A.waitForSelector('#sheets .ed[contenteditable="true"]');
const copied = (await lines(A)).find(s => s.includes("[日程](#"));
const headId = await A.$eval("#outline .ol-item:nth-child(3)", li => li.dataset.id);
ok(copied && copied.includes(`(#${headId})`), "links in the copy point to the copy's headings");
await A.click(".home-link");
await A.waitForSelector("#home-list .docitem");
await A.click(`#home-list .docitem:has(.docitem-title:text-is("第3回 定例")) .doc-link`);
await A.waitForSelector('#sheets .ed[contenteditable="true"]');
await A.click(".home-link");
await A.waitForSelector("#home-list .docitem");

// 13. sidebar toggle is remembered
await A.click("#home-list .doc-link");
await A.waitForSelector("#side");
await A.click("#btn-side");
ok(!(await A.isVisible("#side")), "the sidebar hides");
await A.reload();
await A.waitForSelector('#sheets .ed[contenteditable="true"]');
ok(!(await A.isVisible("#side")), "and stays hidden after a reload");
await A.click("#btn-side");

// 14. old links (#ja) still open the last tab
await A.goto(URL0 + "alice#all");
await A.waitForSelector('#sheets .ed[contenteditable="true"]');
ok(/^#\/[a-z0-9]+\/all$/.test(new URL(A.url()).hash), "an old #all link opens a tab: " + new URL(A.url()).hash);

ok(!errs.length, "no page errors " + errs.join(" | "));
await browser.close();
srv.kill("SIGTERM");
