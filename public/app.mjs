import { LANGS, ALL, parse, continuation, norm, textOf, verOf, lineOf, needsTranslation, imageOf, imageBody } from "./line.mjs";
import { zip } from "./zip.mjs";
import { connect } from "./sync.mjs";
import { parseInline, toggleWrap, insertLink, linkUrlAt, headingTarget, headingLink, plainInline, setColor, COLORS, openableUrl } from "./inline.mjs";
import { t, uiLang, setUiLang, applyStatic } from "./i18n.mjs";
import { h } from "./dom.mjs";

let sync = null;
let blocks = [];               // [{id, d}] of the open tab, sorted by order
let blocksById = new Map();
let loaded = false, composing = false;
let status = new Map();        // id -> {busy: ver|null, fail: {ver, msg}|null}, from the server
let limits = { maxLineChars: 500, maxImageBytes: 5 * 1024 * 1024 };
let builtFor = "";
let idleTimer = 0;

/* documents and tabs */
let docs = [];                 // live documents with their tabs, from the server
let mode = "home";             // "home" (the document list) | "doc"
let curTab = null, curDoc = null;   // what the server last sent a snapshot of
let wantTab = null;            // what this page asked for ("" = whatever the server picks)
let pendingJump = null;        // a heading to scroll to once its tab has loaded
let focusTitle = false;        // a new document: put the caret in its title

/* ---------- settings (per viewer) ---------- */
const settings = { idle: 5000, view: "ja", side: true, changes: true };
try { Object.assign(settings, JSON.parse(localStorage.getItem("sangengo:settings") || "{}")); } catch {}
const $idle = document.getElementById("opt-idle");
$idle.value = String(settings.idle);
function saveSettings() { try { localStorage.setItem("sangengo:settings", JSON.stringify(settings)); } catch {} }
$idle.onchange = () => { settings.idle = Number($idle.value); saveSettings(); };

const LAST_KEY = "sangengo:last";      // {tab, byDoc: {doc: tab}}: where each document was left
let last = { tab: null, byDoc: {} };
try { Object.assign(last, JSON.parse(localStorage.getItem(LAST_KEY) || "{}")); } catch {}
function remember(doc, tab) { last.tab = tab; last.byDoc[doc] = tab; try { localStorage.setItem(LAST_KEY, JSON.stringify(last)); } catch {} }

/* ---------- routing ----------
   #/            the document list (also with no hash)
   #/<tab>/<view> a tab of a document, in one language or all three
   #ja #en #zh #all  (links from before documents) the last tab this browser had open        */
const VIEWS = ["ja", "en", "zh", "all"];
function route() {
  const s = location.hash.slice(1);
  if (VIEWS.includes(s)) return { home: false, tab: last.tab || "", view: s };
  const m = s.match(/^\/([a-z0-9]{6,40})(?:\/(ja|en|zh|all))?$/);
  if (m) return { home: false, tab: m[1], view: m[2] || settings.view };
  return { home: true, tab: null, view: settings.view };
}
function currentView() { return route().view; }
function columns() { const v = currentView(); return v === "all" ? ALL : [v]; }
const tabHref = (tab, view = currentView()) => `#/${tab}/${view}`;
function goTab(tab) { if (location.hash !== tabHref(tab)) location.hash = tabHref(tab); }
function goHome() { if (location.hash !== "#/") location.hash = "#/"; }

function resetTab() {
  loaded = false; blocks = []; blocksById = new Map(); status = new Map(); builtFor = "";
}
/* commit whatever is being typed before the lines on screen are replaced */
function leaveEditors() { for (const ed of editors()) setActive(ed, null); }

function applyRoute() {
  const r = route();
  if (VIEWS.includes(location.hash.slice(1)) && r.tab) history.replaceState(null, "", tabHref(r.tab, r.view));
  if (VIEWS.includes(r.view) && r.view !== settings.view) { settings.view = r.view; saveSettings(); }
  if (r.home) {
    if (mode !== "home") {
      leaveEditors();
      mode = "home"; wantTab = null; curTab = curDoc = null; peers = []; renderPeers();
      closeHistory(false);
      resetTab();
      sync?.open("home");
      loadTrash();
    }
  } else {
    if (mode !== "doc" || (r.tab && r.tab !== wantTab && r.tab !== curTab) || (!r.tab && !wantTab && !curTab)) {
      leaveEditors();
      const sameDoc = r.tab && docs.some(d => d.id === curDoc && d.tabs.some(x => x.id === r.tab));
      if (!sameDoc) closeHistory(false);
      mode = "doc"; wantTab = r.tab;
      resetTab();
      sync?.open(r.tab || "");
    }
  }
  renderAll();
}
window.addEventListener("hashchange", applyRoute);
window.addEventListener("resize", () => syncHeights());

/* ---------- notices ---------- */
const notices = new Map();
function notice(key, text, kind = "", action = null) {
  if (text) notices.set(key, { text, kind, action }); else notices.delete(key);
  document.getElementById("notices").replaceChildren(...[...notices.values()].map(n => {
    const el = document.createElement("div");
    el.className = "notice " + n.kind; el.textContent = n.text;
    if (n.action) {
      const b = document.createElement("button");
      b.className = "btn small"; b.type = "button"; b.textContent = n.action.label; b.onclick = n.action.fn;
      el.append(b);
    }
    return el;
  }));
}
const noticeAction = (key, text, kind, label, fn) => notice(key, text, kind, { label, fn });
const flashNotice = (key, text, kind = "", ms = 6000) => { notice(key, text, kind); setTimeout(() => notice(key, null), ms); };

/* ---------- helpers ---------- */
const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const editors = () => [...document.querySelectorAll("#sheets .ed")];
const dirty = div => norm(div.textContent) !== (div._base ?? "");

/* ---------- blocks (one div per line) ---------- */
function makeBlock(id) {
  const div = document.createElement("div");
  div.className = "blk";
  div.dataset.id = id;
  div._base = "";
  return div;
}
function renderBlock(div, text) {
  const p = parse(text);
  div.replaceChildren();
  if (p.pre) {
    const s = document.createElement("span");
    s.className = "mk" + (p.kind === "ol" ? " keep" : "");
    s.textContent = p.pre;
    div.append(s);
  }
  const img = imageOf(p.body);
  if (img) div.append(...imageNodes(img, p.body));
  else if (p.body) div.append(...inlineNodes(p.body));
  if (!text) div.append(document.createElement("br"));
  div.classList.toggle("has-img", !!img);
  classify(div, p);
}
/* body -> text nodes and inline elements; the markers stay in the text (dimmed, hidden off the active line) */
const INLINE_TAG = { strong: "strong", em: "em", del: "del", code: "code", link: "span", mark: "mark", color: "span" };
/* the text inside a format is formatted too (**[赤]{.red}** is bold and red), except inside code */
function inlineNodes(body, depth = 0) {
  return parseInline(body).map(tok => {
    if (tok.type === "text") return document.createTextNode(tok.text);
    const el = document.createElement(INLINE_TAG[tok.type]);
    el.className = "il il-" + tok.type + (tok.color ? " c-" + tok.color : "");
    const target = tok.type === "link" ? headingTarget(tok.close.slice(2, -1)) : null;
    if (target) { el.classList.add("il-hlink"); el.dataset.target = target; el.title = t("hlink.open"); }
    else if (tok.type === "link") el.title = t("link.open");
    const mark = t => { const m = document.createElement("span"); m.className = "im"; m.textContent = t; return m; };
    const inner = tok.type === "code" || depth > 2 ? [document.createTextNode(tok.inner)] : inlineNodes(tok.inner, depth + 1);
    el.append(mark(tok.open), ...inner, mark(tok.close));
    return el;
  });
}
/* colours in an exported file (the page itself uses theme-aware CSS colours) */
const COLOR_HEX = { red: "#d93025", orange: "#e8710a", green: "#188038", blue: "#1a73e8", purple: "#9334e6" };

/* an image line: its Markdown text (shown only while the line is active, so it can be deleted) and the image */
function imageNodes(name, body) {
  const src = document.createElement("span");
  src.className = "imsrc"; src.textContent = body;
  const im = document.createElement("img");
  im.className = "pimg"; im.alt = ""; im.draggable = false; im.contentEditable = "false";
  im.addEventListener("load", () => { syncHeights(); caretsSoon(); }, { once: true });
  im.src = "img/" + name;
  return [src, im];
}

function classify(div, p = parse(norm(div.textContent))) {
  for (const c of [...div.classList]) if (c.startsWith("k-") || /^l\d$/.test(c)) div.classList.remove(c);
  div.classList.add("k-" + p.kind, "l" + Math.min(2, p.lvl));
  div.style.setProperty("--lvl", p.lvl);
}

/* ---------- caret (read straight from the Selection API) ---------- */
function blockOfNode(ed, node) {
  if (!node || !ed.contains(node)) return null;
  if (node === ed) return null;
  let el = node.nodeType === 1 ? node : node.parentNode;
  while (el && el.parentNode !== ed) el = el.parentNode;
  return el && el.nodeType === 1 ? el : null;
}
function caretInfo(ed) {
  const s = getSelection();
  if (!s.rangeCount) return null;
  const r = s.getRangeAt(0);
  let div = blockOfNode(ed, r.startContainer);
  if (!div && r.startContainer === ed) div = ed.children[Math.min(r.startOffset, ed.children.length - 1)] || null;
  if (!div) return null;
  const pre = document.createRange();
  pre.selectNodeContents(div);
  try { pre.setEnd(r.startContainer, r.startOffset); } catch { return { div, off: 0, r }; }
  return { div, off: norm(pre.toString()).length, r };
}
function placeCaret(div, n) {
  const s = getSelection();
  const w = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
  let t, left = n;
  while ((t = w.nextNode())) {
    if (left <= t.length) { s.collapse(t, left); setActive(div.parentNode, div); return; }
    left -= t.length;
  }
  const last = div.lastChild;
  s.collapse(div, last && last.nodeName === "BR" ? div.childNodes.length - 1 : div.childNodes.length);
  setActive(div.parentNode, div);
}
/* text offset -> [node, offset] inside a block (same walk as placeCaret) */
function pointAt(div, n) {
  const w = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
  let t, left = n;
  while ((t = w.nextNode())) { if (left <= t.length) return [t, left]; left -= t.length; }
  return [div, div.childNodes.length];
}
function placeSelection(div, a, b) {
  const s = getSelection();
  const [na, oa] = pointAt(div, a), [nb, ob] = pointAt(div, b);
  s.setBaseAndExtent(na, oa, nb, ob);
  setActive(div.parentNode, div);
}
/* selection as offsets inside one block, or null when it spans blocks */
function selectionInfo(ed) {
  const s = getSelection();
  if (!s.rangeCount) return null;
  const r = s.getRangeAt(0);
  const div = blockOfNode(ed, r.startContainer);
  if (!div || blockOfNode(ed, r.endContainer) !== div) return null;
  const off = (node, o) => { const x = document.createRange(); x.selectNodeContents(div); x.setEnd(node, o); return norm(x.toString()).length; };
  return { div, a: off(r.startContainer, r.startOffset), b: off(r.endContainer, r.endOffset) };
}

