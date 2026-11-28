import { LANGS, ALL, parse, continuation, norm, textOf, verOf, lineOf, needsTranslation, imageOf, imageBody } from "./line.mjs";
import { zip } from "./zip.mjs";
import { connect } from "./sync.mjs";
import { parseInline, toggleWrap, insertLink, linkUrlAt } from "./inline.mjs";
import { t, uiLang, setUiLang, applyStatic } from "./i18n.mjs";

let sync = null;
let blocks = [];               // [{id, d}] sorted by order
let blocksById = new Map();
let loaded = false, composing = false;
let status = new Map();        // id -> {busy: ver|null, fail: {ver, msg}|null}, from the server
let limits = { maxLineChars: 500, maxImageBytes: 5 * 1024 * 1024 };
let builtFor = "";
let idleTimer = 0;

/* ---------- settings (per viewer) ---------- */
const settings = { idle: 5000 };
try { Object.assign(settings, JSON.parse(localStorage.getItem("sangengo:settings") || "{}")); } catch {}
const $idle = document.getElementById("opt-idle");
$idle.value = String(settings.idle);
function saveSettings() { try { localStorage.setItem("sangengo:settings", JSON.stringify(settings)); } catch {} }
$idle.onchange = () => { settings.idle = Number($idle.value); saveSettings(); };

/* ---------- view routing ---------- */
function currentView() {
  const h = location.hash.slice(1);
  return ["ja", "en", "zh", "all"].includes(h) ? h : "ja";
}
function columns() { const v = currentView(); return v === "all" ? ALL : [v]; }
window.addEventListener("hashchange", () => render());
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

/* ---------- helpers ---------- */
const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const editors = () => [...document.querySelectorAll(".ed")];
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
const INLINE_TAG = { strong: "strong", em: "em", del: "del", code: "code", link: "span" };
function inlineNodes(body) {
  return parseInline(body).map(tok => {
    if (tok.type === "text") return document.createTextNode(tok.text);
    const el = document.createElement(INLINE_TAG[tok.type]);
    el.className = "il il-" + tok.type;
    if (tok.type === "link") el.title = t("link.open");
    const mark = t => { const m = document.createElement("span"); m.className = "im"; m.textContent = t; return m; };
    el.append(mark(tok.open), document.createTextNode(tok.inner), mark(tok.close));
    return el;
  });
}

/* an image line: its Markdown text (shown only while the line is active, so it can be deleted) and the image */
function imageNodes(name, body) {
  const src = document.createElement("span");
  src.className = "imsrc"; src.textContent = body;
  const im = document.createElement("img");
  im.className = "pimg"; im.alt = ""; im.draggable = false; im.contentEditable = "false";
  im.addEventListener("load", () => syncHeights(), { once: true });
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
const FORMAT_KEYS = { b: "**", i: "*", x: "~~", "`": "`", k: "link" };
function onFormatKey(ed, e) {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.isComposing) return false;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const what = FORMAT_KEYS[k];
  if (!what || (k === "x") !== e.shiftKey && k !== "`") return false;
  e.preventDefault();
  const c = selectionInfo(ed);
  if (!c) return true;
  const text = norm(c.div.textContent);
  const pre = parse(text).pre.length;
  const a = Math.max(pre, c.a), b = Math.max(a, c.b);          // never wrap the line marker
  const r = what === "link" ? insertLink(text, a, b) : toggleWrap(text, a, b, what);
  renderBlock(c.div, r.text);
  placeSelection(c.div, r.a, r.b);
  changed(ed);
  return true;
}

/* Ctrl+click (⌘+click on a Mac) on a [text](url) link opens it in a new tab.
   The link is found from the text and the click position, so it also works on the line being
   edited (not rendered yet). Only http, https and mailto are opened. */
