import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInline, toRuns, fromRuns, tidyRuns, plainInline, openableUrl, headingLink, headingTarget } from "../public/inline.mjs";
import { parse, numbering, renumber } from "../public/line.mjs";
import { cleanLine, acceptable, untranslated } from "../server/llm/parse.mjs";
import { split, join } from "../server/llm/split.mjs";

const back = toks => toks.map(t => t.type === "text" ? t.text : t.open + t.inner + t.close).join("");
const kinds = s => parseInline(s).filter(x => x.type !== "text").map(x => [x.type, x.inner]);

test("parseInline: kinds, and the raw text survives", () => {
  const s = "**予算**と*案*、~~月曜~~、`npm test`、[議事録](https://example.com/a)、[赤]{.red}、==印==";
  assert.deepEqual(kinds(s), [["strong", "予算"], ["em", "案"], ["del", "月曜"], ["code", "npm test"], ["link", "議事録"], ["color", "赤"], ["mark", "印"]]);
  for (const x of [s, "2*3*4 ではない * x *", "****", "**", "a ** b", "`", "[x]", "[x] (y)", "~~ ~~", "a == b", "[x]{.pink}", "[x]{.red"]) assert.equal(back(parseInline(x)), x, x);
  assert.deepEqual(kinds("****"), []);
  assert.deepEqual(kinds("`**x**`"), [["code", "**x**"]]);
  assert.deepEqual(kinds("**a** b **c**"), [["strong", "a"], ["strong", "c"]], "two bold words, not one long one");
  assert.deepEqual(kinds("***x***"), [["strong", "*x*"]]);
  assert.deepEqual(kinds("**a *b***"), [["strong", "a *b*"]]);
  assert.deepEqual(kinds("[[x](u)]{.red}"), [["color", "[x](u)"]]);
});

test("toRuns / fromRuns: formatted text and back", () => {
  const S = { type: "strong" }, E = { type: "em" }, R = { type: "color", color: "red" }, L = { type: "link", href: "https://x.jp" }, C = { type: "code" };
  assert.deepEqual(toRuns("**[予算]{.red}**は"), [{ text: "予算", marks: [S, R] }, { text: "は", marks: [] }]);
  assert.equal(fromRuns([{ text: "予算", marks: [S, R] }, { text: "は", marks: [] }]), "[**予算**]{.red}は");
  assert.equal(fromRuns([{ text: "a ", marks: [S] }, { text: "b", marks: [] }]), "**a** b", "spaces stay outside the markers");
  assert.equal(fromRuns([{ text: "太", marks: [S] }, { text: "字", marks: [S, E] }]), "**太*字***");
  assert.equal(fromRuns([{ text: "赤", marks: [R, L] }]), "[[赤]{.red}](https://x.jp)");
  assert.equal(fromRuns([{ text: "x", marks: [C, S] }]), "**`x`**");
  assert.equal(plainInline("**[太字の赤]{.red}** と ==印=="), "太字の赤 と 印");
});

test("no text is ever lost, whatever is formatted (random runs)", () => {
  let seed = 7; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const marks = [{ type: "strong" }, { type: "em" }, { type: "del" }, { type: "mark" }, { type: "code" }, { type: "color", color: "blue" }, { type: "link", href: "https://x.jp" }];
  for (let k = 0; k < 5000; k++) {
    const runs = tidyRuns(Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => ({ text: ["a", "予算", "b c", " x", "y "][Math.floor(rnd() * 5)], marks: marks.filter(() => rnd() < 0.25) })));
    const s = fromRuns(runs);
    assert.equal(toRuns(s).map(r => r.text).join(""), runs.map(r => r.text).join(""), s);
    assert.equal(fromRuns(toRuns(s)), fromRuns(toRuns(fromRuns(toRuns(s)))), "stable: " + s);
  }
});

test("lines: checkboxes, and numbers count up per level", () => {
  assert.deepEqual([parse("- [ ] a").kind, parse("  - [x] b").kind, parse("- a").kind, parse("    1. c").lvl], ["task", "task", "ul", 2]);
  const n = numbering([["ol", 0, 1], ["ol", 0, 1], ["ol", 1, 1], ["ol", 1, 5], ["ol", 0, 1], ["ul", 1], ["ol", 0, 1], ["p", 0], ["ol", 0, 3]].map(([kind, lvl, num]) => ({ kind, lvl, num })));
  assert.deepEqual(n, [1, 2, 1, 2, 3, null, 4, null, 3]);
  assert.deepEqual(renumber(["1. a", "1. b", "  1. c", "1. d", "x"]), ["1. a", "2. b", "  1. c", "3. d", "x"]);
});

test("long lines are split at sentence ends, never inside a format, and nothing is lost", () => {
  const s = "本日の会議では、来期の予算について話し合いました。".repeat(4) + "**" + "太字の長い文です。".repeat(3) + "**[資料](https://x.jp/a.b)を参照してください。" + "次回は金曜日です。".repeat(8);
  const p = split(s);
  assert.ok(p.length > 2 && p.every(x => (x.text ?? x.lit).length <= 150));
  assert.equal(p.map(x => x.text ?? x.lit).join(""), s);
  assert.ok(p.some(x => x.text?.includes("[資料](https://x.jp/a.b)を参照してください。")), "a link stays with its sentence");
  assert.deepEqual(split("短い行"), [{ text: "短い行" }]);
  assert.equal(split("あ".repeat(1000)).map(x => x.text).join("").length, 1000);
  assert.equal(join([{ out: "One." }, { out: "Two." }, { lit: "**" }, { out: "x" }, { lit: "**" }], "en"), "One. Two.**x**");
  assert.equal(join([{ out: "一。" }, { out: "二。" }], "zh"), "一。二。");
});

test("translations keep inline markers; an echo of the original is refused", () => {
  for (const [out, src] of [["Check the **budget**", "**予算**を確認する"], ["Run `npm test`", "`npm test` を実行する"],
    ["~~Monday~~ Wednesday", "~~月曜日~~水曜日"], ["Please see the [minutes](https://example.com).", "[議事録](https://example.com)を見てください"]]) {
    assert.equal(cleanLine(out, src), out);
    assert.ok(acceptable(out, src, { tgt: "en" }), out);
  }
  assert.ok(untranslated("予算を確認する", "予算を確認する", "en"));
  assert.ok(!untranslated("Sato (佐藤) will check", "佐藤が確認する", "en"));
  assert.ok(!untranslated("OK", "OK", "ja"));
});

test("openableUrl: http(s) and mailto; a bare address means https", () => {
  assert.equal(openableUrl("https://example.com/a"), "https://example.com/a");
  assert.equal(openableUrl("alcedoworks.com"), "https://alcedoworks.com/");
  assert.equal(openableUrl("www.example.co.jp/x?y=1"), "https://www.example.co.jp/x?y=1");
  assert.equal(openableUrl("mailto:a@example.com"), "mailto:a@example.com");
  for (const x of ["javascript:alert(1)", "#2tg86s35mx1yth2v", "", "メモ"]) assert.equal(openableUrl(x), null, x);
  assert.equal(headingTarget("#2tg86s35mx1yth2v"), "2tg86s35mx1yth2v");
  assert.equal(headingLink("[a] b", "abc1234"), "[a b](#abc1234)");
});