/* Ctrl/Cmd + B, I, Shift+X, `, K (the portfolio editor's keys, same as Obsidian) */
const FORMAT_KEYS = { b: "**", i: "*", x: "~~", "`": "`", k: "link", h: "==" };
const SHIFT_KEYS = new Set(["x", "h"]);
function onFormatKey(ed, e) {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.isComposing) return false;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const what = FORMAT_KEYS[k];
  if (!what || SHIFT_KEYS.has(k) !== e.shiftKey && k !== "`") return false;
  e.preventDefault();
  applyFormat(ed, what);
  return true;
}
/* what: a wrapper ("**", "*", "~~", "`", "=="), "link", or {color: name | null} */
function applyFormat(ed, what) {
  const c = selectionInfo(ed);
  if (!c) return;
  const text = norm(c.div.textContent);
  const pre = parse(text).pre.length;
  const a = Math.max(pre, c.a), b = Math.max(a, c.b);          // never wrap the line marker
  const r = what === "link" ? insertLink(text, a, b) : typeof what === "object" ? setColor(text, a, b, what.color) : toggleWrap(text, a, b, what);
  if (r.text === text) return;
  renderBlock(c.div, r.text);
  placeSelection(c.div, r.a, r.b);
  changed(ed);
}

/* Ctrl+click (⌘+click on a Mac) on a [text](url) link opens it in a new tab.
   The link is found from the text and the click position, so it also works on the line being
   edited (not rendered yet). Only http, https and mailto are opened; example.com means https. */
function onLinkClick(ed, e) {
  if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return;
  const c = caretInfo(ed);
  if (!c) return;
  const raw = linkUrlAt(norm(c.div.textContent), c.off) || "";
  const target = headingTarget(raw);
  if (target) { e.preventDefault(); jumpTo(target); return; }
  const url = openableUrl(raw);
  if (!url) return;
  e.preventDefault();
  window.open(url, "_blank", "noopener,noreferrer");
}

function setText(div, text, caretAt) {
  renderBlock(div, text);
  if (caretAt != null) placeCaret(div, Math.max(0, Math.min(caretAt, text.length)));
}

/* the line holding the caret is "active": its markers show, and leaving it commits it */
function setActive(ed, div) {
  if (!ed || ed._active === div) return;
  const old = ed._active;
  ed._active = div;
  if (old) old.classList.remove("active");
  if (div) div.classList.add("active");
  clearTimeout(idleTimer);
  if (old && old.isConnected) {
    if (dirty(old)) commit(ed, old);
    renderBlock(old, norm(old.textContent));
    applyStatus(ed, old);
  }
}
document.addEventListener("selectionchange", () => {
  if (composing) return;
  const s = getSelection();
  const node = s.anchorNode;
  for (const ed of editors()) {
    let div = null;
    if (node && ed.contains(node)) {
      div = node === ed ? (ed.children[Math.min(s.anchorOffset, ed.children.length - 1)] || null) : blockOfNode(ed, node);
    }
    setActive(ed, div);
  }
});

/* ---------- editor ---------- */
function makeEditor(lang) {
  const ed = document.createElement("div");
  ed.className = "ed";
  ed.lang = LANGS[lang].tag;
  ed.dataset.lang = lang;
  ed.dataset.tab = curTab || "";
  ed.spellcheck = false;
  ed.setAttribute("role", "textbox");
  ed.setAttribute("aria-multiline", "true");
  ed.setAttribute("aria-label", t("ed.aria", lang));
  ed._known = new Set();
  ed._active = null;
  const first = makeBlock(rid());
  renderBlock(first, "");
  ed.append(first);

  ed.addEventListener("beforeinput", e => {
    const t = e.inputType;
    if (t === "historyUndo" || t === "historyRedo" || t === "insertFromDrop") { e.preventDefault(); return; }
    if (t.startsWith("format")) { e.preventDefault(); return; }          // browser rich-text formatting: lines are plain Markdown text
    if (t === "insertParagraph" || t === "insertLineBreak") { e.preventDefault(); onEnter(ed); return; }
    if (t === "insertFromPaste") {
      const txt = e.dataTransfer ? e.dataTransfer.getData("text/plain") : "";
      e.preventDefault(); pasteText(ed, txt); return;
    }
    if (t === "deleteContentBackward" && onBackspace(ed)) { e.preventDefault(); return; }
    if ((t === "deleteContentBackward" || t === "deleteContentForward") && onDeleteImage(ed)) e.preventDefault();
  });
  ed.addEventListener("paste", e => onPaste(ed, e));      // images; text goes through beforeinput
  ed.addEventListener("input", () => changed(ed));
  ed.addEventListener("compositionstart", () => { composing = true; clearTimeout(idleTimer); });
  ed.addEventListener("compositionend", () => { composing = false; changed(ed); });
  ed.addEventListener("keydown", e => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && !e.isComposing && e.key.toLowerCase() === "k") { e.preventDefault(); openPicker(ed); return; }
    if (onFormatKey(ed, e)) return;
    if (e.key === "Tab" && !e.isComposing) onTab(ed, e);
  });
  ed.addEventListener("click", e => onLinkClick(ed, e));
  ed.addEventListener("mousedown", e => {
    // one click on a heading link (on a line not being edited) jumps to the heading
    const hl = e.target.closest && e.target.closest(".il-hlink");
    if (hl && e.button === 0 && !e.shiftKey && !hl.closest(".blk.active") && ed.contains(hl)) {
      e.preventDefault();
      jumpTo(hl.dataset.target);
      return;
    }
    // a click on an image puts the caret on its line
    const im = e.target.closest && e.target.closest("img.pimg");
    if (!im || e.button !== 0 || !ed.contains(im)) return;
    e.preventDefault();
    const div = im.parentNode;
    if (document.activeElement !== ed) ed.focus({ preventScroll: true });
    placeCaret(div, norm(div.textContent).length);
  });
  ed.addEventListener("focusout", () => setActive(ed, null));
  return ed;
}

function onEnter(ed) {
  if (!getSelection().isCollapsed) document.execCommand("delete");
  const c = caretInfo(ed);
  if (!c) return;
  const { div, off } = c;
  const text = norm(div.textContent);
  const p = parse(text);
  // empty list item / quote: step out (outdent first, then drop the marker)
  if (p.pre && !p.body.trim() && (p.kind === "ul" || p.kind === "ol" || p.kind === "quote")) {
    const next = p.lvl > 0 ? text.slice(2) : "";
    setText(div, next, next.length);
    changed(ed);
    return;
  }
  // caret before the text: open a blank line above, the line keeps its id
  if (off <= p.pre.length && text.length) {
    const nd = makeBlock(rid());
    renderBlock(nd, "");
    div.before(nd);
    changed(ed);
    return;
  }
  const before = text.slice(0, off), after = text.slice(off);
  const cont = continuation(p);
  setText(div, before);
  const nd = makeBlock(rid());
  renderBlock(nd, cont + after);
  div.after(nd);
  placeCaret(nd, cont.length);
  changed(ed);
}

function onBackspace(ed) {
  if (!getSelection().isCollapsed) return false;
  const c = caretInfo(ed);
  if (!c) return false;
  const text = norm(c.div.textContent);
  const p = parse(text);
  if (!p.pre || c.off !== p.pre.length) return false;
  // caret right after a marker: outdent, or turn the line back into plain text
  const next = (p.lvl > 0 && (p.kind === "ul" || p.kind === "ol")) ? text.slice(2) : p.body;
  setText(c.div, next, c.off - (text.length - next.length));
  changed(ed);
  return true;
}

/* Backspace / Delete on an image line removes the image (the whole line), not one character of its text */
function onDeleteImage(ed) {
  const c = selectionInfo(ed);
  if (!c || !imageOf(parse(norm(c.div.textContent)).body)) return false;
  setText(c.div, "", 0);
  changed(ed);
  return true;
}

function onTab(ed, e) {
  const c = caretInfo(ed);
  if (!c) return;
  const text = norm(c.div.textContent);
  const p = parse(text);
  if (p.kind !== "ul" && p.kind !== "ol") return;
  e.preventDefault();
  if (e.shiftKey) { if (text.startsWith("  ")) setText(c.div, text.slice(2), c.off - 2); }
  else if (p.lvl < 6) setText(c.div, "  " + text, c.off + 2);
  changed(ed);
}

function pasteText(ed, raw) {
  const txt = (raw || "").replace(/\r\n?/g, "\n");
  if (!txt) return;
  const lines = txt.split("\n");
  if (lines.length === 1) { document.execCommand("insertText", false, lines[0]); return; }
  if (!getSelection().isCollapsed) document.execCommand("delete");
  const c = caretInfo(ed);
  if (!c) return;
  const text = norm(c.div.textContent);
  const before = text.slice(0, c.off), after = text.slice(c.off);
  setText(c.div, before + lines[0]);
  let last = c.div;
  for (let i = 1; i < lines.length; i++) {
    const nd = makeBlock(rid());
    renderBlock(nd, i === lines.length - 1 ? lines[i] + after : lines[i]);
    last.after(nd);
    last = nd;
  }
  placeCaret(last, lines[lines.length - 1].length);
  changed(ed);
}

/* Pasted images: uploaded to the server, then each becomes a line of its own ( ![](img/<name>) ).
   When the clipboard also has plain text (cells copied from a spreadsheet carry a picture too),
   the text wins. */
function onPaste(ed, e) {
  const dt = e.clipboardData;
  if (!dt || dt.getData("text/plain")) return;
  const files = [...dt.files].filter(f => f.type.startsWith("image/"));
  if (!files.length) return;
  e.preventDefault();
  const c = caretInfo(ed);
  if (c) pasteImages(ed, c.div, files);
}
async function uploadImage(file) {
  if (file.size > limits.maxImageBytes) return { code: "img_too_big" };
  try {
    const r = await fetch("/api/img", { method: "POST", body: file, headers: { "content-type": file.type || "application/octet-stream" },
      credentials: "same-origin", redirect: "manual", cache: "no-store" });
    if (r.type === "opaqueredirect" || r.status === 401) return { code: "img_expired" };
    const j = await r.json().catch(() => ({}));
    return r.ok && j.name ? { name: j.name } : { code: j.code || "img_failed" };
  } catch { return { code: "img_failed" }; }
}
async function pasteImages(ed, at, files) {
  notice("img", t("img.uploading"));
  const names = [];
  let err = null;
  for (const f of files) {
    const r = await uploadImage(f);
    if (r.name) names.push(r.name); else err = err || r.code;
  }
  notice("img", null);
  if (err) {
    notice("imgerr", err === "img_too_big" ? t("err.img_too_big", Math.round(limits.maxImageBytes / 1048576)) : t("err." + err), "err");
    setTimeout(() => notice("imgerr", null), 8000);
  }
  if (!names.length || !ed.isConnected) return;
  // an empty line keeps the caret below the images; after a line with text, the images follow it
  const slot = at.isConnected ? at : ed.lastElementChild;
  const empty = !norm(slot.textContent).trim();
  let ref = slot;
  for (const n of names) {
    const d = makeBlock(rid());
    renderBlock(d, imageBody(n));
    if (empty) slot.before(d); else { ref.after(d); ref = d; }
  }
  changed(ed);
}