function safeUrl(u) {
  try { const x = new URL(u); return ["http:", "https:", "mailto:"].includes(x.protocol) ? x.href : null; } catch { return null; }
}
function onLinkClick(ed, e) {
  if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return;
  const c = caretInfo(ed);
  if (!c) return;
  const url = safeUrl(linkUrlAt(norm(c.div.textContent), c.off) || "");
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
    if (onFormatKey(ed, e)) return;
    if (e.key === "Tab" && !e.isComposing) onTab(ed, e);
  });
  ed.addEventListener("click", e => onLinkClick(ed, e));
  ed.addEventListener("mousedown", e => {               // a click on an image puts the caret on its line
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
  if (!sync) return;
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
  sync.commit(id, lang, text, known ? undefined : orderFor(div));
  renderSummary();
}

const ERRORS = { quota_exceeded: "quota", line_too_long: "long", rate_limited: "rate", queue_full: "rate" };
function onServerError(code) {
  const key = ERRORS[code] || "write", text = t("err." + (ERRORS[code] ? code : "write"));
  notice(key, text, "err");
  setTimeout(() => notice(key, null), 8000);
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

/* ---------- render ---------- */
function buildSheets() {
  const cols = columns();
  for (const ed of editors()) setActive(ed, null);       // commits whatever was being edited
  const box = document.getElementById("sheets");
  box.className = "sheets" + (cols.length > 1 ? " multi" : " single");
  box.style.setProperty("--cols", cols.length);
  box.replaceChildren(...cols.map(l => {
    const sheet = document.createElement("section");
    sheet.className = "sheet";
    const head = document.createElement("div");
    head.className = "sheet-head";
    head.innerHTML = `<span class="dot ${l}"></span>`;
    const name = document.createElement("b"); name.textContent = LANGS[l].label;
    head.append(name);
    const page = document.createElement("div");
    page.className = "page";
    page.append(makeEditor(l));
    sheet.append(head, page);
    return sheet;
  }));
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
  const key = columns().join(",");
  document.querySelectorAll("#tabs a").forEach(a => {
    if (a.dataset.view === currentView()) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  if (builtFor !== key) { builtFor = key; buildSheets(); }
  for (const ed of editors()) renderEditor(ed);
  renderSummary();
  syncHeights();
}

/* in the 3-language view, the same line starts at the same height on every sheet */
function syncHeights() {
  const eds = editors();
  const all = eds.flatMap(ed => [...ed.children]);
  all.forEach(d => { d.style.minHeight = ""; });
  if (eds.length < 2 || matchMedia("(max-width: 720px)").matches) return;
  const groups = new Map();
  for (const d of all) {
    if (!blocksById.has(d.dataset.id)) continue;
    if (!groups.has(d.dataset.id)) groups.set(d.dataset.id, []);
    groups.get(d.dataset.id).push(d);
  }
  const heights = [];
  for (const g of groups.values()) if (g.length > 1) heights.push([g, Math.max(...g.map(d => d.getBoundingClientRect().height))]);
  for (const [g, h] of heights) g.forEach(d => { d.style.minHeight = h + "px"; });
}

function renderSummary() {
  const box = document.getElementById("summary");
  if (!loaded) return;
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

/* ---------- export ---------- */
function markdownFor(lang) {
  const lines = blocks.map(b => lineOf(b.d, lang)).filter(t => t.trim());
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
/* .md alone, or a .zip with the .md and an img/ folder when the exported text has images */
document.getElementById("btn-export").onclick = async () => {
  const cols = columns();
  const data = cols.length > 1
    ? cols.map(l => `<!-- ${LANGS[l].label} -->\n\n` + markdownFor(l)).join("\n---\n\n")
    : markdownFor(cols[0]);
  const base = cols.length > 1 ? "minutes-ja-en-zh" : `minutes-${cols[0]}`;
  const imgs = [...new Set(blocks.flatMap(b => cols.map(l => imageOf(textOf(b.d, l))).filter(Boolean)))];
  let blob = new Blob([data], { type: "text/markdown;charset=utf-8" }), name = base + ".md";
  if (imgs.length) {
    const btn = document.getElementById("btn-export");
    btn.disabled = true;
    try {
      const files = [{ name: base + ".md", data: new TextEncoder().encode(data) }];
      for (const n of imgs) {
        const r = await fetch("img/" + n, { credentials: "same-origin", redirect: "manual" });
        if (!r.ok) throw new Error("img");
        files.push({ name: "img/" + n, data: new Uint8Array(await r.arrayBuffer()) });
      }
      blob = new Blob([zip(files)], { type: "application/zip" }); name = base + ".zip";
    } catch {
      notice("export", t("err.img_export"), "err");
      setTimeout(() => notice("export", null), 8000);
      return;
    } finally { btn.disabled = false; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
};

/* ---------- clear all (two-step) ---------- */
function resetClear() {
  const zone = document.getElementById("clear-zone");
  const b = document.createElement("button");
  b.className = "btn danger"; b.type = "button"; b.id = "btn-clear"; b.textContent = t("clear");
  b.onclick = askClear;
  zone.replaceChildren(b);
}
function askClear() {
  const zone = document.getElementById("clear-zone");
  const q = document.createElement("span"); q.style.fontSize = "var(--t-sm)"; q.textContent = t("clear.ask", blocks.length);
  const yes = document.createElement("button"); yes.className = "btn danger"; yes.type = "button"; yes.textContent = t("clear.yes");
  const no = document.createElement("button"); no.className = "btn"; no.type = "button"; no.textContent = t("clear.no");
  yes.onclick = async () => {
    yes.disabled = no.disabled = true;
    const r = await sync.clearAll();
    if (!r.ok) notice("clear", t("clear.failed"), "err");
    else notice("clear", null);
    resetClear();
  };
  no.onclick = resetClear;
  zone.replaceChildren(q, yes, " ", no);
}
document.getElementById("btn-clear").onclick = askClear;

/* ---------- boot ---------- */
function commitAll() { for (const ed of editors()) if (ed._active && dirty(ed._active)) commit(ed, ed._active); }
function reloadForLogin() { commitAll(); location.reload(); }
addEventListener("pagehide", commitAll);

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
  resetClear();
  connState(lastConn);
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

render();
sync = connect({
  onState: connState,
  onSnapshot(m) {
    loaded = true;
    limits = m.limits || limits;
    blocks = m.blocks;
    blocksById = new Map(blocks.map(b => [b.id, b]));
    status = new Map(Object.entries(m.status || {}));
    document.getElementById("btn-export").hidden = false;
    render();
  },
  onUpsert(id, d) {
    const old = blocksById.get(id);
    if (old) old.d = d;
    else { const b = { id, d }; blocks.push(b); blocksById.set(id, b); }
    if (!old || old.d.order !== d.order) blocks.sort((a, b) => (a.d.order - b.d.order) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    render();
  },
  onDelete(id) {
    if (!blocksById.has(id)) return;
    blocksById.delete(id);
    blocks = blocks.filter(b => b.id !== id);
    status.delete(id);
    render();
  },
  onStatus(id, st) {
    if (st.busy || st.fail) status.set(id, st); else status.delete(id);
    refreshStatus();
  },
  onError: onServerError,
  onAck: renderSummary,
});
