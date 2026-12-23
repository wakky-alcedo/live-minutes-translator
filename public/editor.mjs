/* The text editor of one language sheet, on ProseMirror. What you see is formatted text: the
   Markdown markers exist only in what is stored (toText / fromText), never on screen.
   A document is a flat list of lines, each with the id it has on the server:
     line  {id, kind: p|h1…h6|ul|ol|task|quote, lvl, num, delim, done}  text with marks
     image {id, name}
   Local edits go out as a diff against `base` (what the server has); remote edits come in through
   sync(blocks), outside the undo history, so Ctrl+Z only ever undoes this person's own edits. */
import { EditorState, Plugin, TextSelection, NodeSelection, Selection, EditorView, Schema, Fragment, Slice,
  history, undo, redo, undoDepth, redoDepth, closeHistory, keymap, baseKeymap, toggleMark, InputRule, inputRules, undoInputRule } from "./vendor/prosemirror.mjs";
import { parse, norm, imageOf, imageBody, lineOf, isList, numbering, MAX_LVL } from "./line.mjs";
import { toRuns, fromRuns, headingTarget, openableUrl, COLORS } from "./inline.mjs";

const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

/* ---------- schema ---------- */
const LINE = { id: { default: "" }, kind: { default: "p" }, lvl: { default: 0 }, num: { default: 1 }, delim: { default: "." }, done: { default: false } };
const colorClass = el => COLORS.find(c => el.classList.contains("c-" + c));
export const schema = new Schema({
  nodes: {
    doc: { content: "(line | image)+" },
    line: { content: "text*", attrs: LINE, defining: true, parseDOM: [{ tag: "div" }, { tag: "p" }], toDOM: () => ["div", { class: "blk" }, 0] },
    image: { attrs: { id: { default: "" }, name: {} }, atom: true, draggable: false, selectable: true, toDOM: n => ["div", { class: "blk has-img" }, ["img", { src: "img/" + n.attrs.name }]] },
    text: {},
  },
  marks: {                                               // outermost first
    link: { attrs: { href: {} }, inclusive: false, parseDOM: [{ tag: "[data-href]", getAttrs: e => ({ href: e.dataset.href }) }],
      toDOM: m => ["span", { class: "il il-link" + (headingTarget(m.attrs.href) ? " il-hlink" : ""), "data-href": m.attrs.href }, 0] },
    color: { attrs: { color: {} }, parseDOM: [{ tag: "span", getAttrs: e => { const color = colorClass(e); return color ? { color } : false; } }],
      toDOM: m => ["span", { class: `il il-color c-${m.attrs.color}` }, 0] },
    mark: { parseDOM: [{ tag: "mark" }], toDOM: () => ["mark", { class: "il il-mark" }, 0] },
    del: { parseDOM: [{ tag: "del" }, { tag: "s" }, { tag: "strike" }], toDOM: () => ["del", { class: "il il-del" }, 0] },
    strong: { parseDOM: [{ tag: "strong" }, { tag: "b" }], toDOM: () => ["strong", { class: "il il-strong" }, 0] },
    em: { parseDOM: [{ tag: "em" }, { tag: "i" }], toDOM: () => ["em", { class: "il il-em" }, 0] },
    code: { inclusive: false, parseDOM: [{ tag: "code" }], toDOM: () => ["code", { class: "il il-code" }, 0] },
  },
});
const { line: Line, image: Image } = schema.nodes;
const M = schema.marks;

/* ---------- stored Markdown <-> lines ---------- */
const inlineOf = body => toRuns(body).map(r => schema.text(r.text, r.marks.map(m => M[m.type].create(m))));
export function attrsOf(p) {
  if (!p.mark) return { kind: "p", lvl: 0 };
  if (p.mark[0] === "#") return { kind: "h" + p.mark.trim().length, lvl: p.lvl };
  if (p.kind === "ol") return { kind: "ol", lvl: p.lvl, num: parseInt(p.mark, 10), delim: p.mark.trim().at(-1) };
  if (p.kind === "task") return { kind: "task", lvl: p.lvl, done: /x/i.test(p.mark) };
  return { kind: p.kind, lvl: p.lvl };
}
export function fromText(text, id) {
  const p = parse(text), img = imageOf(p.body);
  if (img) return Image.create({ id, name: img });
  return Line.create({ id, ...attrsOf(p) }, inlineOf(p.body));
}
const preOf = a => "  ".repeat(a.lvl) + (a.kind[0] === "h" ? "#".repeat(Number(a.kind[1])) + " " : { p: "", ul: "- ", quote: "> ", ol: `${a.num}${a.delim} `, task: a.done ? "- [x] " : "- [ ] " }[a.kind]);
const texts = new WeakMap();                              // nodes never change, so their text can be kept
export function toText(node) {
  let s = texts.get(node);
  if (s === undefined) {
    if (node.type === Image) s = imageBody(node.attrs.name);
    else {
      const runs = [];
      node.forEach(c => runs.push({ text: norm(c.text), marks: c.marks.map(m => ({ type: m.type.name, ...m.attrs })) }));
      s = (node.attrs.kind === "p" ? "" : preOf(node.attrs)) + fromRuns(runs);
    }
    texts.set(node, s);
  }
  return s;
}
const canon = text => toText(fromText(text, ""));         // the stored text as this editor would write it

/* ---------- commands ---------- */
const lineAt = $pos => $pos.depth ? { node: $pos.node(1), pos: $pos.before(1) } : null;
const isLine = n => n?.type === Line;
/* the lines the selection touches: [{node, pos}] */
function selectedLines(state) {
  const out = [];
  const { from, to } = state.selection;
  state.doc.nodesBetween(from, to, (node, pos) => { if (isLine(node)) out.push({ node, pos }); return false; });
  if (out.length > 1 && to === out.at(-1).pos + 1) out.pop();           // selected up to the very start of the last line
  return out;
}
const setAttrs = (tr, pos, node, a) => tr.setNodeMarkup(pos, null, { ...node.attrs, ...a });