/* keep the editor as a flat list of line divs with unique ids; report deleted lines */
function reconcile(ed) {
  const s = getSelection();
  const an = s.anchorNode, ao = s.anchorOffset, fn = s.focusNode, fo = s.focusOffset;
  let stray = [];
  const wrap = before => {
    if (!stray.length) return;
    const d = makeBlock(rid());
    ed.insertBefore(d, before);
    stray.forEach(n => d.append(n));
    stray = [];
  };
  for (const n of [...ed.childNodes]) {
    if (n.nodeType === 1 && n.nodeName === "DIV") {
      wrap(n);
      n.classList.add("blk");
      if (n.querySelector("div,p,li,ul,ol,h1,h2,h3,blockquote")) renderBlock(n, norm(n.textContent));
    } else stray.push(n);
  }
  wrap(null);
  if (an && an.isConnected) {            // keep a selection, not just the caret (Ctrl+B twice must unwrap)
    try { if (fn && fn.isConnected) s.setBaseAndExtent(an, ao, fn, fo); else s.collapse(an, ao); } catch {}
  }

  const seen = new Set();
  for (const d of ed.children) {
    let id = d.dataset.id;
    if (!id || seen.has(id)) { d.dataset.id = id = rid(); d._base = ""; }
    if (d._base === undefined) d._base = "";
    seen.add(id);
  }
  for (const id of [...ed._known]) {
    if (seen.has(id)) continue;
    ed._known.delete(id);
    if (blocksById.has(id)) sync.del(id);
  }
  if (!ed.children.length) {
    const d = makeBlock(rid());
    renderBlock(d, "");
    ed.append(d);
    placeCaret(d, 0);
  }
}

function changed(ed) {
  if (composing) return;
  reconcile(ed);
  const c = caretInfo(ed);
  setActive(ed, c ? c.div : null);
  if (ed._active) classify(ed._active);
  // lines the caret already left (split, paste) are committed right away
  for (const d of ed.children) {
    if (d !== ed._active && dirty(d)) { commit(ed, d); renderBlock(d, norm(d.textContent)); }
  }
  for (const d of ed.children) applyStatus(ed, d);
  clearTimeout(idleTimer);
  const a = ed._active;
  if (a && settings.idle > 0) {
    idleTimer = setTimeout(() => { if (!composing && ed._active === a && a.isConnected && dirty(a)) commit(ed, a); }, settings.idle);
  }
  syncHeights();
  outlineSoon();
  caretsSoon();
}

/* ---------- commit one line ---------- */
function orderFor(div) {
  let prevO = null, nextO = null;
  for (let p = div.previousElementSibling; p; p = p.previousElementSibling) {
    const k = blocksById.get(p.dataset.id); if (k) { prevO = Number(k.d.order) || 0; break; }
  }
  for (let n = div.nextElementSibling; n; n = n.nextElementSibling) {
    const k = blocksById.get(n.dataset.id); if (k) { nextO = Number(k.d.order) || 0; break; }
  }
  if (prevO != null && nextO != null) return (prevO + nextO) / 2;
  if (prevO != null) return prevO + 1;
  if (nextO != null) return nextO - 1;
  return 1;
}

function commit(ed, div) {
  if (!sync || !ed.dataset.tab) return;
  const lang = ed.dataset.lang;
  const text = norm(div.textContent);
  if (text === (div._base ?? "")) return;
  div._base = text;
  const id = div.dataset.id;
  const known = blocksById.get(id);
  if (!text.trim()) {                       // emptied line: remove it everywhere
    if (known) { ed._known.delete(id); sync.del(id); }
    return;
  }
  // the server decides whether this is a marker-only change (no retranslation) or a new version
  sync.commit(id, lang, text, known ? undefined : orderFor(div), ed.dataset.tab);
  renderSummary();
}

const ERRORS = { quota_exceeded: "quota", line_too_long: "long", rate_limited: "rate", queue_full: "rate" };
function onServerError(code) {
  if (code === "gone") return;              // an edit for a tab that no longer exists: nothing to do
  const key = ERRORS[code] || "write", text = t("err." + (ERRORS[code] ? code : "write"));
  flashNotice(key, text, "err", 8000);
}
function callFailed(r) {
  if (r.code === "offline") flashNotice("call", t("err.offline"), "err");
  else flashNotice("call", t("err." + r.code) !== "err." + r.code ? t("err." + r.code) : t("err.call"), "err");
}

async function retryAll() {
  const r = await sync.retryAll();
  if (!r.ok && r.code !== "offline") onServerError(r.code);
}

/* ---------- status per line ---------- */
function applyStatus(ed, div) {
  const lang = ed.dataset.lang;
  div.classList.remove("is-src", "busy", "stale", "err", "ph");
  div.removeAttribute("title");
  const text = norm(div.textContent);
  const body = parse(text).body;
  const b = blocksById.get(div.dataset.id);
  const ph = msg => { div.classList.add("ph"); div.dataset.ph = msg; };
  if (!b) {
    if (!text && ed.children.length === 1) ph(LANGS[lang].ph);
    return;
  }
  const d = b.d;
  if (imageOf(body)) return;                        // images are not translated
  if (d.src === lang) { div.classList.add("is-src"); div.title = t("st.src", lang); return; }
  const from = d.src;
  const st = status.get(b.id) || {};
  const behind = verOf(d, lang) !== d.ver;
  if (st.busy === d.ver && behind) {
    div.classList.add("busy"); div.title = t("st.busy", from);
    if (!body) ph(t("ph.busy"));
  } else if (st.fail && st.fail.ver === d.ver && behind) {
    div.classList.add("err"); div.title = t("st.fail", failText(st.fail));
    if (!body) ph(t("ph.fail"));
  } else if (behind) {
    div.classList.add("stale"); div.title = body ? t("st.stale") : t("st.waiting");
    if (!body) ph(t("ph.waiting"));
  } else {
    div.title = t("st.from", from);
  }
}
function refreshStatus() {
  for (const ed of editors()) for (const d of ed.children) applyStatus(ed, d);
  renderSummary();
}

/* ---------- render the open tab ---------- */
function sheetHead(l) {
  return h("div", { class: "sheet-head" }, h("span", { class: "dot " + l }), h("b", { text: LANGS[l].label }));
}
function buildSheets() {
  const cols = columns();
  for (const ed of editors()) setActive(ed, null);       // commits whatever was being edited
  const box = document.getElementById("sheets");
  box.className = "sheets" + (cols.length > 1 ? " multi" : " single");
  box.style.setProperty("--cols", cols.length);
  box.replaceChildren(...cols.map(l => h("section", { class: "sheet" }, sheetHead(l), h("div", { class: "page" }, makeEditor(l)))));
}

function renderEditor(ed) {
  const lang = ed.dataset.lang;
  const ids = new Set(blocks.map(b => b.id));
  for (const div of [...ed.children]) {
    const id = div.dataset.id;
    if (!ed._known.has(id) || ids.has(id)) continue;
    ed._known.delete(id);
    if (div === ed._active && dirty(div)) { div._base = ""; continue; }  // keep what this person is typing
    if (div === ed._active) ed._active = null;
    div.remove();
  }
  if (!ed.children.length) { const d = makeBlock(rid()); renderBlock(d, ""); ed.append(d); }

  const divById = new Map([...ed.children].map(d => [d.dataset.id, d]));
  let lastPlaced = null;
  blocks.forEach((b, i) => {
    const want = lineOf(b.d, lang);
    let div = divById.get(b.id);
    if (!div) {
      div = makeBlock(b.id);
      renderBlock(div, want);
      div._base = want;
      let ref = null;
      for (let j = i + 1; j < blocks.length && !ref; j++) ref = divById.get(blocks[j].id) || null;
      if (ref) ed.insertBefore(div, ref);
      else if (lastPlaced) lastPlaced.after(div);
      else ed.prepend(div);
      divById.set(b.id, div);
    } else if (!dirty(div) && div._base !== want && !sync.pending(b.id)) {
      if (div === ed._active) {
        if (!composing) {
          const c = caretInfo(ed);
          renderBlock(div, want);
          div._base = want;
          if (c && c.div === div) placeCaret(div, c.off);
        }
      } else {
        renderBlock(div, want);
        div._base = want;
      }
    }
    ed._known.add(b.id);
    applyStatus(ed, div);
    lastPlaced = div;
  });
  for (const d of ed.children) if (!blocksById.has(d.dataset.id)) applyStatus(ed, d);
  ed.contentEditable = loaded ? "true" : "false";
}

