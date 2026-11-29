import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInline, toggleWrap, insertLink, linkUrlAt, openableUrl } from "../public/inline.mjs";
import { cleanLine, acceptable } from "../server/llm/parse.mjs";

const back = toks => toks.map(t => t.type === "text" ? t.text : t.open + t.inner + t.close).join("");

test("parseInline: kinds, and the raw text survives", () => {
  const s = "**予算**と*案*、~~月曜~~、`npm test`、[議事録](https://example.com/a)";
  const t = parseInline(s);
  assert.deepEqual(t.filter(x => x.type !== "text").map(x => [x.type, x.inner]),
    [["strong", "予算"], ["em", "案"], ["del", "月曜"], ["code", "npm test"], ["link", "議事録"]]);
  assert.equal(back(t), s);
  for (const plain of ["2*3*4 ではない * x *", "****", "**", "a ** b", "`", "[x]", "[x] (y)", "~~ ~~"]) {
    assert.equal(back(parseInline(plain)), plain, plain);
  }
  assert.deepEqual(parseInline("****").map(x => x.type), ["text"]);
  assert.deepEqual(parseInline("`**x**`").map(x => x.type), ["code"]);         // no formatting inside code
});

test("toggleWrap: wrap, unwrap from outside and inside, empty selection", () => {
  assert.deepEqual(toggleWrap("予算を確認", 0, 2, "**"), { text: "**予算**を確認", a: 2, b: 4 });
  assert.deepEqual(toggleWrap("**予算**を確認", 2, 4, "**"), { text: "予算を確認", a: 0, b: 2 });
  assert.deepEqual(toggleWrap("**予算**を確認", 0, 6, "**"), { text: "予算を確認", a: 0, b: 2 });
  assert.deepEqual(toggleWrap("ab", 1, 1, "**"), { text: "a****b", a: 3, b: 3 });
  // italic inside bold wraps instead of eating the bold marker
  assert.deepEqual(toggleWrap("**予算**", 2, 4, "*"), { text: "***予算***", a: 3, b: 5 });
  assert.deepEqual(toggleWrap("- 月曜", 2, 4, "~~"), { text: "- ~~月曜~~", a: 4, b: 6 });
});

test("insertLink", () => {
  assert.deepEqual(insertLink("議事録を見る", 0, 3), { text: "[議事録]()を見る", a: 6, b: 6 });
  assert.deepEqual(insertLink("see https://x.jp/a", 4, 18), { text: "see [](https://x.jp/a)", a: 5, b: 5 });
});

test("translations keep inline markers through cleanLine and acceptable", () => {
  for (const [out, src] of [["Check the **budget**", "**予算**を確認する"], ["Run `npm test`", "`npm test` を実行する"],
    ["~~Monday~~ Wednesday", "~~月曜日~~水曜日"], ["Please see the [minutes](https://example.com).", "[議事録](https://example.com)を見てください"]]) {
    assert.equal(cleanLine(out, src), out);
    assert.ok(acceptable(out, src, { tgt: "en" }), out);
  }
});

test("linkUrlAt: the link under an offset, markers counted", () => {
  const line = "- 詳細は[議事録](https://example.com/a)と[別](http://x.jp)へ";
  assert.equal(linkUrlAt(line, 0), null);                       // on the list marker
  assert.equal(linkUrlAt(line, 6), "https://example.com/a");    // on 議事録
  assert.equal(linkUrlAt(line, line.indexOf("example")), "https://example.com/a");
  assert.equal(linkUrlAt(line, line.indexOf("別")), "http://x.jp");
  assert.equal(linkUrlAt(line, line.indexOf("と")), null);
  assert.equal(linkUrlAt("**[太字のリンク](u)**", 3), "u");     // nested, as displayed
  assert.equal(linkUrlAt("==[マーカー](w)==", 3), "w");
  assert.equal(linkUrlAt("`[コード](u)`", 3), null);           // code stays code

});

test("colours and highlights: parsed, nested text kept, set / changed / removed", async () => {
  const { setColor, plainInline } = await import("../public/inline.mjs");
  const s = "[予算]{.red}は==重要==、[リンク](https://x.test)、[x]{.pink}";
  const t = parseInline(s);
  assert.deepEqual(t.filter(x => x.type !== "text").map(x => [x.type, x.inner, x.color]),
    [["color", "予算", "red"], ["mark", "重要", undefined], ["link", "リンク", undefined]]);
  assert.equal(back(t), s);
  for (const plain of ["a == b", "====", "[x]{.red", "[x]{red}"]) assert.equal(back(parseInline(plain)), plain, plain);
  assert.equal(plainInline("**[太字の赤]{.red}** と ==印=="), "太字の赤 と 印");
  // wrap, recolour from inside or over the whole span, remove
  assert.deepEqual(setColor("- 予算を確認", 2, 4, "red"), { text: "- [予算]{.red}を確認", a: 3, b: 5 });
  assert.deepEqual(setColor("- [予算]{.red}を確認", 3, 5, "blue"), { text: "- [予算]{.blue}を確認", a: 3, b: 5 });
  assert.deepEqual(setColor("- [予算]{.red}を確認", 2, 12, "green"), { text: "- [予算]{.green}を確認", a: 3, b: 5 });
  assert.deepEqual(setColor("- [予算]{.red}を確認", 3, 4, null), { text: "- 予算を確認", a: 2, b: 4 });
  assert.equal(setColor("a [b] c", 0, 5, "red").text, "a [b] c", "brackets in the selection: unchanged");
  assert.equal(setColor("abc", 1, 1, "red").text, "abc", "nothing selected: unchanged");
});

test("openableUrl: http(s) and mailto; a bare address means https", () => {
  assert.equal(openableUrl("https://example.com/a"), "https://example.com/a");
  assert.equal(openableUrl("alcedoworks.com"), "https://alcedoworks.com/");
  assert.equal(openableUrl("www.example.co.jp/x?y=1"), "https://www.example.co.jp/x?y=1");
  assert.equal(openableUrl("mailto:a@example.com"), "mailto:a@example.com");
  assert.equal(openableUrl("javascript:alert(1)"), null);
  assert.equal(openableUrl("#2tg86s35mx1yth2v"), null);
  assert.equal(openableUrl(""), null);
  assert.equal(openableUrl("メモ"), null);
});
