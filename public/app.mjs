/* The page: routing, the open tab's sheets, tabs, outline, document list, history, presence.
   Editing itself is in editor.mjs, the toolbar in toolbar.mjs, talking to the server in sync.mjs. */
import { LANGS, ALL, parse, isBlank, numbering, textOf, verOf, lineOf, needsTranslation, imageOf } from "./line.mjs";
import { connect } from "./sync.mjs";
import { headingLink, plainInline, openableUrl } from "./inline.mjs";
import { t, uiLang, setUiLang, applyStatic } from "./i18n.mjs";
import { h } from "./dom.mjs";
import { icon, menu, closeMenu, copyText } from "./ui.mjs";
import { makeEditor, staticLine } from "./editor.mjs";
import { makeToolbar } from "./toolbar.mjs";
import { download } from "./export.mjs";

let sync = null;
let blocks = [];               // [{id, d}] of the open tab, sorted by order
let blocksById = new Map();
let loaded = false;
let eds = [];                   // the sheets on screen, one editor per language
let curEd = null;               // the one the caret was in last
let status = new Map();        // id -> {busy: ver|null, fail: {ver, msg}|null}, from the server
let partial = new Map();       // "id:lang" -> {ver, text}: a translation being written
let limits = { maxLineChars: 10000, maxImageBytes: 5 * 1024 * 1024 };
let builtFor = "";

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
  dropEditors();
  loaded = false; blocks = []; blocksById = new Map(); status = new Map(); partial = new Map(); builtFor = "";
}
/* send whatever was just typed */
function leaveEditors() { for (const ed of eds) ed.flush(); }
function dropEditors() {
  for (const ed of eds) ed.destroy();
  eds = []; curEd = null;
  toolbar?.hide(); toolbar?.update();
}