function render() {
  const key = (curTab || "") + ":" + columns().join(",");
  const view = currentView();
  document.querySelectorAll("#tabs a").forEach(a => {
    a.href = curTab ? tabHref(curTab, a.dataset.view) : "#" + a.dataset.view;
    if (a.dataset.view === view) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  if (mode !== "doc") return;
  if (builtFor !== key) { builtFor = key; buildSheets(); }
  for (const ed of editors()) renderEditor(ed);
  renderSummary();
  syncHeights();
  renderOutline();
  caretsSoon();
  if (hist.open && previewKey() !== hist.shown) renderPreview();
}
const previewKey = () => [hist.v?.id, hist.vtab, columns().join(","), uiLang(), settings.changes].join(":");

/* in the 3-language view, the same line starts at the same height on every sheet */
function syncRows(eds) {
  const all = eds.flatMap(ed => [...ed.children]);
  all.forEach(d => { d.style.minHeight = ""; });
  if (eds.length < 2 || matchMedia("(max-width: 720px)").matches) return;
  const groups = new Map();
  for (const d of all) {
    if (!d.dataset.id) continue;
    if (!groups.has(d.dataset.id)) groups.set(d.dataset.id, []);
    groups.get(d.dataset.id).push(d);
  }
  const heights = [];
  for (const g of groups.values()) if (g.length > 1) heights.push([g, Math.max(...g.map(d => d.getBoundingClientRect().height))]);
  for (const [g, hh] of heights) g.forEach(d => { d.style.minHeight = hh + "px"; });
}
function syncHeights() {
  syncRows(editors());
  if (hist.open) syncRows([...document.querySelectorAll("#preview .ed")]);
}

function renderSummary() {
  const box = document.getElementById("summary");
  if (!loaded || mode !== "doc") { if (mode === "home" && sync?.state() === "open") box.replaceChildren(); return; }
  const waiting = blocks.filter(b => needsTranslation(b.d)).length;
  const busy = [...status.values()].filter(s => s.busy).length;
  box.replaceChildren();
  const span = (html, cls) => { const s = document.createElement("span"); if (cls) s.className = cls; s.innerHTML = html; box.append(s); return s; };
  span(t("sum.lines", blocks.length));
  span(t("sum.busy", busy));
  const w = span(t("sum.waiting", waiting), waiting ? "pending" : "");
  if (waiting && sync.state() === "open" && busy === 0) {
    const btn = document.createElement("button");
    btn.className = "btn small"; btn.type = "button"; btn.textContent = t("sum.retry");
    btn.onclick = retryAll;
    w.append(" ", btn);
  }
  const unsent = sync.pendingCount();
  if (unsent) span(t("sum.unsent", unsent), "pending");
}

/* ---------- the toolbar over selected text (bold … link, text colour, highlight) ----------
   Shown while text inside one line is selected; on touch screens below the selection, out of the
   way of the system's own menu. Pressing it keeps the selection (mousedown is cancelled), and the
   selection it was shown for is put back first in case the browser dropped it. */
let fmtFor = null;                 // {lang, id, a, b}: the selection the bar was shown for
const fmtBtn = (label, cls, what, content) => h("button", { type: "button", class: "fmt-btn " + cls, title: label, "aria-label": label,
  onclick: () => { const x = fmtTarget(true); if (x) { applyFormat(x.ed, what); placeFmt(); } } }, content);
const $fmt = h("div", { class: "fmtbar", role: "toolbar", hidden: true, onmousedown: e => e.preventDefault() });
function buildFmt() {
  $fmt.setAttribute("aria-label", t("fmt.aria"));
  $fmt.replaceChildren(
    fmtBtn(t("fmt.bold"), "b", "**", "B"), fmtBtn(t("fmt.italic"), "i", "*", "I"), fmtBtn(t("fmt.strike"), "s", "~~", "S"),
    fmtBtn(t("fmt.code"), "code", "`", "</>"), fmtBtn(t("fmt.link"), "lnk", "link", linkIcon()),
    h("span", { class: "fmt-sep" }),
    ...COLORS.map(c => fmtBtn(t("fmt.color", t("color." + c)), "sw c-" + c, { color: c }, h("span", { class: "sw-dot" }))),
    fmtBtn(t("fmt.noColor"), "sw none", { color: null }, h("span", { class: "sw-dot" })),
    h("span", { class: "fmt-sep" }),
    fmtBtn(t("fmt.mark"), "mk", "==", h("span", { class: "mk-ico", text: "A" })));
}
buildFmt();
document.body.append($fmt);
function fmtTarget(restore = false) {
  if (composing || hist.open || mode !== "doc") return null;
  const n = getSelection().anchorNode;
  let ed = n && editors().find(e => e.contains(n));
  let c = ed && selectionInfo(ed);
  if ((!c || c.a === c.b) && restore && fmtFor) {               // the tap dropped the selection: put it back
    ed = editors().find(e => e.dataset.lang === fmtFor.lang);
    const div = ed && [...ed.children].find(d => d.dataset.id === fmtFor.id);
    if (div) { ed.focus({ preventScroll: true }); placeSelection(div, fmtFor.a, fmtFor.b); c = selectionInfo(ed); }
  }
  if (!ed || ed.contentEditable !== "true" || !c || c.a === c.b) return null;
  if (imageOf(parse(norm(c.div.textContent)).body)) return null;
  return { ed, c };
}
function placeFmt() {
  const x = fmtTarget();
  if (!x) { $fmt.hidden = true; return; }
  fmtFor = { lang: x.ed.dataset.lang, id: x.c.div.dataset.id, a: x.c.a, b: x.c.b };
  $fmt.hidden = false;
  const r = getSelection().getRangeAt(0).getBoundingClientRect();
  const headH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--head-h")) || 0;
  const w = $fmt.offsetWidth, hh = $fmt.offsetHeight;
  let top = matchMedia("(pointer: coarse)").matches ? r.bottom + 12 : r.top - hh - 8;
  if (top < headH + 4) top = r.bottom + 8;
  $fmt.style.top = Math.min(top, innerHeight - hh - 8) + "px";
  $fmt.style.left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8)) + "px";
}
let fmtQueued = false;
const fmtSoon = () => { if (!fmtQueued) { fmtQueued = true; requestAnimationFrame(() => { fmtQueued = false; placeFmt(); }); } };
document.addEventListener("selectionchange", fmtSoon);
window.addEventListener("scroll", fmtSoon, { passive: true });
document.addEventListener("compositionend", fmtSoon);

/* ---------- jumping to a heading ---------- */
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
function divsOf(id) { return editors().map(ed => [...ed.children].find(d => d.dataset.id === id)).filter(Boolean); }
async function jumpTo(id) {
  const divs = divsOf(id);
  if (divs.length) {
    divs[0].scrollIntoView({ block: "start", behavior: reduced() ? "auto" : "smooth" });
    for (const d of divs) { d.classList.remove("flash"); void d.offsetWidth; d.classList.add("flash"); }
    closeSideMobile();
    return;
  }
  const r = sync ? await sync.call("locate", { id }) : { ok: false };
  if (!r.ok || r.data.doc !== curDoc) { flashNotice("jump", t("hlink.missing"), "warn"); return; }
  pendingJump = id;
  goTab(r.data.tab);
}

/* ---------- inserting a link to a heading ---------- */
/* where the caret is (or what is selected) in an editor: {lang, id, a, b} */
function caretSpot(ed) {
  const c = selectionInfo(ed);
  return c ? { lang: ed.dataset.lang, id: c.div.dataset.id, a: c.a, b: c.b } : null;
}
let lastSpot = null;
document.addEventListener("selectionchange", () => {
  const n = getSelection().anchorNode;
  const ed = n && editors().find(e => e.contains(n));
  if (ed) lastSpot = caretSpot(ed) || lastSpot;
});
function insertHeadingLink(target, label, at = null) {
  if (!at) {                                // the caret as it is now (the button keeps it), else where it was last
    const n = getSelection().anchorNode;
    const live = n && editors().find(e => e.contains(n));
    at = (live && caretSpot(live)) || lastSpot;
  }
  const ed = at && editors().find(e => e.dataset.lang === at.lang);
  const div = ed && [...ed.children].find(d => d.dataset.id === at.id);
  if (!div || ed.contentEditable !== "true") { flashNotice("hlink", t("hlink.noCaret"), "warn"); return; }
  const text = norm(div.textContent);
  const pre = parse(text).pre.length;
  const a = Math.min(text.length, Math.max(pre, at.a)), b = Math.min(text.length, Math.max(a, at.b));
  const ins = headingLink(text.slice(a, b) || label || t("outline.untitled"), target);
  ed.focus({ preventScroll: true });
  renderBlock(div, text.slice(0, a) + ins + text.slice(b));
  placeCaret(div, a + ins.length);
  changed(ed);
}
const headingText = (pre, body) => plainInline(body).trim();

/* the outline's link button: copy [heading](#id), to paste anywhere in this document */
async function copyHeadingLink(target, label) {
  const ok = await copyText(headingLink(label || t("outline.untitled"), target));
  flashNotice("hlink", ok ? t("outline.copied") : t("outline.copyFailed"), ok ? "" : "warn", 4000);
}
/* the clipboard API needs a secure page (https or localhost); over plain http on a LAN, fall
   back to a hidden textarea and execCommand("copy") */
async function copyText(text) {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch {}
  const back = document.activeElement, sel = getSelection(), ranges = [...Array(sel.rangeCount)].map((_, i) => sel.getRangeAt(i));
  const ta = h("textarea", { readonly: "", style: "position:fixed;top:0;left:0;opacity:0;pointer-events:none" });
  ta.value = text;
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch {}
  ta.remove();
  if (back && back.focus) back.focus({ preventScroll: true });
  sel.removeAllRanges(); for (const r of ranges) sel.addRange(r);
  return ok;
}

/* Ctrl+Shift+K: pick a heading from any tab of this document */
let picker = null;
async function openPicker(ed) {
  closePicker();
  const at = caretSpot(ed);
  if (!at) return;
  const r = await sync.call("headings", { doc: curDoc });
  if (!r.ok) { callFailed(r); return; }
  const lang = at.lang;
  const tabTitle = id => docOf(curDoc)?.tabs.find(x => x.id === id)?.title || "";
  // the open tab from the screen (it may have headings not saved yet), the others from the server
  const here = [...ed.children].map(d => ({ id: d.dataset.id, p: parse(norm(d.textContent)) }))
    .filter(x => x.p.kind.startsWith("h") && blocksById.has(x.id))
    .map(x => ({ tab: curTab, id: x.id, lvl: x.p.mark.trim().length, text: headingText(x.p.pre, x.p.body) }));
  const others = r.data.filter(x => x.tab !== curTab)
    .map(x => ({ tab: x.tab, id: x.id, lvl: x.pre.trim().length, text: headingText(x.pre, x.t[lang] || x.t.ja || x.t.en || x.t.zh || "") }));
  const order = new Map((docOf(curDoc)?.tabs || []).map((x, i) => [x.id, i]));
  const all = [...here, ...others].sort((p, q) => (order.get(p.tab) ?? 0) - (order.get(q.tab) ?? 0));
  let sel = 0, shown = all;
  const input = h("input", { class: "pk-q", type: "search", placeholder: t("pick.ph"), "aria-label": t("pick.ph") });
  const list = h("ul", { class: "pk-list", role: "listbox" });
  const choose = x => { closePicker(); insertHeadingLink(x.id, x.text, at); };
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    shown = all.filter(x => !q || x.text.toLowerCase().includes(q) || tabTitle(x.tab).toLowerCase().includes(q));
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    list.replaceChildren(...(shown.length ? shown.map((x, i) => h("li", {
      class: "pk-item lv" + Math.min(3, x.lvl), role: "option", "aria-selected": String(i === sel),
      onmousedown: e => { e.preventDefault(); choose(x); },
    }, h("span", { class: "pk-t", text: x.text || t("outline.untitled") }), x.tab !== curTab ? h("span", { class: "pk-tab", text: tabTitle(x.tab) }) : null))
      : [h("li", { class: "pk-none", text: t("pick.none") })]));
    list.children[sel]?.scrollIntoView?.({ block: "nearest" });
  };
  input.addEventListener("input", () => { sel = 0; draw(); });
  input.addEventListener("keydown", e => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown") { e.preventDefault(); sel = Math.min(shown.length - 1, sel + 1); draw(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); sel = Math.max(0, sel - 1); draw(); }
    else if (e.key === "Enter") { e.preventDefault(); if (shown[sel]) choose(shown[sel]); }
    else if (e.key === "Escape") { e.preventDefault(); closePicker(); ed.focus(); const d = [...ed.children].find(x => x.dataset.id === at.id); if (d) placeSelection(d, at.a, at.b); }
  });
  picker = h("div", { class: "picker", role: "dialog", "aria-label": t("pick.title") }, h("div", { class: "pk-h", text: t("pick.title") }), input, list);
  document.body.append(picker);
  const rect = getSelection().rangeCount ? getSelection().getRangeAt(0).getBoundingClientRect() : ed.getBoundingClientRect();
  const top = Math.min(rect.bottom + 6, innerHeight - 320), left = Math.min(Math.max(8, rect.left), innerWidth - 340);
  picker.style.top = Math.max(8, top) + "px"; picker.style.left = left + "px";
  draw();
  input.focus();
  setTimeout(() => document.addEventListener("mousedown", outsidePicker), 0);
}
function outsidePicker(e) { if (picker && !picker.contains(e.target)) closePicker(); }
function closePicker() { if (picker) { picker.remove(); picker = null; document.removeEventListener("mousedown", outsidePicker); } }

