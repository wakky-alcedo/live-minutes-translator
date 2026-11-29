/* UI language (labels, messages, help): Japanese, English, Simplified Chinese.
   Separate from the minutes' languages. Chosen in the header and kept per browser; until then
   the browser's language decides (ja / zh / en, anything else -> en). */

const KEY = "sangengo:ui";
export const UI_LANGS = { ja: "日本語", en: "English", zh: "中文" };

function initial() {
  try { const v = localStorage.getItem(KEY); if (v in UI_LANGS) return v; } catch {}
  for (const l of navigator.languages || [navigator.language || ""]) {
    const s = String(l).toLowerCase();
    if (s.startsWith("ja")) return "ja";
    if (s.startsWith("zh")) return "zh";
    if (s.startsWith("en")) return "en";
  }
  return "en";
}
let cur = initial();
export const uiLang = () => cur;
export function setUiLang(l) {
  if (!(l in UI_LANGS)) return;
  cur = l;
  try { localStorage.setItem(KEY, l); } catch {}
}

/* name of a minutes language, in the UI language */
const NAMES = {
  ja: { ja: "日本語", en: "英語", zh: "中国語" },
  en: { ja: "Japanese", en: "English", zh: "Chinese" },
  zh: { ja: "日语", en: "英语", zh: "中文" },
};
export const langName = l => NAMES[cur][l] || l;

