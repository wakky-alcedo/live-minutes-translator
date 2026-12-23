/* The formatting toolbar (always on screen, like Google Docs), and the little box at a link.
   Buttons act on the sheet the caret was in last. Pressing one keeps the caret and the selection:
   mousedown is cancelled, and the editor remembers its selection anyway. */
import { h } from "./dom.mjs";
import { icon, menu, closeMenu } from "./ui.mjs";
import { t } from "./i18n.mjs";
import { COLORS, headingTarget, openableUrl } from "./inline.mjs";
import { undo, redo, toggle, setKind, indent, setColor, clearFormat } from "./editor.mjs";

const mac = /Mac|iPhone|iPad/.test(navigator.platform || "");
/* "Ctrl+Shift+7" as this computer writes it */
const keys = s => mac ? s.replace("Ctrl", "⌘").replace("Alt", "⌥").replace("Shift", "⇧").replaceAll("+", "") : s;
const STYLES = [["p", "Ctrl+Alt+0"], ["h1", "Ctrl+Alt+1"], ["h2", "Ctrl+Alt+2"], ["h3", "Ctrl+Alt+3"], ["quote", ""]];

/* deps: editor() -> the sheet to act on (or null), askLink(ed), pickHeading(ed), pickImages(ed), jump(id), openUrl(url) */
export function makeToolbar(box, deps) {
  let btns = {};
  const act = fn => () => { const ed = deps.editor(); if (ed) { closeMenu(); fn(ed); } };
  const button = (id, label, key, content, fn) => {
    const name = key ? `${label} (${keys(key)})` : label;
    return btns[id] = h("button", { type: "button", class: "tb-btn tb-" + id, title: name, "aria-label": name, onclick: fn }, content);
  };
  const sep = () => h("span", { class: "tb-sep", "aria-hidden": "true" });
  const mark = (id, name, key, content) => button(id, t("fmt." + id), key, content, act(ed => ed.run(toggle(name))));

  function build() {
    btns = {};
    box.setAttribute("aria-label", t("fmt.aria"));
    const style = button("style", t("fmt.style"), "", [h("span", { class: "tb-style-t" }), h("span", { class: "tb-caret", text: "▾" })], () => {
      const cur = deps.editor()?.format().kind;
      menu(style, STYLES.map(([k, key]) => ({ label: t("style." + k), hint: key && keys(key), cls: "st-" + k, checked: cur === k, fn: act(ed => ed.run(setKind(k))) })), { keep: true });
    });
    const color = button("color", t("fmt.color"), "", h("span", { class: "tb-a", text: "A" }), () => {
      const cur = deps.editor()?.format().marks.color?.color;
      menu(color, [
        ...COLORS.map(c => ({ cls: "c-" + c, checked: cur === c, fn: act(ed => ed.run(setColor(c))), node: h("span", { class: "mi-c" }, h("span", { class: "sw-dot" }), t("color." + c)) })),
        { sep: true },
        { label: t("fmt.noColor"), fn: act(ed => ed.run(setColor(null))) },
      ], { keep: true });
    });
    box.replaceChildren(
      button("undo", t("fmt.undo"), "Ctrl+Z", icon("undo"), act(ed => ed.run(undo))),
      button("redo", t("fmt.redo"), "Ctrl+Y", icon("redo"), act(ed => ed.run(redo))),
      sep(), style, sep(),
      mark("bold", "strong", "Ctrl+B", "B"), mark("italic", "em", "Ctrl+I", "I"), mark("strike", "del", "Ctrl+Shift+X", "S"),
      color, mark("mark", "mark", "Ctrl+Shift+H", h("span", { class: "mk-ico", text: "A" })), mark("code", "code", "Ctrl+E", "</>"),
      sep(),
      button("ul", t("fmt.ul"), "Ctrl+Shift+8", icon("ul"), act(ed => ed.run(setKind("ul", true)))),
      button("ol", t("fmt.ol"), "Ctrl+Shift+7", icon("ol"), act(ed => ed.run(setKind("ol", true)))),
      button("task", t("fmt.task"), "Ctrl+Shift+9", icon("task"), act(ed => ed.run(setKind("task", true)))),
      button("outdent", t("fmt.outdent"), "Shift+Tab", icon("outdent"), act(ed => ed.run(indent(-1)))),
      button("indent", t("fmt.indent"), "Tab", icon("indent"), act(ed => ed.run(indent(1)))),
      sep(),
      button("link", t("fmt.link"), "Ctrl+K", icon("link"), act(deps.askLink)),
      button("heading", t("fmt.hlink"), "Ctrl+Shift+K", icon("heading"), act(deps.pickHeading)),
      button("image", t("fmt.image"), "", icon("image"), act(deps.pickImages)),
      sep(),
      button("clear", t("fmt.clear"), "Ctrl+\\", icon("clear"), act(ed => ed.run(clearFormat))),
    );
    update();
  }
  box.addEventListener("mousedown", e => e.preventDefault());

  function update() {
    const ed = deps.editor(), f = ed?.format();
    for (const b of Object.values(btns)) b.disabled = !f;
    btns.style.querySelector(".tb-style-t").textContent = t("style." + (["p", "h1", "h2", "h3", "quote"].includes(f?.kind) ? f.kind : /^h/.test(f?.kind || "") ? "h3" : "p"));
    const on = { bold: "strong", italic: "em", strike: "del", mark: "mark", code: "code", link: "link" };
    for (const [id, m] of Object.entries(on)) btns[id].setAttribute("aria-pressed", String(!!f?.marks[m]));
    for (const id of ["ul", "ol", "task"]) btns[id].setAttribute("aria-pressed", String(f?.kind === id));
    btns.color.querySelector(".tb-a").className = "tb-a" + (f?.marks.color ? " c-" + f.marks.color.color : "");
    if (!f) return;
    btns.undo.disabled = !f.undo;
    btns.redo.disabled = !f.redo;
    btns.outdent.disabled = btns.indent.disabled = !f.list;
  }

  /* ---- the box at the caret's link: where it goes, open, change, remove ---- */
  const bubble = h("div", { class: "bubble", hidden: true, onmousedown: e => { if (e.target.localName !== "input") e.preventDefault(); } });
  document.body.append(bubble);
  let editing = false;
  const place = (left, bottom) => {
    bubble.hidden = false;
    bubble.style.left = Math.max(8, Math.min(left, innerWidth - bubble.offsetWidth - 8)) + "px";
    bubble.style.top = Math.min(bottom + 6, innerHeight - bubble.offsetHeight - 8) + "px";
  };
  const hide = () => { bubble.hidden = true; editing = false; };
  const spot = (ed, pos) => { try { return ed.view.coordsAtPos(pos); } catch { return ed.dom.getBoundingClientRect(); } };

  function showLink(ed) {
    if (editing) return;
    const l = ed && ed.view.hasFocus() && ed.view.state.selection.empty ? ed.link() : null;
    if (!l) return hide();
    const target = headingTarget(l.href), url = openableUrl(l.href);
    bubble.replaceChildren(
      h("button", { type: "button", class: "bb-open", disabled: !target && !url, title: target ? t("hlink.open") : l.href, text: target ? "↪ " + t("link.toHeading") : "↗ " + l.href,
        onclick: () => { hide(); if (target) deps.jump(target); else deps.openUrl(l.href); } }),
      target ? null : h("button", { type: "button", class: "btn small", text: t("link.edit"), onclick: () => askLink(ed) }),
      h("button", { type: "button", class: "btn small", text: t("link.remove"), onclick: () => { hide(); ed.setLink(l.from, l.to, null); } }));
    const p = spot(ed, l.from);
    place(p.left, p.bottom);
  }

  /* Ctrl+K: the text and the address of a link, for the selection, the link at the caret, or a new one */
  function askLink(ed) {
    const { from, to, empty, $from, $to } = ed.view.state.selection, old = ed.link();
    if (!$from.depth) return;
    const a = old ? old.from : from, b = old ? old.to : to;
    const oneLine = $from.sameParent($to), text = oneLine ? ed.view.state.doc.textBetween(a, b) : "";
    const isUrl = !old && !empty && openableUrl(text);
    editing = true;
    const txt = h("input", { class: "bb-in", value: isUrl ? "" : text, placeholder: t("link.text"), "aria-label": t("link.text") });
    const url = h("input", { class: "bb-in", value: old?.href || (isUrl ? text : ""), placeholder: t("link.url"), "aria-label": t("link.url"), inputMode: "url" });
    const done = () => {
      const href = url.value.trim();
      if (!headingTarget(href) && !openableUrl(href) || /[()\s]/.test(href)) { url.classList.add("bad"); url.focus(); return; }
      hide();
      ed.setLink(a, b, href, oneLine ? (txt.value.trim() || (isUrl ? text : href)) : null);
    };
    const key = e => { if (e.isComposing) return; if (e.key === "Enter") { e.preventDefault(); done(); } if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); hide(); ed.focus(); } };
    const form = h("div", { class: "bb-form", role: "dialog", "aria-label": t("fmt.link") }, oneLine ? txt : null, url,
      h("button", { type: "button", class: "btn small primary", text: t("link.apply"), onclick: done }));
    form.addEventListener("keydown", key);
    url.addEventListener("input", () => url.classList.remove("bad"));
    bubble.replaceChildren(form);
    const p = spot(ed, a);
    place(p.left, p.bottom);
    (oneLine && !text ? txt : url).focus();
  }
  document.addEventListener("mousedown", e => { if (!bubble.contains(e.target) && !box.contains(e.target)) hide(); });
  window.addEventListener("scroll", () => { if (!editing) hide(); }, { passive: true });

  build();
  return { build, update, showLink, askLink, hide };
}