/* ---------- sidebar: the document's tabs, and the outline of the open one ---------- */
const docOf = id => docs.find(d => d.id === id) || null;
const $side = document.getElementById("side");
const isNarrow = () => matchMedia("(max-width: 900px)").matches;
function applySide() { document.body.classList.toggle("side-off", !settings.side); }
document.getElementById("btn-side").onclick = () => {
  if (isNarrow()) document.body.classList.toggle("side-m");
  else { settings.side = !settings.side; saveSettings(); applySide(); syncHeights(); }
};
document.getElementById("side-shade").onclick = closeSideMobile;
/* phones: settings and less used buttons behind "⋯" */
document.getElementById("btn-more").onclick = e => {
  const open = document.body.classList.toggle("more-open");
  e.currentTarget.setAttribute("aria-expanded", String(open));
};
function closeSideMobile() { document.body.classList.remove("side-m"); }

function renderTabs() {
  const d = docOf(curDoc);
  const list = document.getElementById("tablist");
  if (!d) { list.replaceChildren(); return; }
  if (list.querySelector(".tab-rename")) return;          // someone is renaming: keep the input
  list.replaceChildren(...d.tabs.map((x, i) => {
    const cur = x.id === curTab;
    const name = h("a", { class: "tab-name", href: tabHref(x.id), text: x.title, "aria-current": cur ? "page" : null,
      ondblclick: e => { e.preventDefault(); renameTab(x, name); }, onclick: () => closeSideMobile() });
    const more = h("button", { class: "icon tab-more", type: "button", "aria-label": t("tab.menu", x.title), title: t("tab.menu", x.title), text: "⋯",
      onclick: e => { e.stopPropagation(); tabMenu(more, x, i, d.tabs.length, name); } });
    return h("li", { class: "tab" + (cur ? " current" : ""), dataset: { tab: x.id } },
      h("div", { class: "tab-row" }, tabIcon(), name, more),
      cur ? h("ol", { class: "outline", id: "outline", "aria-label": t("outline.aria") }) : null);
  }));
  renderOutline();
  renderTabDots();
}
document.getElementById("tab-add").onclick = async () => {
  const d = docOf(curDoc);
  if (!d) return;
  const r = await sync.call("tabNew", { doc: d.id, title: t("tab.default", d.tabs.length + 1) });
  if (!r.ok) return callFailed(r);
  goTab(r.data.tab);
};
function renameTab(x, nameEl) {
  const input = h("input", { class: "tab-rename", value: x.title, "aria-label": t("tab.rename"), maxLength: 100 });
  let done = false;
  const finish = async ok => {
    if (done) return; done = true;
    const v = input.value.trim();
    input.replaceWith(nameEl);
    if (ok && v && v !== x.title) { nameEl.textContent = v; const r = await sync.call("tabRename", { tab: x.id, title: v }); if (!r.ok) callFailed(r); }
    renderTabs();
  };
  input.addEventListener("keydown", e => { if (e.isComposing) return; if (e.key === "Enter") { e.preventDefault(); finish(true); } if (e.key === "Escape") finish(false); });
  input.addEventListener("blur", () => finish(true));
  nameEl.replaceWith(input);
  input.focus(); input.select();
}

/* a small pop-up menu under a button. item: {label, fn, danger, confirm} (confirm: asks again first) */
let openMenu = null;
function menu(anchor, items) {
  closeMenu();
  const box = h("div", { class: "menu", role: "menu" }, items.filter(Boolean).map(it => {
    if (it.sep) return h("div", { class: "menu-sep", role: "separator" });
    const b = h("button", { type: "button", role: "menuitem", class: "menu-item" + (it.danger ? " danger" : ""), text: it.label, disabled: !!it.disabled });
    b.onclick = e => {
      e.stopPropagation();
      if (it.confirm && !b.dataset.armed) { b.dataset.armed = "1"; b.textContent = it.confirm; b.classList.add("armed"); return; }
      closeMenu(); it.fn();
    };
    return b;
  }));
  document.body.append(box);
  const r = anchor.getBoundingClientRect();
  box.style.top = (r.bottom + 4) + "px";
  box.style.left = Math.min(r.left, innerWidth - box.offsetWidth - 8) + "px";
  openMenu = box;
  box.querySelector("button:not([disabled])")?.focus();
  setTimeout(() => document.addEventListener("mousedown", outsideMenu), 0);
}
function outsideMenu(e) { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }
function closeMenu() { if (openMenu) { openMenu.remove(); openMenu = null; document.removeEventListener("mousedown", outsideMenu); } }
document.addEventListener("keydown", e => { if (e.key === "Escape") { closeMenu(); closePicker(); closeSideMobile(); } });

function tabMenu(anchor, x, i, n, nameEl) {
  const move = async to => { const r = await sync.call("tabMove", { tab: x.id, to }); if (!r.ok) callFailed(r); };
  menu(anchor, [
    { label: t("tab.rename"), fn: () => renameTab(x, nameEl) },
    { label: t("tab.up"), fn: () => move(i - 1), disabled: i === 0 },
    { label: t("tab.down"), fn: () => move(i + 1), disabled: i === n - 1 },
    { label: t("tab.delete"), danger: true, disabled: n <= 1, confirm: t("tab.deleteAsk"), fn: async () => {
      const r = await sync.call("tabDelete", { tab: x.id });
      if (!r.ok) callFailed(r); else flashNotice("tabdel", t("tab.deleted", x.title));
    } },
  ]);
}