function applyRoute() {
  const r = route();
  if (VIEWS.includes(location.hash.slice(1)) && r.tab) history.replaceState(null, "", tabHref(r.tab, r.view));
  if (VIEWS.includes(r.view) && r.view !== settings.view) { settings.view = r.view; saveSettings(); }
  if (!r.home && mode === "doc") sync?.view();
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
window.addEventListener("resize", () => heightsSoon());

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
const later = fn => { let q = 0; return () => { if (!q) q = requestAnimationFrame(() => { q = 0; fn(); }); }; };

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
function applyStatus(ed, div, node) {
  const lang = ed.lang, empty = !node.content.size && !node.attrs.name;
  div.classList.remove("is-src", "busy", "stale", "err", "ph", "partial");
  div.removeAttribute("title");
  const b = blocksById.get(div.dataset.id);
  const ph = msg => { div.classList.add("ph"); div.dataset.ph = msg; };
  if (!b || isBlank(b.d)) {
    if (empty && ed.view.state.doc.childCount === 1) ph(LANGS[lang].ph);
    return;
  }
  const d = b.d;
  if (imageOf(textOf(d, d.src))) return;            // images are not translated
  if (d.src === lang) { div.classList.add("is-src"); return; }
  const st = status.get(b.id) || {}, part = partial.get(b.id + ":" + lang);
  if (verOf(d, lang) === d.ver) { div.title = t("st.from", d.src); return; }
  if (part && part.ver === d.ver && empty) {        // the first translation appears as it is written
    div.classList.add("busy", "partial"); div.dataset.ph = part.text;
  } else if (st.busy === d.ver && (!st.langs || st.langs.includes(lang))) {
    div.classList.add("busy"); div.title = t("st.busy", d.src);
    if (empty) ph(t("ph.busy"));
  } else if (st.fail && st.fail.ver === d.ver) {
    div.classList.add("err"); div.title = t("st.fail", failText(st.fail));
    if (empty) ph(t("ph.fail"));
  } else {
    div.classList.add("stale"); div.title = empty ? t("st.waiting") : t("st.stale");
    if (empty) ph(t("ph.waiting"));
  }
}
function refreshStatus() {
  for (const ed of eds) {
    const kids = ed.dom.children;
    ed.view.state.doc.forEach((n, _, i) => { if (kids[i]) applyStatus(ed, kids[i], n); });
  }
  renderSummary();
}
const statusSoon = later(() => { refreshStatus(); heightsSoon(); });

/* ---------- the open tab ---------- */
const sheetHead = l => h("div", { class: "sheet-head" }, h("span", { class: "dot " + l }), h("b", { text: LANGS[l].label }));
const hooksFor = lang => ({
  label: () => t("ed.aria", lang),
  editable: () => loaded && !hist.open,
  pending: id => sync.pending(id),
  send(items) { sync.edits(items); renderSummary(); },
  hold: () => settings.idle || 600_000,               // 0: only when the caret leaves the line
  changed() { statusSoon(); heightsSoon(); outlineSoon(); caretsSoon(); },
  moved(ed) { if (ed.view.hasFocus()) curEd = ed; toolbarSoon(); sendCursorSoon(); },
  loaded() { heightsSoon(); caretsSoon(); },
  openUrl, jump: jumpTo,
  askLink: ed => toolbar.askLink(ed), pickHeading: ed => openPicker(ed), pasteImages,
});
function openUrl(raw) { const url = openableUrl(raw); if (url) window.open(url, "_blank", "noopener,noreferrer"); }
function buildSheets() {
  const cols = columns(), was = curEd && { lang: curEd.lang, sel: curEd.selection(), focus: curEd.view.hasFocus() };
  dropEditors();
  const box = document.getElementById("sheets");
  box.className = "sheets" + (cols.length > 1 ? " multi" : " single");
  box.style.setProperty("--cols", cols.length);
  eds = cols.map(l => makeEditor(l, curTab, LANGS[l].tag, hooksFor(l)));
  box.replaceChildren(...eds.map(ed => h("section", { class: "sheet" }, sheetHead(ed.lang), h("div", { class: "page", onmousedown: e => {
    if (e.target !== e.currentTarget || !ed.view.editable) return;      // the empty part of the paper: write on at the end
    e.preventDefault();
    const last = ed.rows().at(-1);
    ed.select(last.id, 1e9);
  } }, ed.dom))));
  if (was) curEd = eds.find(e => e.lang === was.lang) || null;
}

const byOrder = (a, b) => (a.d.order - b.d.order) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
function render() {
  const key = (curTab || "") + ":" + columns().join(",");
  const view = currentView();
  document.querySelectorAll("#tabs a").forEach(a => {
    a.href = curTab ? tabHref(curTab, a.dataset.view) : "#" + a.dataset.view;
    if (a.dataset.view === view) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  if (mode !== "doc") return;
  if (!loaded) { document.getElementById("sheets").replaceChildren(); renderSummary(); renderOutline(); return; }
  if (builtFor !== key) { builtFor = key; buildSheets(); }
  blocks.sort(byOrder);
  for (const ed of eds) { ed.refresh(); ed.sync(blocks); }
  refreshStatus();
  heightsSoon(); outlineSoon(); caretsSoon(); toolbarSoon();
  if (hist.open && previewKey() !== hist.shown) renderPreview();
}
const renderSoon = later(render);                      // many lines often change at once
const previewKey = () => [hist.v?.id, hist.vtab, columns().join(","), uiLang(), settings.changes].join(":");

/* in the 3-language view, the same line starts at the same height on every sheet */
function syncRows(doms) {
  const all = doms.flatMap(ed => [...ed.children]);
  for (const d of all) if (d.style.minHeight) d.style.minHeight = "";
  if (doms.length < 2 || matchMedia("(max-width: 720px)").matches) return;
  const groups = new Map();
  for (const d of all) {
    if (!d.dataset.id) continue;
    if (!groups.has(d.dataset.id)) groups.set(d.dataset.id, []);
    groups.get(d.dataset.id).push([d, d.getBoundingClientRect().height]);
  }
  for (const g of groups.values()) {
    const max = Math.max(...g.map(x => x[1]));
    for (const [d, hh] of g) if (g.length > 1 && hh < max) d.style.minHeight = max + "px";
  }
}
const heightsSoon = later(() => {
  syncRows(eds.map(e => e.dom));
  if (hist.open) syncRows([...document.querySelectorAll("#preview .ed")]);
  caretsSoon();
});

/* ---------- toolbar ---------- */
const toolbar = makeToolbar(document.getElementById("toolbar"), {
  editor: () => (mode === "doc" && loaded && !hist.open && (eds.includes(curEd) ? curEd : eds[0])) || null,
  askLink: ed => toolbar.askLink(ed), pickHeading: ed => openPicker(ed), jump: jumpTo, openUrl,
  pickImages(ed) {
    const input = h("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", multiple: true });
    input.onchange = () => { if (input.files.length) pasteImages(ed, [...input.files]); };
    input.click();
  },
});
const toolbarSoon = later(() => { toolbar.update(); toolbar.showLink(eds.includes(curEd) ? curEd : null); });

/* ---------- images: uploaded, then each is a line of its own ---------- */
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
async function pasteImages(ed, files) {
  const at = ed.caretLine();
  notice("img", t("img.uploading"));
  const names = [];
  let err = null;
  for (const f of files) {
    const r = await uploadImage(f);
    if (r.name) names.push(r.name); else err = err || r.code;
  }
  notice("img", null);
  if (err) flashNotice("imgerr", err === "img_too_big" ? t("err.img_too_big", Math.round(limits.maxImageBytes / 1048576)) : t("err." + err), "err", 8000);
  if (names.length && eds.includes(ed)) ed.insertImages(names, at);
}

function renderSummary() {
  const box = document.getElementById("summary");
  if (!loaded || mode !== "doc") { if (mode === "home" && sync?.state() === "open") box.replaceChildren(); return; }
  const waiting = blocks.filter(b => needsTranslation(b.d)).length, failed = [...status.values()].some(s => s.fail);
  const busy = [...status.values()].filter(s => s.busy).length;
  box.replaceChildren();
  const span = (html, cls) => { const s = document.createElement("span"); if (cls) s.className = cls; s.innerHTML = html; box.append(s); return s; };
  span(t("sum.lines", blocks.filter(b => !isBlank(b.d)).length));
  span(t("sum.busy", busy));
  const w = span(t("sum.waiting", waiting), waiting ? "pending" : "");
  if (failed && sync.state() === "open") {
    const btn = document.createElement("button");
    btn.className = "btn small"; btn.type = "button"; btn.textContent = t("sum.retry");
    btn.onclick = retryAll;
    w.append(" ", btn);
  }
  const unsent = sync.pendingCount();
  if (unsent) span(t("sum.unsent", unsent), "pending");
}

/* ---------- jumping to a heading ---------- */
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const divsOf = id => eds.map(ed => [...ed.dom.children].find(d => d.dataset.id === id)).filter(Boolean);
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

/* the outline's link button: copy [heading](#id), to paste anywhere in this document */
async function copyHeadingLink(target, label) {
  const ok = await copyText(headingLink(label || t("outline.untitled"), target));
  flashNotice("hlink", ok ? t("outline.copied") : t("outline.copyFailed"), ok ? "" : "warn", 4000);
}
/* Ctrl+Shift+K: pick a heading from any tab of this document; the selected text (or the heading's own) becomes a link to it */
let picker = null;
async function openPicker(ed) {
  closePicker();
  const r = await sync.call("headings", { doc: curDoc });
  if (!r.ok) { callFailed(r); return; }
  if (!eds.includes(ed)) return;
  const lang = ed.lang;
  const tabTitle = id => docOf(curDoc)?.tabs.find(x => x.id === id)?.title || "";
  // the open tab from the screen (it may have headings not saved yet), the others from the server
  const here = headingsOf(ed).map(x => ({ tab: curTab, ...x }));
  const others = r.data.filter(x => x.tab !== curTab)
    .map(x => ({ tab: x.tab, id: x.id, lvl: x.pre.trim().length, text: plainInline(x.t[lang] || x.t.ja || x.t.en || x.t.zh || "").trim() }));
  const order = new Map((docOf(curDoc)?.tabs || []).map((x, i) => [x.id, i]));
  const all = [...here, ...others].sort((p, q) => (order.get(p.tab) ?? 0) - (order.get(q.tab) ?? 0));
  let sel = 0, shown = all;
  const input = h("input", { class: "pk-q", type: "search", placeholder: t("pick.ph"), "aria-label": t("pick.ph") });
  const list = h("ul", { class: "pk-list", role: "listbox" });
  const choose = x => {
    closePicker();
    const { from, to, empty } = ed.view.state.selection;
    ed.setLink(from, to, "#" + x.id, empty ? x.text || t("outline.untitled") : null);
  };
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
    else if (e.key === "Escape") { e.preventDefault(); closePicker(); ed.focus(); }
  });
  picker = h("div", { class: "picker", role: "dialog", "aria-label": t("pick.title") }, h("div", { class: "pk-h", text: t("pick.title") }), input, list);
  document.body.append(picker);
  const rect = ed.view.coordsAtPos(ed.view.state.selection.from);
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
  else { settings.side = !settings.side; saveSettings(); applySide(); heightsSoon(); }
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
      h("div", { class: "tab-row" }, icon("tab", "tab-ico"), name, more),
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
const headingsOf = ed => ed ? ed.rows().filter(x => /^h/.test(x.node.attrs.kind)).map(x => ({ id: x.id, lvl: Number(x.node.attrs.kind[1]), text: x.node.textContent.trim() })) : [];
const outlineSoon = later(renderOutline);
function renderOutline() {
  const box = document.getElementById("outline");
  if (!box) return;
  const items = headingsOf(eds[0]);
  // rebuilt only when it changed, so a click on it is never lost to a rebuild while typing
  const sig = JSON.stringify([curTab, loaded, uiLang(), currentView(), items.map(x => [x, blocksById.has(x.id)])]);
  if (box._sig === sig) { markOutline(); return; }
  box._sig = sig;
  if (!items.length) { box.replaceChildren(h("li", { class: "ol-empty", text: loaded ? t("outline.empty") : "" })); return; }
  box.replaceChildren(...items.map(({ id, text, lvl }) => {
    const saved = blocksById.has(id);
    return h("li", { class: "ol-item lv" + Math.min(4, lvl), dataset: { id } },
      h("a", { href: tabHref(curTab), class: "ol-link" + (text ? "" : " empty"), text: text || t("outline.untitled"),
        onclick: e => { e.preventDefault(); jumpTo(id); } }),
      saved ? h("button", { type: "button", class: "icon ol-ins", title: t("outline.copy"), "aria-label": t("outline.copy") + ": " + (text || ""),
        onmousedown: e => e.preventDefault(),            // keep the caret where it is in the text
        onclick: () => copyHeadingLink(id, text) }, icon("link")) : null);
  }));
  markOutline();
}
/* the heading of the part on screen is marked in the outline */
function markOutline() {
  const box = document.getElementById("outline");
  if (!box) return;
  const top = (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--head-h")) || 0) + 24;
  let cur = null;
  const byId = new Map(eds[0] ? [...eds[0].dom.children].map(d => [d.dataset.id, d]) : []);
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
  for (const ed of eds) ed.refresh();
  toolbarSoon();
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
  const rows = diff.rows.filter(row => row.st !== "del" || show);
  const sheets = h("div", { class: "sheets " + (cols.length > 1 ? "multi" : "single"), style: `--cols:${cols.length}` }, cols.map(l => {
    const ed = h("div", { class: "ed ro" + (show ? " diff" : ""), lang: LANGS[l].tag, dataset: { lang: l } });
    const nums = numbering(rows.map(({ r }) => { const p = parse(lineOf(r.d, l)); return { kind: p.kind, lvl: p.lvl, num: parseInt(p.mark, 10) || 1 }; }));
    rows.forEach((row, i) => {
      const r = row.r, div = staticLine(lineOf(r.d, l), r.id + (row.st === "del" ? "-del" : ""), nums[i]);
      if (r.d.src === l && cols.length > 1 && row.st !== "del") div.classList.add("is-src");
      if (show && row.st !== "same") {
        div.classList.add("df-" + row.st);
        const tip = [row.st === "del" ? t("hist.deletedLine") : null, row.old ? t("hist.before", plainInline(textOf(row.old, l))) : null, row.st !== "del" && r.d.by ? t("hist.by", r.d.by) : null];
        div.title = tip.filter(Boolean).join("\n");
      }
      ed.append(div);
    });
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
    if (!isBlank(r.d)) n.del++;
  }
  const rows = [...(ghosts.get("") || [])];
  for (const r of lines) {
    const o = old.get(r.id);
    if (!o) { rows.push({ st: "add", r }); if (!isBlank(r.d)) n.add++; }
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
    const ed = eds.find(e => e.view.hasFocus()), c = ed?.selection();
    const cur = c && { id: c.id, lang: ed.lang, a: c.a, b: c.b };
    const key = JSON.stringify(cur || null);
    if (key === cursorSent) return;
    cursorSent = key;
    sync.cursor(cur);
  }, 200);
}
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
/* text offset -> [node, offset] inside a line */
function pointAt(div, n) {
  const w = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
  let x, left = n;
  while ((x = w.nextNode())) { if (left <= x.length) return [x, left]; left -= x.length; }
  return [div, 0];
}
function textRects(div, a, b) {
  const r = document.createRange();
  try { r.setStart(...pointAt(div, a)); r.setEnd(...pointAt(div, b)); } catch { return []; }
  return [...r.getClientRects()].filter(x => x.width > 0 || a === b);
}
function caretRect(div, off) {
  const x = div.textContent ? textRects(div, off, off)[0] : null;
  if (x?.height) return x;
  const d = div.getBoundingClientRect(), st = getComputedStyle(div);
  return { left: d.left + parseFloat(st.paddingLeft), top: d.top, height: parseFloat(st.lineHeight) || 24 };
}
function drawCarets() {
  for (const el of document.querySelectorAll("#sheets .carets")) el.remove();
  if (mode !== "doc" || hist.open) return;
  const here = peers.filter(p => p.tab === curTab && p.cursor);
  if (!here.length) return;
  for (const ed of eds) {
    const page = ed.dom.parentNode;
    const base = page.getBoundingClientRect();
    const layer = h("div", { class: "carets", "aria-hidden": "true" });
    const byId = new Map([...ed.dom.children].map(d => [d.dataset.id, d]));
    for (const p of here) {
      const div = byId.get(p.cursor.id);
      if (!div) continue;
      const c = colorOf(p.name);
      if (p.cursor.lang !== ed.lang) {              // another language: mark the line only
        const d = div.getBoundingClientRect();
        layer.append(h("div", { class: "rbar", style: `--c:${c};left:${d.left - base.left + 2}px;top:${d.top - base.top}px;height:${d.height}px`, title: p.name }));
        continue;
      }
      const len = div.textContent.length;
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
const exportFailed = () => flashNotice("export", t("err.img_export"), "err", 8000);
/* in a document: the open tab, in the languages on screen */
document.getElementById("btn-export").onclick = e => {
  const d = docOf(curDoc), tb = d?.tabs.find(x => x.id === curTab);
  const title = d ? (d.tabs.length > 1 ? `${d.title}-${tb?.title || ""}` : d.title) : "minutes";
  download(title, [{ title: tb?.title || "", lines: blocks }], columns(), e.currentTarget, exportFailed);
};
/* from the document list: every tab, in the language last used (all three when that was the 3-language view) */
async function downloadDoc(id) {
  const r = await sync.call("docData", { doc: id });
  if (!r.ok) return callFailed(r);
  const v = settings.view;
  download(r.data.title, r.data.tabs, v === "all" ? ALL : [v], null, exportFailed);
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
function reloadForLogin() { leaveEditors(); location.reload(); }
addEventListener("pagehide", leaveEditors);
document.addEventListener("visibilitychange", () => { if (document.hidden) leaveEditors(); });      // phones may never fire pagehide

/* the sticky sidebar and history panel start below the header, whatever its height */
const $header = document.querySelector("header");
new ResizeObserver(() => {
  const st = document.documentElement.style;
  st.setProperty("--head-h", $header.offsetHeight + "px");
  st.setProperty("--tb-top", document.getElementById("toolbar").offsetTop + "px");
}).observe($header);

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
  connState(lastConn);
  toolbar.build();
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
  langs: columns,
  onState: connState,
  onDocs(list) {
    docs = list;
    if (mode === "home") loadTrash();
    renderTitle();
    if (mode === "home") renderHome(); else renderTabs();
  },
  onSnapshot(m) {
    if (mode !== "doc") return;                       // went back to the list meanwhile
    if (curTab && m.tab !== curTab) { dropEditors(); builtFor = ""; if (hist.open && m.doc !== curDoc) closeHistory(false); }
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
    partial = new Map();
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
    for (const l of ALL) if (verOf(d, l) === d.ver) partial.delete(id + ":" + l);
    renderSoon();
  },
  onDelete(id, tab) {
    if (tab && tab !== curTab) return;
    if (!blocksById.has(id)) return;
    blocksById.delete(id);
    blocks = blocks.filter(b => b.id !== id);
    status.delete(id);
    renderSoon();
  },
  onOrder(orders, tab) {
    if (tab !== curTab) return;
    for (const b of blocks) if (orders[b.id] !== undefined) b.d = { ...b.d, order: orders[b.id] };
    renderSoon();
  },
  onPartial(m) {
    if (m.tab !== curTab) return;
    partial.set(m.id + ":" + m.lang, { ver: m.ver, text: plainInline(m.text) });
    statusSoon();
  },
  onStatus(id, st, tab) {
    if (tab && tab !== curTab) return;
    if (st.busy || st.fail) status.set(id, st); else status.delete(id);
    statusSoon();
  },
  onPresence,
  onVersions(doc) { if (hist.open && doc === curDoc) loadVersions(); if (mode === "home") loadTrash(); },
  onGone() {
    if (mode !== "doc") return;
    flashNotice("gone", t("doc.gone"), "warn", 8000);
    goHome();
  },
  onError: onServerError,
  onAck: renderSoon,
});