const kbd = k => `<kbd>${k}</kbd>`;
const C = (...k) => k.map(kbd).join("+");
function help(s) {
  const row = (a, b) => `<tr><td>${a}</td><td>${b}</td></tr>`;
  return `<h2>${s.h1}</h2><table>
${row("<code># </code><code>## </code><code>### </code>", s.head)}
${row("<code>- </code>", s.ul)}
${row("<code>1. </code>", s.ol)}
${row("<code>&gt; </code>", s.quote)}
${row(`<code>**${s.boldW}**</code>`, `${s.bold}${s.p(C("Ctrl", "B"))}`)}
${row(`<code>*${s.italW}*</code>`, `${s.ital}${s.p(C("Ctrl", "I"))}`)}
${row(`<code>~~${s.strikeW}~~</code>`, `${s.strike}${s.p(C("Ctrl", "Shift", "X"))}`)}
${row(`<code>\`${s.codeW}\`</code>`, `${s.code}${s.p(C("Ctrl", "`"))}`)}
${row(`<code>[${s.linkW}](URL)</code>`, `${s.link}${s.p(C("Ctrl", "K"))}`)}
${row(`<code>==${s.markW}==</code>`, `${s.mark}${s.p(C("Ctrl", "Shift", "H"))}`)}
${row(`<code>[${s.colorW}]{.red}</code>`, s.color)}
</table><h2>${s.h2}</h2><table>
${row(`${C("Ctrl", "B")} / ${kbd("I")} / ${C("Shift", "X")} / ${kbd("`")}`, s.kFmt)}
${row(C("Ctrl", "K"), s.kLink)}
${row(`${C("Ctrl", s.click)}`, s.kOpen)}
${row(C("Ctrl", "Shift", "K"), s.kHLink)}
${row(C("Ctrl", "V"), s.kImg)}
${row(kbd("Enter"), s.kEnter)}
${row(`${kbd("Tab")} / ${C("Shift", "Tab")}`, s.kTab)}
${row(`${kbd("Backspace")}${s.kBsWhere}`, s.kBs)}
</table><div>${s.note1}</div><div>${s.note2}</div><div>${s.note3}</div>
<div><span class="legend"><span class="dot" style="background:var(--accent)"></span>${s.lBusy}</span><span class="legend"><span class="dot" style="background:var(--warn)"></span>${s.lWait}</span><span class="legend"><span class="dot" style="background:var(--err)"></span>${s.lFail}</span>${s.lSrc}</div>`;
}

const T = {
  ja: {
    title: "三言語議事録",
    connecting: "接続中…",
    "tabs.aria": "表示する言語",
    "tabs.all": "3言語並列",
    "idle.label": "入力が止まったら確定",
    "idle.3000": "3秒後", "idle.5000": "5秒後", "idle.10000": "10秒後", "idle.0": "しない",
    "theme.label": "ダーク", "theme.aria": "ダークモード",
    "ui.aria": "表示言語",
    export: "Markdownで保存", "link.open": "Ctrl+クリックで開く（Mac は ⌘+クリック）",
    "home.h": "ドキュメント", "home.new": "新しいドキュメント", "home.q": "ドキュメントを検索",
    "home.none": "見つかりません", "home.empty": "ドキュメントはまだありません",
    "home.trash": n => `ゴミ箱（${n}）`, "home.trashNote": n => `ゴミ箱のドキュメントは ${n} 日後に完全に削除されます。`,
    "home.back": "ドキュメント一覧へ",
    "doc.title.aria": "ドキュメント名", "doc.untitled": "無題のドキュメント",
    "doc.menu": n => `「${n}」の操作`, "doc.trash": "ゴミ箱へ移動", "doc.trashAsk": "本当にゴミ箱へ移動する",
    "doc.open": "開く", "doc.openNew": "新しいタブで開く", "doc.rename": "名前を変更", "doc.copy": "コピーを作成",
    "doc.copyOf": n => `${n} のコピー`, "doc.copied": n => `「${n}」のコピーを作成しました。`, "doc.download": "ダウンロード（Markdown）",
    "doc.updated": d => `更新 ${d}`, "doc.tabs": n => `${n} タブ`, "doc.lines": n => `${n} 行`,
    "doc.trashed": d => `${d} に削除`, "doc.restore": "元に戻す", "doc.purge": "完全に削除", "doc.purgeAsk": "元に戻せません。削除する",
    "doc.gone": "このドキュメントはゴミ箱へ移動されました。",
    "side.btn": "タブと見出し", "side.tabs": "タブ", "tab.add": "タブを追加", "tab.default": n => `タブ ${n}`,
    "tab.menu": n => `「${n}」の操作`, "tab.rename": "名前を変更", "tab.up": "上へ移動", "tab.down": "下へ移動",
    "tab.delete": "タブを削除", "tab.deleteAsk": "本当に削除する（履歴から戻せます）", "tab.deleted": n => `「${n}」を削除しました。版の履歴から戻せます。`,
    "outline.aria": "見出し", "outline.empty": "「# 」「## 」で見出しを書くと、ここに並びます",
    "outline.untitled": "（空の見出し）", "outline.copy": "この見出しへのリンクをコピー", "outline.copied": "見出しへのリンクをコピーしました。本文に貼り付けると、クリックでこの見出しへ飛べます。", "outline.copyFailed": "コピーできませんでした。",
    "hlink.open": "クリックで見出しへ移動", "hlink.missing": "リンク先の見出しが見つかりません（削除されたか、別のドキュメントです）。",
    "hlink.noCaret": "リンクを入れる場所（本文の行）に先にカーソルを置いてください。",
    "pick.title": "見出しへのリンク", "pick.ph": "見出しを検索", "pick.none": "見出しがありません",
    "hist.open": "版の履歴", "hist.h": "版の履歴", "hist.close": "閉じる",
    "hist.saveNow": "今の状態に名前を付けて保存", "hist.labelPh": "版の名前（例：第1回 確定版）", "hist.save": "保存", "hist.saved": "版を保存しました。",
    "hist.empty": "まだ版はありません。編集が止まって2分たつと、自動で保存されます。",
    "hist.note": "編集が2分止まるたび（続けて編集していても10分ごと）に自動で保存されます。タブの削除・全削除・復元の前の状態も残ります。名前を付けた版はずっと残ります。",
    "hist.pick": "右の一覧から版を選ぶと、ここに表示されます。", "hist.loading": "読み込み中…",
    "hist.readonly": "閲覧のみ", "hist.blankTab": "（このタブは空でした）",
    "hist.restore": "この版を復元", "hist.restoreYes": "復元する",
    "hist.restoreAsk": "ドキュメント全体（すべてのタブ）がこの版に戻ります。今の状態も履歴に残るので、あとから戻せます。",
    "hist.restored": d => `${d} の版を復元しました。`, "hist.name": "名前を付ける", "hist.rename": "名前を変更",
    "hist.reason.manual": "手動で保存", "hist.reason.restore": "復元する前", "hist.reason.clear": "タブを空にする前",
    "hist.reason.tab_delete": "タブを削除する前", "hist.reason.trash": "ゴミ箱へ移す前",
    "hist.authors": n => `編集：${n}`, "hist.showChanges": "変更を表示", "hist.first": "最初の版です",
    "hist.noChange": "このタブは前の版から変わっていません", "hist.diffSum": (a, c, d) => `前の版から：追加 ${a}・変更 ${c}・削除 ${d} 行`,
    "hist.deletedLine": "この版で削除された行", "hist.before": x => `変更前：${x}`, "hist.by": n => `${n} が編集`,
    "peer.title": (n, tb) => `${n}（${tb}を表示中）`,
    "more.aria": "その他の設定と操作",
    "fmt.aria": "書式", "fmt.bold": "太字（Ctrl+B）", "fmt.italic": "斜体（Ctrl+I）", "fmt.strike": "取り消し線（Ctrl+Shift+X）", "fmt.code": "コード（Ctrl+`）",
    "fmt.link": "リンク（Ctrl+K）", "fmt.color": c => `文字の色：${c}`, "fmt.noColor": "文字の色を外す", "fmt.mark": "マーカー（Ctrl+Shift+H）",
    "color.red": "赤", "color.orange": "オレンジ", "color.green": "緑", "color.blue": "青", "color.purple": "紫",
    "err.offline": "接続されていません。再接続してからもう一度どうぞ。", "err.call": "操作できませんでした。",
    "err.too_many_docs": "ドキュメント数の上限に達しました。", "err.too_many_tabs": "タブ数の上限に達しました。",
    "err.last_tab": "最後のタブは削除できません。", "err.not_found": "見つかりませんでした。",
    "clear.yes": "削除する", "clear.no": "やめる",
    "ed.aria": l => `${langName(l)}の議事録`,
    "st.src": l => `原文（${langName(l)}）`,
    "st.busy": l => `${langName(l)}から翻訳中`, "ph.busy": "翻訳中…",
    "st.fail": m => `翻訳失敗：${m}`, "ph.fail": "翻訳失敗",
    "st.stale": "原文が更新されました。訳は古い版です", "st.waiting": "翻訳待ち", "ph.waiting": "翻訳待ち",
    "st.from": l => `${langName(l)}から翻訳`,
    "fail.rate_limited": "呼び出しが多すぎます。少し待って再翻訳してください",
    "fail.queue_full": "翻訳待ちの行が多すぎます。少し待って再翻訳してください",
    "fail.too_long": n => `長すぎるため翻訳しません（${n}文字まで）`,
    "fail.timeout": "翻訳に時間がかかりすぎました",
    "fail.unavailable": "翻訳サーバーに接続できません",
    "fail.invalid_output": "翻訳結果を読み取れませんでした",
    "fail.partial": "一部の言語を翻訳できませんでした",
    "fail.error": "一時的なエラー",
    "sum.lines": n => `<b>${n}</b> 行`, "sum.busy": n => `翻訳中 <b>${n}</b>`, "sum.waiting": n => `翻訳待ち <b>${n}</b>`,
    "sum.retry": "まとめて再翻訳", "sum.unsent": n => `未送信 <b>${n}</b>`,
    "err.quota_exceeded": "保存できる行数の上限に達しました。不要な行を削除してください。",
    "err.line_too_long": "長すぎる行は保存できません。行を分けてください。",
    "err.rate_limited": "翻訳の呼び出しが多すぎます。少し待ってから「まとめて再翻訳」を押してください。",
    "err.queue_full": "翻訳待ちの行が多すぎます。少し待ってから「まとめて再翻訳」を押してください。",
    "err.write": "保存に失敗しました。その行をもう一度編集してください。",
    "img.uploading": "画像をアップロード中…",
    "err.img_too_big": n => `画像が大きすぎます（1枚${n}MBまで）。`,
    "err.img_type": "貼り付けられる画像は PNG・JPEG・GIF・WebP だけです。",
    "err.img_rate_limited": "画像の貼り付けが多すぎます。少し待ってください。",
    "err.img_quota": "画像の保存容量の上限に達しました。",
    "err.img_failed": "画像をアップロードできませんでした。",
    "err.img_expired": "ログインの期限が切れたため、画像をアップロードできませんでした。ページを再読み込みしてください。",
    "err.img_export": "画像を読み込めなかったため、保存できませんでした。",
    "conn.expired": "ログインの有効期限が切れました。書いた内容はこの端末に残っています。再読み込みしてログインすると、送信されます。",
    "conn.expiredBtn": "再読み込みしてログイン",
    "conn.offline": "サーバーとの接続が切れました。書いた内容はこの端末に残り、再接続したときに送信されます。",
    "conn.offlineBtn": "今すぐ再接続",
    "conn.reconnecting": "再接続しています…",
    help: help({
      p: x => `（${x}）`, h1: "書き方", head: "見出し",
      ul: `箇条書き。${kbd("Enter")} で次の項目が続き、空の項目で ${kbd("Enter")} を押すと箇条書きを抜ける。${kbd("Tab")} / ${C("Shift", "Tab")} で字下げ`,
      ol: "番号付きリスト。番号は自動で増える", quote: "引用",
      boldW: "太字", bold: "太字", italW: "斜体", ital: "斜体", strikeW: "取り消し", strike: "取り消し線", codeW: "コード", code: "コード", linkW: "文字", link: "リンク",
      markW: "目立たせる", mark: "マーカー", colorW: "赤い文字", color: "文字の色（red・orange・green・blue・purple）。文字を選ぶと出るツールバーの色の丸からも付けられる",
      h2: "ショートカット",
      kFmt: "選んだ文字を太字・斜体・取り消し線・コードにする。もう一度押すと外れる。何も選んでいなければ記号の間にカーソルを置く",
      click: "クリック", kOpen: "リンクの上で：新しいタブで開く（Mac は ⌘+クリック）",
      kImg: "画像を貼り付ける（スクリーンショットなど。PNG・JPEG・GIF・WebP、1枚5MBまで）。画像は1行になり、翻訳はされず、どの言語にも同じ画像が出ます。消すときは、画像をクリックして Backspace",
      kLink: "リンクにする。選んだ文字が URL なら <code>[](URL)</code> にして、文字を入れる位置へカーソルを置く",
      kEnter: "行を分ける（その行を確定）。箇条書き・番号・引用は次の行に続く",
      kHLink: "見出しへのリンクを入れる（すべてのタブの見出しから選ぶ）。リンクは1回クリックでその見出しへ飛ぶ。左の見出し一覧の🔗ボタンでは、その見出しへのリンクをコピーできる",
      note3: "左の欄にドキュメントのタブと、開いているタブの見出し一覧が出ます。見出しをクリックするとそこへ移動します。",
      kTab: "箇条書き・番号の字下げ / 字上げ", kBsWhere: "（記号の直後）", kBs: "字上げ、または行頭の記号を外す",
      note1: `Mac では ${kbd("Ctrl")} の代わりに ${kbd("⌘")} も使えます。書式の記号は訳文にもそのまま残ります。カーソルのない行では記号を隠して、書式だけを表示します。元に戻す（${C("Ctrl", "Z")}）には対応していません。`,
      note2: "どの言語のページに書いても、その行が原文になり、残り2言語へ翻訳されます。行頭の記号は全言語で共通です。カーソルが別の行へ移ったとき、または入力が止まって設定の秒数がたったときに確定します。",
      lBusy: "翻訳中", lWait: "翻訳待ち・訳が古い", lFail: "翻訳失敗", lSrc: "3言語並列では原文の行に色が付きます。",
    }),
  },

  en: {
    title: "Trilingual Minutes",
    connecting: "Connecting…",
    "tabs.aria": "Language to show",
    "tabs.all": "All three",
    "idle.label": "Commit after a pause of",
    "idle.3000": "3 s", "idle.5000": "5 s", "idle.10000": "10 s", "idle.0": "never",
    "theme.label": "Dark", "theme.aria": "Dark mode",
    "ui.aria": "Display language",
    export: "Save as Markdown", "link.open": "Ctrl+click to open (⌘+click on a Mac)",
    "home.h": "Documents", "home.new": "New document", "home.q": "Search documents",
    "home.none": "No matches", "home.empty": "No documents yet",
    "home.trash": n => `Trash (${n})`, "home.trashNote": n => `Documents in the trash are deleted for good after ${n} days.`,
    "home.back": "All documents",
    "doc.title.aria": "Document name", "doc.untitled": "Untitled document",
    "doc.menu": n => `Actions for “${n}”`, "doc.trash": "Move to trash", "doc.trashAsk": "Really move to trash",
    "doc.open": "Open", "doc.openNew": "Open in new tab", "doc.rename": "Rename", "doc.copy": "Make a copy",
    "doc.copyOf": n => `Copy of ${n}`, "doc.copied": n => `Made a copy of “${n}”.`, "doc.download": "Download (Markdown)",
    "doc.updated": d => `edited ${d}`, "doc.tabs": n => `${n} ${n === 1 ? "tab" : "tabs"}`, "doc.lines": n => `${n} ${n === 1 ? "line" : "lines"}`,
    "doc.trashed": d => `deleted ${d}`, "doc.restore": "Restore", "doc.purge": "Delete forever", "doc.purgeAsk": "This cannot be undone. Delete",
    "doc.gone": "This document was moved to the trash.",
    "side.btn": "Tabs and headings", "side.tabs": "Tabs", "tab.add": "Add a tab", "tab.default": n => `Tab ${n}`,
    "tab.menu": n => `Actions for “${n}”`, "tab.rename": "Rename", "tab.up": "Move up", "tab.down": "Move down",
    "tab.delete": "Delete tab", "tab.deleteAsk": "Really delete (the history can bring it back)", "tab.deleted": n => `Deleted “${n}”. The version history can bring it back.`,
    "outline.aria": "Headings", "outline.empty": "Headings written with “# ” or “## ” are listed here",
    "outline.untitled": "(empty heading)", "outline.copy": "Copy a link to this heading", "outline.copied": "Copied a link to this heading. Paste it into the text; a click on it jumps here.", "outline.copyFailed": "Could not copy.",
    "hlink.open": "Click to go to the heading", "hlink.missing": "The heading this link points to was not found (deleted, or in another document).",
    "hlink.noCaret": "First put the caret on the line where the link should go.",
    "pick.title": "Link to a heading", "pick.ph": "Search headings", "pick.none": "No headings",
    "hist.open": "Version history", "hist.h": "Version history", "hist.close": "Close",
    "hist.saveNow": "Name the current version", "hist.labelPh": "Version name (e.g. Final, meeting 1)", "hist.save": "Save", "hist.saved": "Version saved.",
    "hist.empty": "No versions yet. One is saved automatically when editing pauses for 2 minutes.",
    "hist.note": "A version is saved whenever editing pauses for 2 minutes (and every 10 minutes during long edits), and before a tab is deleted or emptied and before a restore. Named versions are kept forever.",
    "hist.pick": "Pick a version from the list on the right to see it here.", "hist.loading": "Loading…",
    "hist.readonly": "View only", "hist.blankTab": "(This tab was empty)",
    "hist.restore": "Restore this version", "hist.restoreYes": "Restore",
    "hist.restoreAsk": "The whole document (every tab) goes back to this version. The current state is kept in the history, so this can be undone.",
    "hist.restored": d => `Restored the version from ${d}.`, "hist.name": "Name it", "hist.rename": "Rename",
    "hist.reason.manual": "saved by hand", "hist.reason.restore": "before a restore", "hist.reason.clear": "before emptying a tab",
    "hist.reason.tab_delete": "before deleting a tab", "hist.reason.trash": "before moving to trash",
    "hist.authors": n => `edited by ${n}`, "hist.showChanges": "Show changes", "hist.first": "The first version",
    "hist.noChange": "This tab did not change since the version before", "hist.diffSum": (a, c, d) => `Since the version before: ${a} added, ${c} changed, ${d} deleted`,
    "hist.deletedLine": "Deleted in this version", "hist.before": x => `Before: ${x}`, "hist.by": n => `Edited by ${n}`,
    "peer.title": (n, tb) => `${n} (viewing ${tb})`,
    "more.aria": "More settings and actions",
    "fmt.aria": "Formatting", "fmt.bold": "Bold (Ctrl+B)", "fmt.italic": "Italic (Ctrl+I)", "fmt.strike": "Strikethrough (Ctrl+Shift+X)", "fmt.code": "Code (Ctrl+`)",
    "fmt.link": "Link (Ctrl+K)", "fmt.color": c => `Text colour: ${c}`, "fmt.noColor": "No text colour", "fmt.mark": "Highlight (Ctrl+Shift+H)",
    "color.red": "red", "color.orange": "orange", "color.green": "green", "color.blue": "blue", "color.purple": "purple",
    "err.offline": "Not connected. Try again once it reconnects.", "err.call": "That did not work.",
    "err.too_many_docs": "The document limit has been reached.", "err.too_many_tabs": "The tab limit has been reached.",
    "err.last_tab": "The last tab cannot be deleted.", "err.not_found": "Not found.",
    "clear.yes": "Delete", "clear.no": "Cancel",
    "ed.aria": l => `Minutes in ${langName(l)}`,
    "st.src": l => `Original (${langName(l)})`,
    "st.busy": l => `Translating from ${langName(l)}`, "ph.busy": "Translating…",
    "st.fail": m => `Translation failed: ${m}`, "ph.fail": "Translation failed",
    "st.stale": "The original was edited; this translation is out of date", "st.waiting": "Waiting for translation", "ph.waiting": "Waiting for translation",
    "st.from": l => `Translated from ${langName(l)}`,
    "fail.rate_limited": "Too many requests. Wait a moment and retranslate",
    "fail.queue_full": "Too many lines waiting. Wait a moment and retranslate",
    "fail.too_long": n => `Too long to translate (up to ${n} characters)`,
    "fail.timeout": "The translation took too long",
    "fail.unavailable": "Cannot reach the translation server",
    "fail.invalid_output": "Could not read the translation",
    "fail.partial": "Some languages could not be translated",
    "fail.error": "Temporary error",
    "sum.lines": n => `<b>${n}</b> ${n === 1 ? "line" : "lines"}`, "sum.busy": n => `translating <b>${n}</b>`, "sum.waiting": n => `waiting <b>${n}</b>`,
    "sum.retry": "Retranslate all", "sum.unsent": n => `unsent <b>${n}</b>`,
    "err.quota_exceeded": "The line limit has been reached. Delete lines you no longer need.",
    "err.line_too_long": "This line is too long to save. Split it.",
    "err.rate_limited": "Too many translation requests. Wait a moment, then press “Retranslate all”.",
    "err.queue_full": "Too many lines are waiting. Wait a moment, then press “Retranslate all”.",
    "err.write": "Saving failed. Edit that line again.",
    "img.uploading": "Uploading the image…",
    "err.img_too_big": n => `The image is too large (${n} MB at most).`,
    "err.img_type": "Only PNG, JPEG, GIF and WebP images can be pasted.",
    "err.img_rate_limited": "Too many images pasted. Wait a moment.",
    "err.img_quota": "The storage limit for images has been reached.",
    "err.img_failed": "The image could not be uploaded.",
    "err.img_expired": "The login has expired, so the image was not uploaded. Reload the page.",
    "err.img_export": "An image could not be loaded, so nothing was saved.",
    "conn.expired": "Your login has expired. What you wrote is kept on this device and will be sent after you reload and log in.",
    "conn.expiredBtn": "Reload and log in",
    "conn.offline": "Lost the connection to the server. What you write is kept on this device and sent when it reconnects.",
    "conn.offlineBtn": "Reconnect now",
    "conn.reconnecting": "Reconnecting…",
    help: help({
      p: x => ` (${x})`, h1: "Writing", head: "Heading",
      ul: `List item. ${kbd("Enter")} continues the list; ${kbd("Enter")} on an empty item ends it. ${kbd("Tab")} / ${C("Shift", "Tab")} to indent`,
      ol: "Numbered list; numbers count up by themselves", quote: "Quotation",
      boldW: "bold", bold: "Bold", italW: "italic", ital: "Italic", strikeW: "struck", strike: "Strikethrough", codeW: "code", code: "Code", linkW: "text", link: "Link",
      markW: "highlighted", mark: "Highlight", colorW: "red text", color: "Text colour (red, orange, green, blue, purple). Also from the colour dots on the toolbar that appears over selected text",
      h2: "Shortcuts",
      kFmt: "Make the selection bold, italic, struck through or code. Press again to undo it. With nothing selected, the caret goes between the markers",
      click: "click", kOpen: "On a link: open it in a new tab (⌘+click on a Mac)",
      kImg: "Paste an image (a screenshot, for example; PNG, JPEG, GIF or WebP, up to 5 MB each). The image takes a line of its own, is not translated, and shows in every language. To remove one, click it and press Backspace",
      kLink: "Make a link. If the selection is a URL, it becomes <code>[](URL)</code> with the caret where the text goes",
      kEnter: "Split the line (commits it). Lists, numbers and quotes continue on the next line",
      kHLink: "Insert a link to a heading (pick one from any tab). One click on the link jumps to the heading. The link button in the heading list on the left copies a link to that heading",
      note3: "The panel on the left lists the document's tabs and the headings of the open tab. Click a heading to go there.",
      kTab: "Indent / outdent a list item", kBsWhere: " (right after a marker)", kBs: "Outdent, or remove the line marker",
      note1: `On a Mac, ${kbd("⌘")} works instead of ${kbd("Ctrl")}. Formatting markers are kept in the translations. Lines without the caret hide the markers and show only the formatting. Undo (${C("Ctrl", "Z")}) is not supported.`,
      note2: "Whatever language page you write on, that line becomes the original and is translated into the other two. Line markers are shared by all languages. A line is committed when the caret moves to another line, or after the pause set above.",
      lBusy: "Translating", lWait: "Waiting / out of date", lFail: "Failed", lSrc: "In the three-language view, the original line is tinted.",
    }),
  },

  zh: {
    title: "三语会议纪要",
    connecting: "正在连接…",
    "tabs.aria": "显示的语言",
    "tabs.all": "三语并列",
    "idle.label": "停止输入后确定",
    "idle.3000": "3秒后", "idle.5000": "5秒后", "idle.10000": "10秒后", "idle.0": "不自动",
    "theme.label": "深色", "theme.aria": "深色模式",
    "ui.aria": "界面语言",
    export: "保存为 Markdown", "link.open": "Ctrl+单击打开（Mac 上为 ⌘+单击）",
    "home.h": "文档", "home.new": "新建文档", "home.q": "搜索文档",
    "home.none": "没有找到", "home.empty": "还没有文档",
    "home.trash": n => `回收站（${n}）`, "home.trashNote": n => `回收站中的文档将在 ${n} 天后被永久删除。`,
    "home.back": "文档列表",
    "doc.title.aria": "文档名称", "doc.untitled": "无标题文档",
    "doc.menu": n => `“${n}”的操作`, "doc.trash": "移到回收站", "doc.trashAsk": "确定移到回收站",
    "doc.open": "打开", "doc.openNew": "在新标签页中打开", "doc.rename": "重命名", "doc.copy": "创建副本",
    "doc.copyOf": n => `${n} 的副本`, "doc.copied": n => `已创建“${n}”的副本。`, "doc.download": "下载（Markdown）",
    "doc.updated": d => `更新于 ${d}`, "doc.tabs": n => `${n} 个标签页`, "doc.lines": n => `${n} 行`,
    "doc.trashed": d => `删除于 ${d}`, "doc.restore": "恢复", "doc.purge": "永久删除", "doc.purgeAsk": "无法恢复。确定删除",
    "doc.gone": "此文档已被移到回收站。",
    "side.btn": "标签页和标题", "side.tabs": "标签页", "tab.add": "添加标签页", "tab.default": n => `标签页 ${n}`,
    "tab.menu": n => `“${n}”的操作`, "tab.rename": "重命名", "tab.up": "上移", "tab.down": "下移",
    "tab.delete": "删除标签页", "tab.deleteAsk": "确定删除（可从历史恢复）", "tab.deleted": n => `已删除“${n}”。可从版本历史恢复。`,
    "outline.aria": "标题", "outline.empty": "用“# ”“## ”写的标题会列在这里",
    "outline.untitled": "（空标题）", "outline.copy": "复制指向此标题的链接", "outline.copied": "已复制指向此标题的链接。粘贴到正文中，单击即可跳到这里。", "outline.copyFailed": "无法复制。",
    "hlink.open": "单击跳到该标题", "hlink.missing": "找不到链接指向的标题（已删除，或在其他文档中）。",
    "hlink.noCaret": "请先把光标放在要插入链接的行上。",
    "pick.title": "指向标题的链接", "pick.ph": "搜索标题", "pick.none": "没有标题",
    "hist.open": "版本历史", "hist.h": "版本历史", "hist.close": "关闭",
    "hist.saveNow": "为当前版本命名并保存", "hist.labelPh": "版本名称（例：第1次 定稿）", "hist.save": "保存", "hist.saved": "已保存版本。",
    "hist.empty": "还没有版本。停止编辑 2 分钟后会自动保存。",
    "hist.note": "每当停止编辑 2 分钟（持续编辑时每 10 分钟）自动保存一个版本。删除或清空标签页、恢复之前的状态也会保留。命名的版本会一直保留。",
    "hist.pick": "从右侧列表选择一个版本，会显示在这里。", "hist.loading": "正在加载…",
    "hist.readonly": "仅查看", "hist.blankTab": "（此标签页当时为空）",
    "hist.restore": "恢复此版本", "hist.restoreYes": "恢复",
    "hist.restoreAsk": "整个文档（所有标签页）将回到此版本。当前状态也会保留在历史中，可以再改回来。",
    "hist.restored": d => `已恢复 ${d} 的版本。`, "hist.name": "命名", "hist.rename": "重命名",
    "hist.reason.manual": "手动保存", "hist.reason.restore": "恢复之前", "hist.reason.clear": "清空标签页之前",
    "hist.reason.tab_delete": "删除标签页之前", "hist.reason.trash": "移到回收站之前",
    "hist.authors": n => `编辑：${n}`, "hist.showChanges": "显示更改", "hist.first": "这是第一个版本",
    "hist.noChange": "此标签页与上一版本相同", "hist.diffSum": (a, c, d) => `与上一版本相比：新增 ${a}・修改 ${c}・删除 ${d} 行`,
    "hist.deletedLine": "在此版本中删除的行", "hist.before": x => `修改前：${x}`, "hist.by": n => `${n} 编辑`,
    "peer.title": (n, tb) => `${n}（正在查看 ${tb}）`,
    "more.aria": "更多设置和操作",
    "fmt.aria": "格式", "fmt.bold": "粗体（Ctrl+B）", "fmt.italic": "斜体（Ctrl+I）", "fmt.strike": "删除线（Ctrl+Shift+X）", "fmt.code": "代码（Ctrl+`）",
    "fmt.link": "链接（Ctrl+K）", "fmt.color": c => `文字颜色：${c}`, "fmt.noColor": "取消文字颜色", "fmt.mark": "荧光笔（Ctrl+Shift+H）",
    "color.red": "红", "color.orange": "橙", "color.green": "绿", "color.blue": "蓝", "color.purple": "紫",
    "err.offline": "未连接。请在重新连接后再试。", "err.call": "操作失败。",
    "err.too_many_docs": "已达到文档数量上限。", "err.too_many_tabs": "已达到标签页数量上限。",
    "err.last_tab": "不能删除最后一个标签页。", "err.not_found": "没有找到。",
    "clear.yes": "删除", "clear.no": "取消",
    "ed.aria": l => `${langName(l)}会议纪要`,
    "st.src": l => `原文（${langName(l)}）`,
    "st.busy": l => `正在从${langName(l)}翻译`, "ph.busy": "翻译中…",
    "st.fail": m => `翻译失败：${m}`, "ph.fail": "翻译失败",
    "st.stale": "原文已修改，此译文为旧版本", "st.waiting": "等待翻译", "ph.waiting": "等待翻译",
    "st.from": l => `译自${langName(l)}`,
    "fail.rate_limited": "请求过多。请稍候再重新翻译",
    "fail.queue_full": "等待翻译的行过多。请稍候再重新翻译",
    "fail.too_long": n => `过长，不予翻译（最多 ${n} 个字符）`,
    "fail.timeout": "翻译耗时过长",
    "fail.unavailable": "无法连接翻译服务器",
    "fail.invalid_output": "无法读取翻译结果",
    "fail.partial": "部分语言未能翻译",
    "fail.error": "临时错误",
    "sum.lines": n => `<b>${n}</b> 行`, "sum.busy": n => `翻译中 <b>${n}</b>`, "sum.waiting": n => `等待翻译 <b>${n}</b>`,
    "sum.retry": "全部重新翻译", "sum.unsent": n => `未发送 <b>${n}</b>`,
    "err.quota_exceeded": "已达到可保存的行数上限。请删除不需要的行。",
    "err.line_too_long": "此行过长，无法保存。请分成几行。",
    "err.rate_limited": "翻译请求过多。请稍候，然后点击“全部重新翻译”。",
    "err.queue_full": "等待翻译的行过多。请稍候，然后点击“全部重新翻译”。",
    "err.write": "保存失败。请重新编辑该行。",
    "img.uploading": "正在上传图片…",
    "err.img_too_big": n => `图片过大（每张最大 ${n}MB）。`,
    "err.img_type": "只能粘贴 PNG、JPEG、GIF 和 WebP 图片。",
    "err.img_rate_limited": "粘贴的图片过多。请稍候。",
    "err.img_quota": "图片存储空间已达上限。",
    "err.img_failed": "无法上传图片。",
    "err.img_expired": "登录已过期，图片未上传。请重新加载页面。",
    "err.img_export": "无法读取图片，因此未能保存。",
    "conn.expired": "登录已过期。所写内容保留在本设备上，重新加载并登录后会发送。",
    "conn.expiredBtn": "重新加载并登录",
    "conn.offline": "与服务器的连接已断开。所写内容保留在本设备上，重新连接后会发送。",
    "conn.offlineBtn": "立即重新连接",
    "conn.reconnecting": "正在重新连接…",
    help: help({
      p: x => `（${x}）`, h1: "写法", head: "标题",
      ul: `列表。按 ${kbd("Enter")} 继续下一项，在空项上按 ${kbd("Enter")} 结束列表。${kbd("Tab")} / ${C("Shift", "Tab")} 缩进`,
      ol: "编号列表，编号自动递增", quote: "引用",
      boldW: "粗体", bold: "粗体", italW: "斜体", ital: "斜体", strikeW: "删除", strike: "删除线", codeW: "代码", code: "代码", linkW: "文字", link: "链接",
      markW: "突出显示", mark: "荧光笔", colorW: "红色文字", color: "文字颜色（red・orange・green・blue・purple）。也可以用选中文字时出现的工具栏上的颜色圆点设置",
      h2: "快捷键",
      kFmt: "将所选文字设为粗体、斜体、删除线或代码。再按一次取消。未选择文字时，光标放在标记之间",
      click: "单击", kOpen: "在链接上：在新标签页中打开（Mac 上为 ⌘+单击）",
      kImg: "粘贴图片（如截图；PNG、JPEG、GIF 或 WebP，每张最大 5MB）。图片单独占一行，不翻译，所有语言显示同一张图片。要删除时，单击图片后按 Backspace",
      kLink: "设为链接。所选文字是 URL 时，变为 <code>[](URL)</code>，光标放在填写文字的位置",
      kEnter: "分行（确定该行）。列表、编号和引用会延续到下一行",
      kHLink: "插入指向标题的链接（可从所有标签页的标题中选择）。单击链接即可跳到该标题。左侧标题列表中的链接按钮可复制指向该标题的链接",
      note3: "左侧栏显示文档的标签页，以及当前标签页的标题列表。单击标题即可跳到那里。",
      kTab: "列表的缩进 / 取消缩进", kBsWhere: "（紧接标记之后）", kBs: "取消缩进，或去掉行首标记",
      note1: `在 Mac 上也可以用 ${kbd("⌘")} 代替 ${kbd("Ctrl")}。格式标记会保留在译文中。没有光标的行会隐藏标记，只显示格式。不支持撤销（${C("Ctrl", "Z")}）。`,
      note2: "无论在哪种语言的页面书写，该行都成为原文，并翻译成另外两种语言。行首标记在所有语言中共用。光标移到其他行时，或停止输入达到设定的秒数后确定。",
      lBusy: "翻译中", lWait: "等待翻译・译文过旧", lFail: "翻译失败", lSrc: "在三语并列中，原文所在的行带有颜色。",
    }),
  },
};

export function t(key, ...args) {
  const v = T[cur][key] ?? T.ja[key];
  return typeof v === "function" ? v(...args) : (v ?? key);
}

/* static parts of index.html: data-i18n (text), data-i18n-html, data-i18n-aria */
export function applyStatic(root = document) {
  document.documentElement.lang = cur === "zh" ? "zh-Hans" : cur;
  document.title = t("title");
  for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll("[data-i18n-html]")) el.innerHTML = t(el.dataset.i18nHtml);
  for (const el of root.querySelectorAll("[data-i18n-aria]")) el.setAttribute("aria-label", t(el.dataset.i18nAria));
  for (const el of root.querySelectorAll("[data-i18n-title]")) el.title = t(el.dataset.i18nTitle);
  for (const el of root.querySelectorAll("[data-i18n-ph]")) el.placeholder = t(el.dataset.i18nPh);
}