export const setKind = (kind, toggle = false) => (state, dispatch) => {
  const ls = selectedLines(state);
  if (!ls.length) return false;
  const off = toggle && ls.every(l => l.node.attrs.kind === kind);
  if (dispatch) {
    const tr = state.tr;
    for (const { node, pos } of ls) setAttrs(tr, pos, node, { kind: off ? "p" : kind, num: 1, done: false, lvl: isList(kind) && !off && isList(node.attrs.kind) ? node.attrs.lvl : 0 });
    dispatch(tr.setStoredMarks(state.storedMarks).scrollIntoView());
  }
  return true;
};
/* deeper / shallower: the selected list items, each with the items nested under it */
export const indent = by => (state, dispatch) => {
  const ls = selectedLines(state).filter(l => isList(l.node.attrs.kind));
  if (!ls.length) return false;
  const all = new Map(ls.map(l => [l.pos, l.node]));
  const last = ls.at(-1);
  for (let i = state.doc.resolve(last.pos).index() + 1, pos = last.pos + last.node.nodeSize; i < state.doc.childCount; i++) {
    const n = state.doc.child(i);
    if (!isLine(n) || !isList(n.attrs.kind) || n.attrs.lvl <= last.node.attrs.lvl) break;
    all.set(pos, n); pos += n.nodeSize;
  }
  if (by < 0 && ls.every(l => l.node.attrs.lvl === 0)) return true;
  if (by > 0 && [...all.values()].some(n => n.attrs.lvl >= MAX_LVL)) return true;
  if (dispatch) {
    const tr = state.tr;
    for (const [pos, node] of all) setAttrs(tr, pos, node, { lvl: Math.max(0, node.attrs.lvl + by), ...(by > 0 ? { num: 1 } : {}) });
    dispatch(tr.scrollIntoView());
  }
  return true;
};
export const setColor = color => (state, dispatch) => {
  const { from, to, empty } = state.selection;
  if (dispatch) {
    const tr = state.tr;
    if (empty) { tr.removeStoredMark(M.color); if (color) tr.addStoredMark(M.color.create({ color })); }
    else { tr.removeMark(from, to, M.color); if (color) tr.addMark(from, to, M.color.create({ color })); }
    dispatch(tr);
  }
  return true;
};
export const toggle = name => toggleMark(M[name]);
export const clearFormat = (state, dispatch) => {
  const { from, to, empty } = state.selection;
  if (dispatch) {
    const tr = state.tr;
    for (const k of Object.keys(M)) if (k !== "link") { if (empty) tr.removeStoredMark(M[k]); else tr.removeMark(from, to, M[k]); }
    dispatch(tr);
  }
  return true;
};
export { undo, redo };

function enter(state, dispatch) {
  const tr = state.tr;
  if (state.selection instanceof NodeSelection) {
    const at = state.selection.to;
    if (dispatch) { tr.insert(at, Line.create({ id: rid() })); dispatch(tr.setSelection(TextSelection.create(tr.doc, at + 1)).scrollIntoView()); }
    return true;
  }
  if (!state.selection.empty) tr.deleteSelection();
  const $c = tr.selection.$from, cur = lineAt($c);
  if (!cur || !isLine(cur.node)) return false;
  const a = cur.node.attrs, keeps = isList(a.kind) || a.kind === "quote", size = cur.node.content.size;
  if (!size && a.kind !== "p") {                          // an empty item steps out: one level, then to plain text
    if (dispatch) dispatch(setAttrs(tr, cur.pos, cur.node, keeps && a.lvl > 0 ? { lvl: a.lvl - 1, num: 1 } : { kind: "p", lvl: 0 }).scrollIntoView());
    return true;
  }
  const next = keeps ? { ...a, id: rid(), done: false } : { ...LINE_DEFAULTS, id: rid() };
  if (!$c.parentOffset && size) {                          // caret before the text: an empty line above; the text keeps its id
    if (dispatch) dispatch(tr.insert(cur.pos, Line.create(next)).scrollIntoView());
    return true;
  }
  if (!keeps && $c.parentOffset < size) next.kind = a.kind;    // a heading cut in two stays a heading
  if (dispatch) {
    const marks = state.storedMarks || $c.marks();
    tr.split($c.pos, 1, [{ type: Line, attrs: next }]);
    if (keeps || a.kind === "p") tr.setStoredMarks(marks.filter(m => m.type.spec.inclusive !== false));
    dispatch(tr.scrollIntoView());
  }
  return true;
}
const LINE_DEFAULTS = Object.fromEntries(Object.entries(LINE).map(([k, v]) => [k, v.default]));

/* two neighbouring lines become one; the first keeps its id and kind, unless it was empty */
function join(state, dispatch, prev, cur) {
  if (!dispatch) return true;
  const tr = state.tr;
  if (!isLine(prev.node)) { dispatch(tr.setSelection(NodeSelection.create(tr.doc, prev.pos))); return true; }
  if (!isLine(cur.node)) { dispatch(tr.setSelection(NodeSelection.create(tr.doc, cur.pos))); return true; }
  if (!prev.node.content.size) tr.delete(prev.pos, prev.pos + prev.node.nodeSize);
  else tr.join(cur.pos);
  dispatch(tr.scrollIntoView());
  return true;
}
function backspace(state, dispatch) {
  const { $from, empty } = state.selection;
  if (!empty || !$from.depth || $from.parentOffset) return false;
  const cur = lineAt($from), a = cur.node.attrs, i = $from.index(0);
  if (isList(a.kind) || a.kind === "quote" || (!i && a.kind !== "p")) {        // outdent, then back to plain text
    if (dispatch) dispatch(setAttrs(state.tr, cur.pos, cur.node, isList(a.kind) && a.lvl > 0 ? { lvl: a.lvl - 1 } : { kind: "p", lvl: 0 }));
    return true;
  }
  if (!i) return true;
  const node = state.doc.child(i - 1);
  return join(state, dispatch, { node, pos: cur.pos - node.nodeSize }, cur);
}
function del(state, dispatch) {
  const { $from, empty } = state.selection;
  if (!empty || !$from.depth || $from.parentOffset < $from.parent.content.size) return false;
  const cur = lineAt($from), i = $from.index(0);
  if (i + 1 >= state.doc.childCount) return true;
  return join(state, dispatch, cur, { node: state.doc.child(i + 1), pos: cur.pos + cur.node.nodeSize });
}
const toggleDone = (view, pos, node) => view.dispatch(setAttrs(view.state.tr, pos, node, { done: !node.attrs.done }));