/* outline: the headings of the open tab, read from the first sheet on screen (so it follows typing) */
let outlineQueued = false;
function outlineSoon() { if (!outlineQueued) { outlineQueued = true; requestAnimationFrame(() => { outlineQueued = false; renderOutline(); }); } }
function renderOutline() {
  const box = document.getElementById("outline");
  if (!box) return;
  const ed = editors()[0];
  const items = ed ? [...ed.children].map(d => ({ d, p: parse(norm(d.textContent)) })).filter(x => x.p.kind.startsWith("h")) : [];
  // rebuilt only when it changed, so a click on it is never lost to a rebuild while typing
  const sig = JSON.stringify([curTab, loaded, uiLang(), currentView(), items.map(({ d, p }) => [d.dataset.id, p.pre, p.body, blocksById.has(d.dataset.id)])]);
  if (box._sig === sig) { markOutline(); return; }
  box._sig = sig;
  if (!items.length) { box.replaceChildren(h("li", { class: "ol-empty", text: loaded ? t("outline.empty") : "" })); return; }
  box.replaceChildren(...items.map(({ d, p }) => {
    const id = d.dataset.id, text = headingText(p.pre, p.body);
    const lvl = Math.min(4, p.mark.trim().length);
    const saved = blocksById.has(id);
    return h("li", { class: "ol-item lv" + lvl, dataset: { id } },
      h("a", { href: tabHref(curTab), class: "ol-link" + (text ? "" : " empty"), text: text || t("outline.untitled"),
        onclick: e => { e.preventDefault(); jumpTo(id); } }),
      saved ? h("button", { type: "button", class: "icon ol-ins", title: t("outline.copy"), "aria-label": t("outline.copy") + ": " + (text || ""),
        onmousedown: e => e.preventDefault(),            // keep the caret where it is in the text
        onclick: () => copyHeadingLink(id, text) }, linkIcon()) : null);
  }));
  markOutline();
}
function tabIcon() {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 16 16"); s.setAttribute("width", "14"); s.setAttribute("height", "14"); s.setAttribute("aria-hidden", "true"); s.setAttribute("class", "tab-ico");
  s.innerHTML = '<path d="M4 2.5h5l3 3v8H4z M9 2.5v3h3 M6 8.5h4M6 11h3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"/>';
  return s;
}
function linkIcon() {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 16 16"); s.setAttribute("width", "14"); s.setAttribute("height", "14"); s.setAttribute("aria-hidden", "true");
  s.innerHTML = '<path d="M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 013.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 014.5 9l1-1" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>';
  return s;
}
/* the heading of the part on screen is marked in the outline */
function markOutline() {
  const box = document.getElementById("outline");
  if (!box) return;
  const top = (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--head-h")) || 0) + 24;
  let cur = null;
  const ed = editors()[0];
  const byId = new Map(ed ? [...ed.children].map(d => [d.dataset.id, d]) : []);
  for (const li of box.querySelectorAll(".ol-item")) {
    const d = byId.get(li.dataset.id);
    if (d && d.getBoundingClientRect().top <= top) cur = li;
  }
  if (!cur) cur = box.querySelector(".ol-item");
  for (const li of box.querySelectorAll(".ol-item")) li.classList.toggle("here", li === cur);
}
let scrollQueued = false;
window.addEventListener("scroll", () => { if (!scrollQueued) { scrollQueued = true; requestAnimationFrame(() => { scrollQueued = false; markOutline(); }); } }, { passive: true });

/* ---------- document title ---------- */
const $title = document.getElementById("doc-title");
function renderTitle() {
  const d = docOf(curDoc);
  if (document.activeElement !== $title) $title.value = d ? d.title : "";
  document.title = mode === "doc" && d ? `${d.title} – ${t("title")}` : t("title");
}
$title.addEventListener("keydown", e => {
  if (e.isComposing) return;
  if (e.key === "Enter") { e.preventDefault(); $title.blur(); }
  if (e.key === "Escape") { $title.value = docOf(curDoc)?.title || ""; $title.blur(); }
});
$title.addEventListener("change", async () => {
  const v = $title.value.trim();
  const d = docOf(curDoc);
  if (!d) return;
  if (!v) { $title.value = d.title; return; }
  if (v === d.title) return;
  const r = await sync.call("docRename", { doc: d.id, title: v });
  if (!r.ok) { callFailed(r); $title.value = d.title; }
});

/* ---------- home: the document list ---------- */
let trash = [], trashDays = 30;
const fmtDate = ms => {
  const d = new Date(ms), now = new Date();
  const tag = { ja: "ja-JP", en: "en-US", zh: "zh-CN" }[uiLang()];
  const same = d.toDateString() === now.toDateString();
  return new Intl.DateTimeFormat(tag, same ? { hour: "2-digit", minute: "2-digit" }
    : { year: d.getFullYear() === now.getFullYear() ? undefined : "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(d);
};
async function loadTrash() {
  if (!sync || sync.state() !== "open") return;
  const r = await sync.call("docs");
  if (r.ok) { docs = r.data.docs; trash = r.data.trash; trashDays = r.data.trashDays || 30; if (mode === "home") renderHome(); }   // fresh line counts and times too
}
const $q = document.getElementById("home-q");
$q.addEventListener("input", () => renderHome());
document.getElementById("home-new").onclick = newDoc;
async function newDoc() {
  const r = await sync.call("docNew", { title: t("doc.untitled"), tabTitle: t("tab.default", 1) });
  if (!r.ok) return callFailed(r);
  focusTitle = true;
  goTab(r.data.tab);
}
/* rename from the list: the row becomes a text field (Enter saves, Esc cancels) */
function renameDoc(d, link) {
  const input = h("input", { class: "doc-rename", value: d.title, maxLength: 100, "aria-label": t("doc.title.aria") });
  let done = false;
  const finish = async ok => {
    if (done) return; done = true;
    const v = input.value.trim();
    input.replaceWith(link);
    if (ok && v && v !== d.title) {
      link.querySelector(".docitem-title").textContent = v;
      const r = await sync.call("docRename", { doc: d.id, title: v });
      if (!r.ok) callFailed(r);
    }
    renderHome();
  };
  input.addEventListener("keydown", e => { if (e.isComposing) return; if (e.key === "Enter") { e.preventDefault(); finish(true); } if (e.key === "Escape") finish(false); });
  input.addEventListener("blur", () => finish(true));
  link.replaceWith(input);
  input.focus(); input.select();
}
function renderHome() {
  if (mode !== "home") return;
  if (document.querySelector("#home-list .doc-rename")) return;    // someone is renaming: keep the field
  const q = $q.value.trim().toLowerCase();
  const shown = docs.filter(d => !q || d.title.toLowerCase().includes(q) || d.tabs.some(x => x.title.toLowerCase().includes(q)));
  const list = document.getElementById("home-list");
  list.replaceChildren(...(shown.length ? shown.map(d => {
    const tab = d.tabs.find(x => x.id === last.byDoc[d.id])?.id || d.tabs[0]?.id;
    const href = tab ? tabHref(tab) : "#/";
    const more = h("button", { type: "button", class: "icon doc-more", text: "⋯", "aria-label": t("doc.menu", d.title), title: t("doc.menu", d.title),
      onclick: e => { e.preventDefault(); e.stopPropagation(); menu(more, [
        { label: t("doc.open"), fn: () => { location.hash = href; } },
        { label: t("doc.openNew"), fn: () => window.open(location.pathname + location.search + href, "_blank", "noopener") },
        { label: t("doc.rename"), fn: () => renameDoc(d, link) },
        { label: t("doc.copy"), fn: async () => {
          const r = await sync.call("docCopy", { doc: d.id, title: t("doc.copyOf", d.title) });
          if (!r.ok) callFailed(r); else flashNotice("copy", t("doc.copied", d.title));
        } },
        { label: t("doc.download"), fn: () => downloadDoc(d.id) },
        { sep: true },
        { label: t("doc.trash"), danger: true, confirm: t("doc.trashAsk"), fn: async () => {
          const r = await sync.call("docTrash", { doc: d.id });
          if (!r.ok) callFailed(r); else loadTrash();
        } },
      ]); } });
    const link = h("a", { class: "doc-link", href },
        h("span", { class: "doc-ico", "aria-hidden": "true" }),
        h("span", { class: "doc-main" }, h("span", { class: "docitem-title", text: d.title }),
          h("span", { class: "doc-meta", text: [t("doc.updated", fmtDate(d.updated)), t("doc.tabs", d.tabs.length), t("doc.lines", d.lines)].join(" · ") })));
    return h("li", { class: "docitem", dataset: { docid: d.id } }, link, more);
  }) : [h("li", { class: "doc-none", text: docs.length ? t("home.none") : t("home.empty") })]));

  const tbox = document.getElementById("home-trash");
  tbox.hidden = !trash.length;
  document.getElementById("home-trash-h").textContent = t("home.trash", trash.length);
  document.getElementById("home-trash-note").textContent = t("home.trashNote", trashDays);
  document.getElementById("home-trash-list").replaceChildren(...trash.map(d => {
    const purge = h("button", { type: "button", class: "btn small danger", text: t("doc.purge") });
    purge.onclick = async () => {
      if (!purge.dataset.armed) { purge.dataset.armed = "1"; purge.textContent = t("doc.purgeAsk"); return; }
      const r = await sync.call("docPurge", { doc: d.id });
      if (!r.ok) callFailed(r); else loadTrash();
    };
    return h("li", { class: "docitem trashed" },
      h("span", { class: "doc-main" }, h("span", { class: "docitem-title", text: d.title }), h("span", { class: "doc-meta", text: t("doc.trashed", fmtDate(d.deleted)) })),
      h("button", { type: "button", class: "btn small", text: t("doc.restore"), onclick: async () => {
        const r = await sync.call("docRestore", { doc: d.id });
        if (!r.ok) callFailed(r); else loadTrash();
      } }),
      purge);
  }));
}

/* ---------- version history ---------- */
const hist = { open: false, list: [], sel: null, v: null, vtab: null };
const $hist = document.getElementById("hist");
document.getElementById("btn-hist").onclick = () => hist.open ? closeHistory() : openHistory();
function openHistory() {
  if (mode !== "doc" || !curDoc) return;
  leaveEditors();
  hist.open = true; hist.sel = null; hist.v = null; hist.list = [];
  $hist.replaceChildren();
  document.body.classList.add("hist-open");
  caretsSoon();
  document.getElementById("btn-hist").setAttribute("aria-pressed", "true");
  loadVersions();
  renderHist();
  renderPreview();
}
function closeHistory(rerender = true) {
  if (!hist.open) return;
  hist.open = false; hist.v = null; hist.sel = null;
  document.body.classList.remove("hist-open");
  document.getElementById("btn-hist").setAttribute("aria-pressed", "false");
  document.getElementById("preview").replaceChildren();
  if (rerender) { builtFor = ""; render(); }
}
async function loadVersions() {
  const doc = curDoc;
  const r = await sync.call("versions", { doc });
  if (!hist.open || doc !== curDoc) return;
  if (r.ok) hist.list = r.data; else hist.list = [];
  renderHist();
}
const reasonText = v => v.reason === "auto" ? "" : t("hist.reason." + v.reason);
function renderHist() {
  if (!hist.open) return;
  const list = $hist.querySelector(".vlist");
  if (list) { list.replaceChildren(...versionItems()); return; }      // keep a name being typed
  buildHist();
}
function versionItems() {
  return hist.list.length ? hist.list.map(v => h("li", {},
    h("button", { type: "button", class: "vitem", "aria-current": v.id === hist.sel ? "true" : null, onclick: () => selectVersion(v.id) },
      h("span", { class: "v-time", text: fmtDate(v.at) }),
      v.label ? h("span", { class: "v-label", text: v.label }) : null,
      h("span", { class: "v-meta", text: [reasonText(v), t("doc.lines", v.lines)].filter(Boolean).join(" · ") }),
      v.authors?.length ? h("span", { class: "v-authors" }, v.authors.map(n => h("span", { class: "v-author", style: `--c:${colorOf(n)}`, text: n }))) : null)))
    : [h("li", { class: "v-none", text: t("hist.empty") })];
}
function buildHist() {
  const naming = h("div", { class: "hist-save" });
  const showSave = () => naming.replaceChildren(h("button", { type: "button", class: "btn", text: t("hist.saveNow"), onclick: () => {
    naming.replaceChildren(labelForm("", async label => {
      const r = await sync.call("versionSave", { doc: curDoc, label });
      if (!r.ok) callFailed(r); else { flashNotice("hist", t("hist.saved")); loadVersions(); }
      showSave();
    }, showSave));
  } }));
  showSave();
  $hist.replaceChildren(
    h("div", { class: "hist-head" }, h("b", { text: t("hist.h") }), h("button", { type: "button", class: "icon", text: "×", "aria-label": t("hist.close"), title: t("hist.close"), onclick: () => closeHistory() })),
    naming,
    h("ol", { class: "vlist" }, versionItems()),
    h("p", { class: "hist-note", text: t("hist.note") }));
}
function labelForm(value, onSave, onCancel) {
  const input = h("input", { class: "label-in", value, placeholder: t("hist.labelPh"), maxLength: 80, "aria-label": t("hist.labelPh") });
  const save = () => { const v = input.value.trim(); if (v) onSave(v); };
  input.addEventListener("keydown", e => { if (e.isComposing) return; if (e.key === "Enter") { e.preventDefault(); save(); } if (e.key === "Escape") onCancel(); });
  queueMicrotask(() => { input.focus(); input.select(); });           // right after the caller puts it on the page
  return h("div", { class: "label-form" }, input, h("button", { type: "button", class: "btn small", text: t("hist.save"), onclick: save }),
    h("button", { type: "button", class: "btn small", text: t("clear.no"), onclick: onCancel }));
}
async function selectVersion(id) {
  hist.sel = id; hist.v = null;
  renderHist(); renderPreview();
  const r = await sync.call("version", { id, prev: true });
  if (!hist.open || hist.sel !== id) return;
  if (!r.ok) { callFailed(r); return; }
  hist.v = r.data;
  const tabs = r.data.data.tabs;
  hist.vtab = (tabs.find(x => x.id === curTab) || tabs[0])?.id || null;
  renderPreview();
}
function renderPreview() {
  const box = document.getElementById("preview");
  if (!hist.open) return;
  hist.shown = previewKey();
  if (!hist.v) { box.replaceChildren(h("div", { class: "pv-empty", text: hist.sel ? t("hist.loading") : t("hist.pick") })); return; }
  const v = hist.v, tabs = v.data.tabs;
  const vt = tabs.find(x => x.id === hist.vtab) || tabs[0];
  const restore = h("button", { type: "button", class: "btn primary", text: t("hist.restore") });
  restore.onclick = async () => {
    if (!restore.dataset.armed) { restore.dataset.armed = "1"; restore.textContent = t("hist.restoreYes"); restore.classList.add("armed"); restoreNote.hidden = false; return; }
    restore.disabled = true;
    const r = await sync.call("restore", { id: v.id });
    if (!r.ok) { callFailed(r); restore.disabled = false; return; }
    closeHistory();
    flashNotice("hist", t("hist.restored", fmtDate(v.at)));
  };
  const restoreNote = h("div", { class: "pv-note", text: t("hist.restoreAsk"), hidden: true });
  const nameBox = h("span", {});
  const showName = () => nameBox.replaceChildren(h("button", { type: "button", class: "btn", text: v.label ? t("hist.rename") : t("hist.name"), onclick: () => {
    nameBox.replaceChildren(labelForm(v.label, async label => {
      const r = await sync.call("versionLabel", { id: v.id, label });
      if (!r.ok) callFailed(r); else { v.label = label; loadVersions(); }
      showName(); renderPreviewHead();
    }, showName));
  } }));
  showName();
  const head = h("div", { class: "pv-title" });
  const renderPreviewHead = () => head.replaceChildren(...[h("b", { text: fmtDate(v.at) }), v.label ? h("span", { class: "v-label", text: v.label }) : null,
    v.authors?.length ? h("span", { class: "v-by", text: t("hist.authors", v.authors.join(", ")) }) : null,
    h("span", { class: "pv-ro", text: t("hist.readonly") })].filter(Boolean));
  renderPreviewHead();
  const show = settings.changes && !!v.prev;
  const diffs = new Map(tabs.map(x => [x.id, diffTab(x, v.prev?.data.tabs.find(p => p.id === x.id), !!v.prev)]));
  const diff = diffs.get(vt?.id);
  const cols = columns();
  const sheets = h("div", { class: "sheets " + (cols.length > 1 ? "multi" : "single"), style: `--cols:${cols.length}` }, cols.map(l => {
    const ed = h("div", { class: "ed ro" + (show ? " diff" : ""), lang: LANGS[l].tag, dataset: { lang: l } });
    for (const row of diff.rows) {
      if (row.st === "del" && !show) continue;
      const r = row.r, div = makeBlock(r.id + (row.st === "del" ? "-del" : ""));
      renderBlock(div, lineOf(r.d, l));
      if (r.d.src === l && cols.length > 1 && row.st !== "del") div.classList.add("is-src");
      if (show && row.st !== "same") {
        div.classList.add("df-" + row.st);
        const tip = [row.st === "del" ? t("hist.deletedLine") : null, row.old ? t("hist.before", lineOf(row.old, l)) : null, row.st !== "del" && r.d.by ? t("hist.by", r.d.by) : null];
        div.title = tip.filter(Boolean).join("\n");
      }
      ed.append(div);
    }
    if (!ed.children.length) ed.append(h("div", { class: "blk pv-blank", text: t("hist.blankTab") }));
    return h("section", { class: "sheet" }, sheetHead(l), h("div", { class: "page" }, ed));
  }));
  const toggle = h("label", { class: "pv-toggle" }, h("input", { type: "checkbox", checked: settings.changes, onchange: e => { settings.changes = e.target.checked; saveSettings(); renderPreview(); } }), t("hist.showChanges"));
  const sum = !v.prev ? t("hist.first") : diff.n.add + diff.n.chg + diff.n.del ? t("hist.diffSum", diff.n.add, diff.n.chg, diff.n.del) : t("hist.noChange");
  box.replaceChildren(
    h("div", { class: "pv-bar" }, head, h("span", { class: "spacer" }), nameBox, restore),
    restoreNote,
    h("div", { class: "pv-sub" }, toggle, h("span", { class: "pv-sum", text: sum })),
    tabs.length > 1 ? h("div", { class: "pv-tabs", role: "tablist" }, tabs.map(x => {
      const dn = diffs.get(x.id).n;
      return h("button", { type: "button", role: "tab", class: "chip" + (show && (dn.add + dn.chg + dn.del) ? " changed" : ""), "aria-selected": String(x.id === vt.id), text: x.title,
        title: show && (dn.add + dn.chg + dn.del) ? t("hist.diffSum", dn.add, dn.chg, dn.del) : null,
        onclick: () => { hist.vtab = x.id; renderPreview(); } });
    })) : "",
    sheets);
  requestAnimationFrame(() => syncRows([...box.querySelectorAll(".ed")]));
}

/* lines of a tab compared with the same tab in the version before:
   rows in order, each {st: same|add|chg|del, r, old}; deleted lines sit after the line that preceded them */
function diffTab(cur, prev, hasPrev) {
  const lines = cur?.lines || [];
  const n = { add: 0, chg: 0, del: 0 };
  if (!hasPrev) return { rows: lines.map(r => ({ st: "same", r })), n };
  const old = new Map((prev?.lines || []).map(r => [r.id, r]));
  const now = new Set(lines.map(r => r.id));
  const ghosts = new Map();                         // anchor id ("" = top) -> deleted rows
  let anchor = "";
  for (const r of prev?.lines || []) {
    if (now.has(r.id)) { anchor = r.id; continue; }
    if (!ghosts.has(anchor)) ghosts.set(anchor, []);
    ghosts.get(anchor).push({ st: "del", r });
    n.del++;
  }
  const rows = [...(ghosts.get("") || [])];
  for (const r of lines) {
    const o = old.get(r.id);
    if (!o) { rows.push({ st: "add", r }); n.add++; }
    else if (o.d.ver !== r.d.ver || (o.d.pre || "") !== (r.d.pre || "")) { rows.push({ st: "chg", r, old: o.d }); n.chg++; }
    else rows.push({ st: "same", r });
    rows.push(...(ghosts.get(r.id) || []));
  }
  return { rows, n };
}

/* ---------- presence: who else has this document open, and their carets ---------- */
let you = null;                    // this connection's id (from the server)
let peers = [];                    // others with this document open: [{cid, name, tab, cursor}]
const PEER_COLORS = ["#e8710a", "#1a73e8", "#d93025", "#188038", "#a142f4", "#e52592", "#0f9d9a", "#b06000"];
const colorOf = name => { let x = 0; for (const ch of name) x = (x * 31 + ch.codePointAt(0)) >>> 0; return PEER_COLORS[x % PEER_COLORS.length]; };

/* my caret, sent a few times a second at most */
let cursorTimer = 0, cursorSent = "";
function sendCursorSoon() {
  if (cursorTimer) return;
  cursorTimer = setTimeout(() => {
    cursorTimer = 0;
    if (!sync || sync.state() !== "open") return;
    const n = getSelection().anchorNode;
    const ed = n && editors().find(e => e.contains(n));
    const c = ed && selectionInfo(ed);
    const cur = ed && (c ? { id: c.div.dataset.id, lang: ed.dataset.lang, a: c.a, b: c.b }
      : (x => x ? { id: x.div.dataset.id, lang: ed.dataset.lang, a: x.off, b: x.off } : null)(caretInfo(ed)));
    const key = JSON.stringify(cur || null);
    if (key === cursorSent) return;
    cursorSent = key;
    sync.cursor(cur);
  }, 200);
}
document.addEventListener("selectionchange", sendCursorSoon);
document.addEventListener("focusout", () => setTimeout(sendCursorSoon, 0));

function onPresence(m) {
  if (m.doc !== curDoc) return;
  peers = m.peers.filter(p => p.cid !== you);
  renderPeers();
  renderTabDots();
  caretsSoon();
}
/* the round faces in the header: one per person (by name), the ones on this tab first */
function renderPeers() {
  const box = document.getElementById("peers");
  const byName = new Map();
  for (const p of peers) {
    const k = byName.get(p.name);
    if (!k || (p.tab === curTab && k.tab !== curTab)) byName.set(p.name, p);
  }
  const list = [...byName.values()].sort((a, b) => (b.tab === curTab) - (a.tab === curTab) || a.name.localeCompare(b.name));
  const tabTitle = id => docOf(curDoc)?.tabs.find(x => x.id === id)?.title || "";
  const shown = list.slice(0, 6);
  box.replaceChildren(...shown.map(p => h("button", {
    type: "button", class: "peer" + (p.tab === curTab ? "" : " away"), style: `--c:${colorOf(p.name)}`,
    title: t("peer.title", p.name, tabTitle(p.tab)), "aria-label": t("peer.title", p.name, tabTitle(p.tab)),
    text: [...p.name][0]?.toUpperCase() || "?",
    onclick: () => { if (p.cursor) jumpTo(p.cursor.id); else if (p.tab !== curTab) goTab(p.tab); },
  })), ...(list.length > shown.length ? [h("span", { class: "peer more", text: "+" + (list.length - shown.length), title: list.slice(6).map(p => p.name).join(", ") })] : []));
}
/* small dots by each tab in the sidebar: who is on it */
function renderTabDots() {
  for (const li of document.querySelectorAll("#tablist .tab")) {
    const row = li.querySelector(".tab-row");
    row.querySelector(".tab-peers")?.remove();
    const on = [...new Set(peers.filter(p => p.tab === li.dataset.tab).map(p => p.name))];
    if (!on.length) continue;
    row.insertBefore(h("span", { class: "tab-peers", title: on.join(", ") }, on.slice(0, 4).map(n => h("span", { class: "tab-peer", style: `--c:${colorOf(n)}` }))), row.querySelector(".tab-more"));
  }
}

/* others' carets and selections, drawn over the sheets; in other languages' sheets, a bar by the line */
let caretsQueued = false;
function caretsSoon() { if (!caretsQueued) { caretsQueued = true; requestAnimationFrame(() => { caretsQueued = false; drawCarets(); }); } }
function textRects(div, a, b) {
  const [na, oa] = pointAt(div, a), [nb, ob] = pointAt(div, b);
  const r = document.createRange();
  try { r.setStart(na, oa); r.setEnd(nb, ob); } catch { return []; }
  return [...r.getClientRects()].filter(x => x.width > 0 || a === b);
}
function caretRect(div, off) {
  let rs = textRects(div, off, off);
  if (!rs.length || !rs[0].height) {                        // inside a hidden marker: the next visible character
    const w = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
    let t2, left = off;
    while ((t2 = w.nextNode())) {
      const vis = t2.parentElement.getClientRects().length > 0;
      if (left <= t2.length && vis) {
        const r = document.createRange();
        r.setStart(t2, Math.min(left, t2.length)); r.setEnd(t2, Math.min(left + 1, t2.length));
        const x = r.getClientRects()[0];
        if (x) return { left: left < t2.length ? x.left : x.right, top: x.top, height: x.height };
      }
      left = Math.max(0, left - t2.length);
    }
    const d = div.getBoundingClientRect();
    return { left: d.left + parseFloat(getComputedStyle(div).paddingLeft), top: d.top, height: parseFloat(getComputedStyle(div).lineHeight) || 24 };
  }
  return { left: rs[0].left, top: rs[0].top, height: rs[0].height };
}
function drawCarets() {
  for (const el of document.querySelectorAll("#sheets .carets")) el.remove();
  if (mode !== "doc" || hist.open) return;
  const here = peers.filter(p => p.tab === curTab && p.cursor);
  if (!here.length) return;
  for (const ed of editors()) {
    const page = ed.parentNode;
    const base = page.getBoundingClientRect();
    const layer = h("div", { class: "carets", "aria-hidden": "true" });
    const byId = new Map([...ed.children].map(d => [d.dataset.id, d]));
    for (const p of here) {
      const div = byId.get(p.cursor.id);
      if (!div) continue;
      const c = colorOf(p.name);
      if (p.cursor.lang !== ed.dataset.lang) {              // another language: mark the line only
        const d = div.getBoundingClientRect();
        layer.append(h("div", { class: "rbar", style: `--c:${c};left:${d.left - base.left + 2}px;top:${d.top - base.top}px;height:${d.height}px`, title: p.name }));
        continue;
      }
      const len = norm(div.textContent).length;
      const a = Math.min(p.cursor.a, len), b = Math.min(p.cursor.b, len);
      if (a !== b) for (const r of textRects(div, Math.min(a, b), Math.max(a, b)))
        layer.append(h("div", { class: "rsel", style: `--c:${c};left:${r.left - base.left}px;top:${r.top - base.top}px;width:${r.width}px;height:${r.height}px` }));
      const r = caretRect(div, b);
      layer.append(h("div", { class: "rcaret", style: `--c:${c};left:${r.left - base.left}px;top:${r.top - base.top}px;height:${r.height}px` },
        h("span", { class: "rname", text: p.name })));
    }
    page.append(layer);
  }
}
window.addEventListener("resize", caretsSoon);

/* ---------- export ---------- */
/* GitHub-style anchor for a heading, so links to headings still work in the exported file */
const slug = s => s.toLowerCase().trim().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
/* one line for the exported file: colours and highlights become HTML, which most Markdown viewers show */
function exportLine(text) {
  const p = parse(text);
  if (imageOf(p.body)) return text;
  const conv = (body, depth = 0) => parseInline(body).map(tok => {
    if (tok.type === "text") return tok.text;
    const inner = tok.type === "code" || depth > 2 ? tok.inner : conv(tok.inner, depth + 1);
    return tok.type === "color" ? `<span style="color:${COLOR_HEX[tok.color]}">${inner}</span>`
      : tok.type === "mark" ? `<mark>${inner}</mark>`
      : tok.open + inner + tok.close;
  }).join("");
  return p.pre + conv(p.body);
}
function markdownFor(lang, rows = blocks) {
  const anchors = new Map(), used = new Map();
  for (const b of rows) {
    const p = parse(lineOf(b.d, lang));
    if (!p.kind.startsWith("h")) continue;
    const base = slug(plainInline(p.body)) || "section";
    const n = used.get(base) || 0; used.set(base, n + 1);
    anchors.set(b.id, n ? `${base}-${n}` : base);
  }
  const lines = rows.map(b => lineOf(b.d, lang)).filter(t => t.trim())
    .map(s => exportLine(s).replace(/\]\(#([a-z0-9]{6,40})\)/g, (m, id) => anchors.has(id) ? `](#${anchors.get(id)})` : m));
  let out = "";
  lines.forEach((t, i) => {
    if (i) {
      const a = parse(lines[i - 1]).kind, c = parse(t).kind;
      const tight = (a === "ul" || a === "ol") && (c === "ul" || c === "ol") || (a === "quote" && c === "quote");
      out += tight ? "\n" : "\n\n";
    }
    out += t;
  });
  return out + "\n";
}
const fileSafe = s => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 80) || "minutes";
/* tabs: [{title, lines}] -> one .md (one tab, no images), or a .zip with a .md per tab and an img/ folder */
async function download(title, tabs, cols, btn) {
  const text = rows => cols.length > 1
    ? cols.map(l => `<!-- ${LANGS[l].label} -->\n\n` + markdownFor(l, rows)).join("\n---\n\n")
    : markdownFor(cols[0], rows);
  const suffix = cols.length > 1 ? "ja-en-zh" : cols[0];
  const base = `${fileSafe(title)}-${suffix}`;
  const imgs = [...new Set(tabs.flatMap(x => x.lines.flatMap(b => cols.map(l => imageOf(textOf(b.d, l))).filter(Boolean))))];
  let blob, name;
  if (tabs.length === 1 && !imgs.length) {
    blob = new Blob([text(tabs[0].lines)], { type: "text/markdown;charset=utf-8" }); name = base + ".md";
  } else {
    if (btn) btn.disabled = true;
    try {
      const pad = String(tabs.length).length;
      const files = tabs.map((x, i) => ({ name: tabs.length === 1 ? base + ".md" : `${String(i + 1).padStart(pad, "0")}-${fileSafe(x.title)}-${suffix}.md`, data: new TextEncoder().encode(text(x.lines)) }));
      for (const n of imgs) {
        const r = await fetch("img/" + n, { credentials: "same-origin", redirect: "manual" });
        if (!r.ok) throw new Error("img");
        files.push({ name: "img/" + n, data: new Uint8Array(await r.arrayBuffer()) });
      }
      blob = new Blob([zip(files)], { type: "application/zip" }); name = base + ".zip";
    } catch {
      flashNotice("export", t("err.img_export"), "err", 8000);
      return;
    } finally { if (btn) btn.disabled = false; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
/* in a document: the open tab, in the languages on screen */
document.getElementById("btn-export").onclick = e => {
  const d = docOf(curDoc), tb = d?.tabs.find(x => x.id === curTab);
  const title = d ? (d.tabs.length > 1 ? `${d.title}-${tb?.title || ""}` : d.title) : "minutes";
  download(title, [{ title: tb?.title || "", lines: blocks }], columns(), e.currentTarget);
};
/* from the document list: every tab, in the language last used (all three when that was the 3-language view) */
async function downloadDoc(id) {
  const r = await sync.call("docData", { doc: id });
  if (!r.ok) return callFailed(r);
  const v = settings.view;
  download(r.data.title, r.data.tabs, v === "all" ? ALL : [v]);
}

/* ---------- the whole page ---------- */
function renderAll() {
  document.body.classList.toggle("home", mode === "home");
  document.body.classList.toggle("doc", mode === "doc");
  renderTitle();
  if (mode === "home") { closeSideMobile(); renderHome(); renderSummary(); window.scrollTo(0, 0); return; }
  renderTabs();
  render();
}

/* ---------- boot ---------- */
function commitAll() { for (const ed of editors()) if (ed._active && dirty(ed._active)) commit(ed, ed._active); }
function reloadForLogin() { commitAll(); location.reload(); }
addEventListener("pagehide", commitAll);

/* the sticky sidebar and history panel start below the header, whatever its height */
const $header = document.querySelector("header");
new ResizeObserver(() => document.documentElement.style.setProperty("--head-h", $header.offsetHeight + "px")).observe($header);

/* ---------- UI language ---------- */
function failText(f) {
  if (!f.code) return f.msg || t("fail.error");                    // older server: Japanese text only
  return f.code === "too_long" ? t("fail.too_long", limits.maxLineChars) : t("fail." + f.code);
}
let lastConn = "connecting";
const $ui = document.getElementById("opt-ui");
$ui.value = uiLang();
applyStatic();
$ui.onchange = () => {
  setUiLang($ui.value);
  applyStatic();
  for (const ed of editors()) ed.setAttribute("aria-label", t("ed.aria", ed.dataset.lang));
  for (const ed of editors()) for (const d of ed.children) applyStatus(ed, d);
  connState(lastConn);
  buildFmt();
  renderAll();
  if (hist.open) { $hist.replaceChildren(); renderHist(); renderPreview(); }
};

function connState(s) {
  lastConn = s;
  const box = document.getElementById("summary");
  if (s === "open") { notice("conn", null); renderSummary(); return; }
  if (!loaded) box.replaceChildren(Object.assign(document.createElement("span"), { textContent: t("connecting") }));
  if (s === "expired") {
    noticeAction("conn", t("conn.expired"), "warn", t("conn.expiredBtn"), reloadForLogin);
  } else if (s === "offline") {
    noticeAction("conn", t("conn.offline"), "warn", t("conn.offlineBtn"), () => sync.retryNow());
  } else if (loaded) {
    notice("conn", t("conn.reconnecting"), "warn");
  }
  renderSummary();
}

applySide();
{
  const r = route();
  mode = r.home ? "home" : "doc";
  wantTab = r.home ? null : r.tab;
}
renderAll();
sync = connect({
  tab: () => mode === "home" ? "home" : (wantTab || curTab || ""),
  onState: connState,
  onDocs(list) {
    docs = list;
    if (mode === "home") loadTrash();
    renderTitle();
    if (mode === "home") renderHome(); else renderTabs();
  },
  onSnapshot(m) {
    if (mode !== "doc") return;                       // went back to the list meanwhile
    if (curTab && m.tab !== curTab) { leaveEditors(); if (hist.open && m.doc !== curDoc) closeHistory(false); }
    if (m.doc !== curDoc) { peers = []; renderPeers(); }
    curTab = m.tab; curDoc = m.doc; wantTab = m.tab; you = m.you || you;
    remember(m.doc, m.tab);
    const want = tabHref(m.tab);
    if (location.hash !== want) history.replaceState(null, "", want);
    loaded = true;
    limits = m.limits || limits;
    blocks = m.blocks;
    blocksById = new Map(blocks.map(b => [b.id, b]));
    status = new Map(Object.entries(m.status || {}));
    document.getElementById("btn-export").hidden = false;
    renderAll();
    if (hist.open) loadVersions();
    if (pendingJump) { const id = pendingJump; pendingJump = null; requestAnimationFrame(() => jumpTo(id)); }
    else if (focusTitle) { focusTitle = false; $title.focus(); $title.select(); }
  },
  onUpsert(id, d, tab) {
    if (tab && tab !== curTab) return;
    const old = blocksById.get(id);
    if (old) old.d = d;
    else { const b = { id, d }; blocks.push(b); blocksById.set(id, b); }
    if (!old || old.d.order !== d.order) blocks.sort((a, b) => (a.d.order - b.d.order) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    render();
  },
  onDelete(id, tab) {
    if (tab && tab !== curTab) return;
    if (!blocksById.has(id)) return;
    blocksById.delete(id);
    blocks = blocks.filter(b => b.id !== id);
    status.delete(id);
    render();
  },
  onStatus(id, st, tab) {
    if (tab && tab !== curTab) return;
    if (st.busy || st.fail) status.set(id, st); else status.delete(id);
    refreshStatus();
  },
  onPresence,
  onVersions(doc) { if (hist.open && doc === curDoc) loadVersions(); if (mode === "home") loadTrash(); },
  onGone() {
    if (mode !== "doc") return;
    flashNotice("gone", t("doc.gone"), "warn", 8000);
    goHome();
  },
  onError: onServerError,
  onAck: renderSummary,
});