/* ---------- typing Markdown still works: it turns into formatting ---------- */
function blockRule(re, attrs, kinds = ["p"]) {
  return new InputRule(re, (state, m, start, end) => {
    const $s = state.doc.resolve(start), cur = lineAt($s);
    if (!cur || !isLine(cur.node) || !kinds.some(k => cur.node.attrs.kind.startsWith(k))) return null;
    return setAttrs(state.tr.delete(start, end), cur.pos, cur.node, attrs(m, cur.node.attrs));
  });
}
function markRule(re, type, attrs = () => null) {          // re: (open)(text)(close)
  return new InputRule(re, (state, m, start, end) => {
    const extra = m[0].length - (end - start);             // the character being typed is not in the document yet
    const at = end - (m[3].length - extra), from = start + (m[0].length - m[1].length - m[2].length - m[3].length);
    if (state.doc.rangeHasMark(from, end, M.code)) return null;
    const tr = state.tr;
    tr.delete(at, end).delete(from, from + m[1].length);
    const to = at - m[1].length;
    return tr.addMark(from, to, type.create(attrs(m))).removeStoredMark(type);
  });
}
const rules = inputRules({ rules: [
  blockRule(/^([#＃]{1,6})[ \u3000]$/, m => ({ kind: "h" + m[1].length, lvl: 0 }), ["p", "h"]),
  blockRule(/^[-*+・][ \u3000]$/, () => ({ kind: "ul" })),
  blockRule(/^(\d{1,3})([.)])[ \u3000]$/, m => ({ kind: "ol", num: Number(m[1]), delim: m[2] })),
  blockRule(/^\[([ xX]?)\] $/, (m, a) => ({ kind: "task", done: /x/i.test(m[1]), lvl: a.lvl }), ["p", "ul"]),
  blockRule(/^[>＞][ \u3000]$/, () => ({ kind: "quote" })),
  markRule(/(\*\*)([^*\s](?:[^*]*[^*\s])?)(\*\*)$/, M.strong),
  markRule(/(?:^|[^*])(\*)([^*\s](?:[^*]*[^*\s])?)(\*)$/, M.em),
  markRule(/(~~)([^~\s](?:[^~]*[^~\s])?)(~~)$/, M.del),
  markRule(/(==)([^=\s](?:[^=]*[^=\s])?)(==)$/, M.mark),
  markRule(/(`)([^`]+)(`)$/, M.code),
  markRule(/(\[)([^[\]]+)(\]\([^()\s]+\))$/, M.link, m => ({ href: m[3].slice(2, -1) })),
] });

/* every line has an id, and no two the same (a copied line gets a new one) */
const ids = new Plugin({
  appendTransaction(trs, old, state) {
    if (!trs.some(t => t.docChanged)) return null;
    const seen = new Set();
    let tr = null;
    state.doc.forEach((n, pos) => {
      if (n.attrs.id && !seen.has(n.attrs.id)) { seen.add(n.attrs.id); return; }
      const id = rid();
      seen.add(id);
      (tr ||= state.tr).setNodeAttribute(pos, "id", id);
    });
    return tr;
  },
});

/* ---------- clipboard ---------- */
/* lines -> ordinary HTML (headings, nested lists), so a paste into Google Docs or Word keeps its look */
const clipboardSerializer = {
  serializeFragment(frag, { document: d = document } = {}) {
    const root = d.createDocumentFragment(), stack = [];              // stack: open lists [{el, ordered}]
    const inline = (node, into) => node.forEach(c => {
      let el = d.createTextNode(c.text);
      for (const m of [...c.marks].reverse()) {
        const w = d.createElement({ link: "a", color: "span", mark: "mark", del: "s", strong: "strong", em: "em", code: "code" }[m.type.name]);
        if (m.type === M.link) { const u = openableUrl(m.attrs.href); if (u) w.setAttribute("href", u); w.dataset.href = m.attrs.href; }
        if (m.type === M.color) { w.className = "c-" + m.attrs.color; w.style.color = COLOR_HEX[m.attrs.color]; }
        w.append(el); el = w;
      }
      into.append(el);
    });
    frag.forEach(n => {
      if (n.type === Image) { stack.length = 0; const im = d.createElement("img"); im.setAttribute("src", new URL("img/" + n.attrs.name, location.href).href); im.dataset.name = n.attrs.name; const p = d.createElement("p"); p.append(im); root.append(p); return; }
      if (n.isText) { const p = d.createElement("span"); inline(Fragment.from(n), p); root.append(p); return; }
      const { kind, lvl, done } = n.attrs;
      if (isList(kind)) {
        const tag = kind === "ol" ? "ol" : "ul";
        stack.length = Math.min(stack.length, lvl + 1);
        if (stack[lvl] && stack[lvl].localName !== tag) stack.length = lvl;
        while (stack.length <= lvl) { const l = d.createElement(tag); (stack.at(-1)?.lastElementChild || stack.at(-1) || root).append(l); stack.push(l); }
        const li = d.createElement("li");
        if (kind === "task") { li.dataset.done = done ? "1" : "0"; li.append(done ? "☑ " : "☐ "); }
        inline(n, li);
        stack.at(-1).append(li);
        return;
      }
      stack.length = 0;
      const el = d.createElement(kind[0] === "h" ? kind : kind === "quote" ? "blockquote" : "p");
      inline(n, el);
      if (!n.childCount) el.append(d.createElement("br"));
      root.append(el);
    });
    return root;
  },
};
export const COLOR_HEX = { red: "#d93025", orange: "#e8710a", green: "#188038", blue: "#1a73e8", purple: "#9334e6" };
function plainText(slice) {
  const items = [];
  slice.content.forEach(n => items.push(n));
  if (items.length === 1) return items[0].textContent;
  const nums = numbering(items.map(n => isLine(n) ? n.attrs : { kind: "p", lvl: 0 }));
  return items.map((n, i) => !isLine(n) ? "" : "  ".repeat(n.attrs.lvl) + ({ ul: "• ", task: n.attrs.done ? "☑ " : "☐ ", ol: `${nums[i]}${n.attrs.delim} ` }[n.attrs.kind] || "") + n.textContent).join("\n");
}

/* HTML from a web page, Google Docs or Word -> lines (headings, lists, bold, links … kept; the rest is plain text) */
const BLOCKS = new Set("P DIV H1 H2 H3 H4 H5 H6 LI UL OL BLOCKQUOTE PRE SECTION ARTICLE HEADER FOOTER MAIN TABLE TBODY THEAD TR DL DT DD FIGURE".split(" "));
export function htmlToLines(html) {
  const dom = new window.DOMParser().parseFromString(html, "text/html");
  const out = [];
  let cur = null, block = { kind: "p", lvl: 0 };
  const flush = (blank = false) => {
    if (cur) {
      while (cur.length && !cur.at(-1).text.trimEnd()) cur.pop();
      if (cur.length) cur.at(-1).text = cur.at(-1).text.trimEnd();
    }
    const some = cur?.length || blank;
    if (some) out.push(Line.create({ id: rid(), ...block }, (cur || []).map(r => schema.text(r.text, r.marks))));
    cur = null;
    if (some && block.used) block = { kind: "p", lvl: 0 };         // a second paragraph in a list item is plain text
  };
  const add = (text, marks) => {
    if (!cur) { text = text.trimStart(); if (!text) return; cur = []; }
    if (/\s$/.test(cur.at(-1)?.text || "")) text = text.trimStart();
    if (text) cur.push({ text, marks });
  };
  const walk = (el, marks, list) => {
    for (const n of el.childNodes) {
      if (n.nodeType === 3) { add(n.data.replace(/[\s\u200b]+/g, m => /\u00a0/.test(m) ? " ".repeat(m.length) : " "), marks); continue; }
      if (n.nodeType !== 1 || /^(STYLE|SCRIPT|TITLE|META|LINK|HEAD|TEMPLATE)$/.test(n.nodeName)) continue;
      const tag = n.nodeName, st = n.style || {};
      if (tag === "BR") { flush(!cur && !n.closest("li") && n.parentNode.childNodes.length > 1 && !n.nextSibling === false); continue; }
      if (tag === "IMG") { if (/^[0-9a-f]{64}\.\w+$/.test(n.dataset.name || "")) { flush(); out.push(Image.create({ id: rid(), name: n.dataset.name })); } continue; }
      if (tag === "TD" || tag === "TH") { if (cur) add(" | ", []); walk(n, marks, list); continue; }
      if (tag === "UL" || tag === "OL") { flush(); const keep = block; walk(n, marks, { ol: tag === "OL", lvl: list ? list.lvl + 1 : 0, num: n.start || 1 }); block = keep; continue; }
      let ms = marks;
      const put = (type, a) => { ms = type.create(a).addToSet(ms); }, off = type => { ms = type.removeFromSet(ms); };
      if (/^(B|STRONG)$/.test(tag)) put(M.strong);
      if (/^(I|EM)$/.test(tag)) put(M.em);
      if (/^(S|DEL|STRIKE)$/.test(tag)) put(M.del);
      if (tag === "MARK") put(M.mark);
      if (tag === "CODE" || tag === "TT") put(M.code);
      if (st.fontWeight) { if (/bold/.test(st.fontWeight) || Number(st.fontWeight) >= 600) put(M.strong); else off(M.strong); }
      if (st.fontStyle) { if (st.fontStyle === "italic") put(M.em); else off(M.em); }
      if (/line-through/.test(st.textDecoration || st.textDecorationLine || "")) put(M.del);
      const c = colorClass(n); if (c) put(M.color, { color: c });
      if (tag === "A") {
        let u = n.dataset.href || n.getAttribute("href") || "";
        const g = /^https:\/\/www\.google\.com\/url\?(.*)$/.exec(u); if (g) u = new URLSearchParams(g[1]).get("q") || u;
        if ((openableUrl(u) || headingTarget(u)) && !/[()\s]/.test(u)) put(M.link, { href: u });
      }
      if (!BLOCKS.has(tag)) { walk(n, ms, list); continue; }
      flush();
      if (/^H[1-6]$/.test(tag)) { block = { kind: tag.toLowerCase(), lvl: 0 }; off(M.strong); }
      else if (tag === "BLOCKQUOTE") block = { kind: "quote", lvl: 0 };
      else if (tag === "LI" || n.getAttribute("role") === "listitem") {
        const lvl = Math.min(MAX_LVL, n.ariaLevel ? n.ariaLevel - 1 : list?.lvl || 0);
        const box = n.querySelector(":scope > input[type=checkbox], :scope > * > input[type=checkbox]");
        const task = n.dataset.done !== undefined || box || n.getAttribute("role") === "checkbox";
        block = { kind: task ? "task" : list?.ol ? "ol" : "ul", lvl, num: list?.num || 1, done: n.dataset.done === "1" || !!box?.hasAttribute("checked") || n.ariaChecked === "true", used: true };
        if (n.dataset.done !== undefined && n.firstChild?.nodeType === 3) n.firstChild.data = n.firstChild.data.replace(/^[☑☐] /, "");
      }
      const mine = block, had = out.length;
      walk(n, ms, list);
      flush(out.length === had && (tag === "P" || /^H/.test(tag)) && !n.closest("li"));
      if (block === mine) block = { kind: "p", lvl: 0 };
    }
  };
  walk(dom.body, [], null);
  flush();
  const blank = n => isLine(n) && !n.content.size;
  while (out.length && blank(out[0])) out.shift();
  while (out.length && blank(out.at(-1))) out.pop();
  return out;
}

/* put lines at the selection. In a line that has text, the first and last pasted lines join it */
export function insertLines(view, lines) {
  if (!lines.length) return;
  const tr = view.state.tr;
  if (view.state.selection instanceof NodeSelection) {
    const at = view.state.selection.to;
    tr.insert(at, lines);
    tr.setSelection(Selection.near(tr.doc.resolve(at + lines.reduce((n, l) => n + l.nodeSize, 0)), -1));
    return view.dispatch(closeHistory(tr).scrollIntoView());
  }
  if (!tr.selection.empty) tr.deleteSelection();
  const $c = tr.selection.$from, cur = lineAt($c);
  if (!cur) return;
  const size = cur.node.content.size, off = $c.parentOffset;
  if (lines.length === 1 && isLine(lines[0]) && (size || lines[0].attrs.kind === "p" || cur.node.attrs.kind !== "p")) {
    tr.insert($c.pos, lines[0].content);
    return view.dispatch(closeHistory(tr).scrollIntoView());
  }
  const before = cur.node.content.cut(0, off), after = cur.node.content.cut(off);
  const nodes = [...lines];
  if (before.size) {
    if (isLine(nodes[0])) nodes[0] = Line.create(cur.node.attrs, before.append(nodes[0].content));
    else nodes.unshift(Line.create(cur.node.attrs, before));
  } else if (isLine(nodes[0]) && !after.size) nodes[0] = Line.create({ ...nodes[0].attrs, id: cur.node.attrs.id, ...(cur.node.attrs.kind !== "p" && nodes[0].attrs.kind === "p" ? { ...cur.node.attrs } : {}) }, nodes[0].content);
  let end = isLine(nodes.at(-1)) ? nodes.at(-1).content.size : 0;
  if (after.size || !isLine(nodes.at(-1))) {
    if (isLine(nodes.at(-1))) nodes.push(Line.create(nodes.pop().attrs, (n => n.content.append(after))(lines.length === 1 && before.size ? nodes[nodes.length - 1] : lines.at(-1))));
    else { nodes.push(Line.create({ id: before.size ? rid() : cur.node.attrs.id }, after)); end = 0; }
  }
  tr.replaceWith(cur.pos, cur.pos + cur.node.nodeSize, nodes);
  const lastPos = cur.pos + nodes.slice(0, -1).reduce((n, l) => n + l.nodeSize, 0);
  tr.setSelection(TextSelection.create(tr.doc, lastPos + 1 + end));
  view.dispatch(closeHistory(tr).scrollIntoView());
}
/* plain text or Markdown -> lines. List levels follow the indents used there (2, 3 or 4 spaces, or tabs) */
export function textToLines(text) {
  const steps = [];                                       // indents of the open list levels
  return text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n").map(raw => {
    let s = norm(raw.replace(/^[ \t]+/, m => m.replace(/\t/g, "    ")).replace(/\t/g, " ").replace(/^( *)[•●○■▪◦・][ \u3000]*/, "$1- "));
    if (!isList(parse(s).kind)) { if (s.trim()) steps.length = 0; return fromText(s, rid()); }
    const ind = s.match(/^ */)[0].length;
    while (steps.length && ind < steps.at(-1)) steps.pop();
    if (!steps.length || ind > steps.at(-1)) steps.push(ind);
    s = "  ".repeat(Math.min(MAX_LVL, steps.length - 1)) + s.slice(ind);
    return fromText(s, rid());
  });
}

/* ---------- line and image on screen ----------
   Attributes on these elements (status classes, heights) are set from outside, so the editor is
   told to ignore attribute changes. */
class LineView {
  constructor(node) { this.dom = this.contentDOM = document.createElement("div"); this.dom.className = "blk"; this.update(node); }
  update(node) {
    if (node.type !== Line || (this.id && this.id !== node.attrs.id)) return false;
    const { id, kind, lvl, done, delim } = node.attrs;
    this.id = this.dom.dataset.id = id;
    const cl = this.dom.classList;
    for (const c of [...cl]) if (/^(k-|l\d)/.test(c)) cl.remove(c);
    cl.add("k-" + (kind[0] === "h" ? "h" + Math.min(3, kind[1]) : kind), "l" + lvl % 3);
    cl.toggle("done", kind === "task" && done);
    cl.toggle("empty", !node.content.size);
    this.dom.style.setProperty("--lvl", lvl);
    this.dom.dataset.delim = delim;
    return true;
  }
  ignoreMutation(m) { return m.type === "attributes"; }
}
class ImageView {
  constructor(node, onLoad) {
    this.node = node;
    this.dom = document.createElement("div");
    this.dom.className = "blk has-img k-p"; this.dom.dataset.id = node.attrs.id;
    const im = document.createElement("img");
    im.className = "pimg"; im.alt = ""; im.draggable = false;
    im.addEventListener("load", onLoad, { once: true });
    im.src = "img/" + node.attrs.name;
    this.dom.append(im);
  }
  update(node) { return node.type === Image && node.attrs.id === this.node.attrs.id && node.attrs.name === this.node.attrs.name; }
  selectNode() { this.dom.classList.add("sel"); }
  deselectNode() { this.dom.classList.remove("sel"); }
  ignoreMutation() { return true; }
}

/* ---------- the editor ----------
   hooks: label, editable(), pending(id), send(items), hold() -> ms, changed(ed), moved(ed), loaded(),
          openUrl(url), jump(lineId), askLink(ed), pickHeading(ed), pasteImages(ed, files) */
const kept = new Map();                                   // "tab:lang" -> {state, base, seq}: undo survives switching views
export function makeEditor(lang, tab, tag, hooks) {
  const key = tab + ":" + lang;
  const mem = kept.get(key);
  let base = mem?.base || new Map();                      // id -> text the server has (or has been sent)
  let seq = mem?.seq || [];                               // their order there
  let timer = 0, firstDirty = 0, waiting = null, curId = null, held = null, gone = false;

  const later = f => (s, d, v) => { f(ed); return true; };
  const keys = {
    "Mod-z": undo, "Mod-y": redo, "Shift-Mod-z": redo,
    "Mod-b": toggle("strong"), "Mod-i": toggle("em"), "Mod-u": () => true, "Shift-Mod-x": toggle("del"), "Alt-Shift-5": toggle("del"),
    "Mod-`": toggle("code"), "Mod-e": toggle("code"), "Shift-Mod-h": toggle("mark"), "Mod-\\": clearFormat, "Mod-Space": clearFormat,
    "Mod-k": later(hooks.askLink), "Shift-Mod-k": later(hooks.pickHeading),
    "Shift-Mod-7": setKind("ol", true), "Shift-Mod-8": setKind("ul", true), "Shift-Mod-9": setKind("task", true),
    "Mod-]": indent(1), "Mod-[": indent(-1),
    "Mod-Enter": (s, d, v) => { const l = lineAt(s.selection.$from); if (l?.node.attrs.kind !== "task") return enter(s, d); toggleDone(v, l.pos, l.node); return true; },
    Enter: enter, "Shift-Enter": enter,
    Tab: (s, d) => indent(1)(s, d) || true, "Shift-Tab": (s, d) => indent(-1)(s, d) || true,
    Backspace: (s, d, v) => undoInputRule(s, d) || backspace(s, d, v), "Mod-Backspace": backspace, "Shift-Backspace": backspace, Delete: del, "Mod-Delete": del,
  };
  for (let i = 0; i <= 6; i++) keys["Mod-Alt-" + i] = setKind(i ? "h" + i : "p");

  const plugins = [rules, keymap(keys), keymap(baseKeymap), history({ newGroupDelay: 600 }), ids];
  const placeholder = () => schema.node("doc", null, [Line.create({ id: rid() })]);

  const view = new EditorView(null, {
    state: mem ? mem.state.reconfigure({ plugins: [...plugins.slice(0, 3), mem.history, ids] }) : EditorState.create({ schema, doc: placeholder(), plugins }),
    editable: () => hooks.editable(),
    attributes: () => ({ class: "ed", role: "textbox", "aria-multiline": "true", "aria-label": hooks.label(), lang: tag, "data-lang": lang, "data-tab": tab, spellcheck: "false" }),
    nodeViews: { line: n => new LineView(n), image: n => new ImageView(n, hooks.loaded) },
    clipboardSerializer, clipboardTextSerializer: plainText,
    dispatchTransaction(tr) {
      view.updateState(view.state.apply(tr));
      if (tr.docChanged) { number(); if (!tr.getMeta("remote")) touched(); }
      track();
      if (tr.docChanged && !tr.getMeta("remote")) hooks.changed(ed);
      hooks.moved(ed);
    },
    handlePaste(v, e) { return paste(e.clipboardData); },
    handleDrop(v, e, slice, moved) {
      if (moved) return false;                            // text dragged inside this sheet
      const at = v.posAtCoords({ left: e.clientX, top: e.clientY });
      if (at) v.dispatch(v.state.tr.setSelection(Selection.near(v.state.doc.resolve(at.pos))));
      paste(e.dataTransfer);
      return true;
    },
    handleDOMEvents: {
      mousedown(v, e) {
        if (e.button !== 0) return false;
        const blk = e.target.closest?.(".blk");
        const link = e.target.closest?.("[data-href]");
        if (link && !e.shiftKey) {
          const href = link.dataset.href, target = headingTarget(href), ctrl = e.ctrlKey || e.metaKey;
          // one click on a link to a heading goes there, unless its line is the one being edited
          if (target && (ctrl || !(v.hasFocus() && blk?.classList.contains("active")))) { e.preventDefault(); hooks.jump(target); return true; }
          if (ctrl) { e.preventDefault(); hooks.openUrl(href); return true; }
        }
        if (blk?.classList.contains("k-task") && e.target === blk && e.clientX < blk.getBoundingClientRect().left + parseFloat(getComputedStyle(blk).paddingLeft)) {
          e.preventDefault();
          if (hooks.editable()) { const l = find(blk.dataset.id); if (l) toggleDone(v, l.pos, l.node); }
          return true;
        }
        return false;
      },
      compositionend() { setTimeout(() => { if (gone) return; if (waiting) { const b = waiting; waiting = null; ed.sync(b); } hooks.changed(ed); }, 30); return false; },
      blur() { setTimeout(() => { if (!gone) { track(); flush(); } }, 0); return false; },
      focus() { setTimeout(() => { if (!gone) { track(); hooks.moved(ed); } }, 0); return false; },
    },
  });

  function paste(dt) {
    if (!dt || !hooks.editable()) return true;
    const text = dt.getData("text/plain"), html = dt.getData("text/html");
    const files = [...dt.files].filter(f => f.type.startsWith("image/"));
    if (files.length && !text) { hooks.pasteImages(ed, files); return true; }
    if (!text && !html) return true;
    const sel = view.state.selection;
    if (!sel.empty && sel instanceof TextSelection && /^https?:\/\/[^\s()]+$/.test(text.trim())) {       // an address over selected text: a link
      view.dispatch(view.state.tr.addMark(sel.from, sel.to, M.link.create({ href: text.trim() })));
      return true;
    }
    const useHtml = html && !/<table/i.test(html) && !dt.getData("vscode-editor-data");
    const cur = sel.$from.depth ? sel.$from.node(1) : null;
    if (!useHtml && cur?.content.size && !/[\r\n]/.test(text)) {      // into a line: "- " or "# " in front is just text there
      insertLines(view, [Line.create({}, inlineOf(norm(text.replace(/\t/g, " "))))]);
      return true;
    }
    let lines = useHtml ? htmlToLines(html) : [];
    if (!lines.length && text) lines = textToLines(text);
    insertLines(view, lines);
    return true;
  }

  const rows = () => { const out = []; view.state.doc.forEach((node, pos) => out.push({ id: node.attrs.id, node, pos })); return out; };
  function find(id) { let r = null; view.state.doc.forEach((node, pos) => { if (node.attrs.id === id) r = { id, node, pos }; }); return r; }
  const caretLine = () => {
    const s = view.state.selection, n = s instanceof NodeSelection ? s.node : s.$head.depth ? s.$head.node(1) : null;
    return n?.attrs.id || null;
  };

  /* numbers of numbered items (drawn with CSS) */
  function number() {
    const kids = view.dom.children, ls = [];
    view.state.doc.forEach(n => ls.push(isLine(n) ? n.attrs : { kind: "p", lvl: 0 }));
    numbering(ls).forEach((n, i) => { const el = kids[i]; if (el && n !== null && el.dataset.num !== String(n)) el.dataset.num = n; });
  }
  /* the line with the caret; leaving a line sends it and lets its translation start */
  function track() {
    const id = view.hasFocus() ? caretLine() : null;
    if (id === curId) return;
    curId = id;
    for (const el of view.dom.children) el.classList.toggle("active", el.dataset.id === id);
    if (!view.composing) flush();
  }

  /* ---- local edits -> server ---- */
  function touched() {
    const now = Date.now();
    if (!timer) firstDirty = now;
    clearTimeout(timer);
    timer = setTimeout(function go() {
      if (view.composing && Date.now() - firstDirty < 8000) { timer = setTimeout(go, 300); return; }    // not in the middle of a conversion
      flush();
    }, Math.min(400, Math.max(0, firstDirty + 1500 - now)));
  }
  function flush() {
    clearTimeout(timer); timer = 0;
    if (!hooks.editable()) return;
    const items = [], ls = rows(), here = new Set(ls.map(l => l.id));
    if (!(ls.length === 1 && !base.has(ls[0].id) && !toText(ls[0].node))) {      // an untouched empty page is not saved
      const gone = [...base.keys()].filter(id => !here.has(id));
      for (const id of gone) { base.delete(id); items.push({ t: "delete", id }); }
      const moved = movedIds(seq.filter(id => here.has(id)), ls.map(l => l.id).filter(id => base.has(id)));
      let after = "";
      for (const { id, node } of ls) {
        const text = toText(node), isNew = !base.has(id);
        if (isNew || text !== base.get(id) || moved.has(id)) {
          const hold = id === curId ? hooks.hold() : 0;
          items.push({ t: "commit", id, lang, text, tab, keep: true, ...(isNew || moved.has(id) ? { after } : {}), ...(moved.has(id) ? { move: true } : {}), ...(hold ? { hold } : {}) });
          base.set(id, text);
          if (hold) { if (held && held !== id) items.push({ t: "settle", id: held }); held = id; }
          else if (held === id) held = null;
        }
        after = id;
      }
      seq = ls.map(l => l.id);
    }
    if (held && held !== curId) { if (here.has(held)) items.push({ t: "settle", id: held }); held = null; }
    if (items.length) hooks.send(items);
  }

  /* The browser reports caret moves a moment late. Anything that redraws first reads where the caret
     really is, or it would be put back to where it was before the key was pressed. */
  function catchUp() { view.domObserver.forceFlush(); view.domObserver.flush(); }

  /* ---- server -> screen: blocks = [{id, d}] in order ---- */
  function sync(blocks) {
    if (view.composing) { waiting = blocks; return; }
    catchUp();
    const want = new Map(blocks.map(b => [b.id, lineOf(b.d, lang)]));
    const ls = rows(), here = new Map(ls.map(l => [l.id, l]));
    const drop = [], put = new Map(), edit = [];          // lines to remove, to add (after a position), to change
    for (const l of ls) {
      if (want.has(l.id)) continue;
      if (!base.has(l.id)) {                              // written here, not sent yet; the empty line of an empty page makes room
        if (blocks.length && ls.length === 1 && !toText(l.node) && !view.hasFocus()) drop.push(l);
        continue;
      }
      if (hooks.pending(l.id)) continue;                  // sent, no answer yet
      const edited = toText(l.node) !== base.get(l.id);
      base.delete(l.id);
      if (edited) touched();                              // deleted elsewhere while edited here: it stays
      else drop.push(l);
    }
    let at = 0;                                           // new lines go after the last line above them that is here
    for (const b of blocks) {
      const l = here.get(b.id), text = want.get(b.id);
      if (!l) {
        if (base.has(b.id) || hooks.pending(b.id)) continue;       // deleted here, not sent yet
        if (!put.has(at)) put.set(at, []);
        const node = fromText(text, b.id);
        put.get(at).push(node);
        base.set(b.id, toText(node));
        continue;
      }
      at = l.pos + l.node.nodeSize;
      const mine = toText(l.node), had = base.get(b.id);
      if (mine !== had && had !== undefined) continue;             // being edited here
      if (hooks.pending(b.id)) continue;
      const c = mine === text ? text : canon(text);
      base.set(b.id, c);
      if (c !== mine) edit.push([l, fromText(text, b.id)]);
    }
    if (put.size || drop.length || edit.length) {
      const tr = view.state.tr;
      if (drop.length === ls.length && !put.size) put.set(0, [Line.create({ id: rid() })]);      // never without a line
      for (const [l, to] of edit) patch(tr, { node: l.node, pos: tr.mapping.map(l.pos) }, to);
      for (const [pos, nodes] of put) tr.insert(tr.mapping.map(pos), nodes);
      for (const l of drop) tr.delete(tr.mapping.map(l.pos, 1), tr.mapping.map(l.pos + l.node.nodeSize, -1));
      view.dispatch(tr.setMeta("remote", true).setMeta("addToHistory", false));
    }
    reorder(blocks);
    seq = rows().map(l => l.id).filter(id => base.has(id));
    number();
  }
  /* change only what differs, so carets, selections and undo stay where they are */
  function patch(tr, { node, pos }, to) {
    if (node.type !== to.type || node.type === Image) return tr.replaceWith(pos, pos + node.nodeSize, to);
    const start = node.content.findDiffStart(to.content);
    if (start !== null) {
      let { a, b } = node.content.findDiffEnd(to.content);
      const over = start - Math.min(a, b);
      if (over > 0) { a += over; b += over; }
      tr.replace(pos + 1 + start, pos + 1 + a, new Slice(to.content.cut(start, b), 0, 0));
    }
    if (JSON.stringify(node.attrs) !== JSON.stringify(to.attrs)) tr.setNodeMarkup(pos, null, to.attrs);
    return tr;
  }
  /* lines moved by someone else */
  function reorder(blocks) {
    const ls = rows(), have = new Set(ls.map(l => l.id));
    const now = ls.map(l => l.id).filter(id => base.has(id)), want = blocks.map(b => b.id).filter(id => have.has(id) && base.has(id));
    if (now.length !== want.length || now.every((id, i) => id === want[i]) || now.some(hooks.pending) || timer) return;
    const rank = new Map(want.map((id, i) => [id, i]));
    let r = -1;
    const keyed = ls.map(l => ({ l, r: rank.has(l.id) ? (r = rank.get(l.id)) : r })).sort((a, b) => a.r - b.r);
    const sel = ed.selection(), tr = view.state.tr.replaceWith(0, view.state.doc.content.size, keyed.map(x => x.l.node));
    view.dispatch(tr.setMeta("remote", true).setMeta("addToHistory", false));
    if (sel && view.hasFocus()) ed.select(sel.id, sel.a, sel.b);
  }

  const run = cmd => { const r = cmd(view.state, view.dispatch, view); view.focus(); return r; };
  const ed = {
    lang, tab, view, dom: view.dom,
    sync, flush, rows, find,
    run,
    text: l => toText(l.node),
    dirty: () => !!timer,
    caretLine,
    /* selection in one line: {id, a, b} (offsets in the visible text); null without a line */
    selection() {
      const s = view.state.selection;
      if (s instanceof NodeSelection) return { id: s.node.attrs.id, a: 0, b: 0 };
      if (!s.$head.depth) return null;
      const same = s.$anchor.sameParent(s.$head);
      return { id: s.$head.node(1).attrs.id, a: same ? s.$anchor.parentOffset : s.$head.parentOffset, b: s.$head.parentOffset };
    },
    select(id, a = 0, b = a) {
      const l = find(id);
      if (!l) return false;
      const max = l.node.content.size;
      const sel = isLine(l.node) ? TextSelection.create(view.state.doc, l.pos + 1 + Math.min(a, max), l.pos + 1 + Math.min(b, max)) : NodeSelection.create(view.state.doc, l.pos);
      view.focus();
      view.dispatch(view.state.tr.setSelection(sel));
      return true;
    },
    /* what the toolbar shows */
    format() {
      const s = view.state, ls = selectedLines(s), marks = {};
      const { from, to, empty, $from } = s.selection;
      const at = s.storedMarks || $from.marks();
      for (const k of Object.keys(M)) {
        if (empty) { const m = M[k].isInSet(at); marks[k] = m ? m.attrs : null; continue; }
        let all = true, any = null;
        s.doc.nodesBetween(from, to, n => { if (n.isText) { const m = M[k].isInSet(n.marks); if (m) any = m.attrs; else all = false; } });
        marks[k] = all ? any : null;
      }
      const kinds = new Set(ls.map(l => l.node.attrs.kind));
      return { kind: kinds.size === 1 ? [...kinds][0] : null, list: ls.some(l => isList(l.node.attrs.kind)), marks, undo: undoDepth(s) > 0, redo: redoDepth(s) > 0, empty };
    },
    /* the link at the caret or selection: {from, to, href, text}, or null */
    link() {
      const { $from, from, to } = view.state.selection;
      if (!$from.depth) return null;
      let hit = null, pos = $from.start();
      const line = $from.parent, runs = [];
      line.forEach((c, off) => { const m = M.link.isInSet(c.marks), last = runs.at(-1); if (m && last?.href === m.attrs.href && last.to === pos + off) last.to += c.nodeSize; else if (m) runs.push({ href: m.attrs.href, from: pos + off, to: pos + off + c.nodeSize }); });
      for (const r of runs) if (from >= r.from && to <= r.to) hit = r;
      return hit && { ...hit, text: view.state.doc.textBetween(hit.from, hit.to) };
    },
    /* make, change or (href null) remove a link on [from, to); with text, the text is replaced too */
    setLink(from, to, href, text = null) {
      const tr = view.state.tr;
      if (text !== null && text !== view.state.doc.textBetween(from, to)) {
        const marks = view.state.doc.resolve(from).marksAcross?.(view.state.doc.resolve(to)) || [];
        if (from === to) tr.insert(from, schema.text(text, view.state.storedMarks || view.state.doc.resolve(from).marks()));
        else tr.replaceWith(from, to, schema.text(text, marks));
        to = from + text.length;
      }
      tr.removeMark(from, to, M.link);
      if (href) tr.addMark(from, to, M.link.create({ href }));
      tr.setSelection(TextSelection.create(tr.doc, to)).removeStoredMark(M.link);
      view.dispatch(closeHistory(tr));
      view.focus();
    },
    insertImages(names, at) {
      const l = at && find(at);
      const imgs = names.map(name => Image.create({ id: rid(), name }));
      const tr = view.state.tr;
      const pos = l ? (isLine(l.node) && !l.node.content.size ? l.pos : l.pos + l.node.nodeSize) : view.state.doc.content.size;   // on an empty line: above it
      tr.insert(pos, imgs);
      const end = pos + imgs.length;
      if (!tr.doc.nodeAt(end)) tr.insert(end, Line.create({ id: rid() }));                    // room to go on writing
      if (view.hasFocus()) tr.setSelection(Selection.near(tr.doc.resolve(end), 1));
      view.dispatch(closeHistory(tr).scrollIntoView());
    },
    refresh() { if (view.editable !== !!hooks.editable()) { catchUp(); view.setProps({}); } },
    focus: () => view.focus(),
    destroy() {
      curId = null;                                       // nobody is typing here any more
      flush();
      kept.delete(key);
      kept.set(key, { state: view.state, base, seq, history: view.state.plugins[3] });
      if (kept.size > 12) kept.delete(kept.keys().next().value);
      gone = true;
      clearTimeout(timer);
      view.destroy();
    },
  };
  number();
  return ed;
}

/* ids whose place changed: the ones outside the longest run that kept its order */
function movedIds(before, after) {
  if (before.length === after.length && before.every((id, i) => id === after[i])) return new Set();
  const rank = new Map(before.map((id, i) => [id, i]));
  const seqn = after.filter(id => rank.has(id)), tails = [], prev = new Array(seqn.length);
  seqn.forEach((id, i) => {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (rank.get(seqn[tails[m]]) < rank.get(id)) lo = m + 1; else hi = m; }
    prev[i] = lo ? tails[lo - 1] : -1;
    tails[lo] = i;
  });
  const keep = new Set();
  for (let i = tails.at(-1) ?? -1; i >= 0; i = prev[i]) keep.add(seqn[i]);
  return new Set(seqn.filter(id => !keep.has(id)));
}

/* ---------- read-only lines (version history) ---------- */
export function staticLine(text, id, num = null) {
  const node = fromText(text, id);
  if (node.type === Image) return new ImageView(node, () => {}).dom;
  const div = new LineView(node).dom;
  if (num !== null) div.dataset.num = num;
  node.forEach(c => {
    let el = document.createTextNode(c.text);
    for (const m of [...c.marks].reverse()) {
      const [tag, a] = m.type.spec.toDOM(m, true), w = document.createElement(tag);
      for (const [k, v] of Object.entries(a)) w.setAttribute(k, v);
      w.append(el); el = w;
    }
    div.append(el);
  });
  return div;
}
