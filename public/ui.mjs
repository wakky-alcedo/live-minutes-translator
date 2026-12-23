/* Small shared pieces of the interface: pop-up menu, icons, clipboard. */
import { h } from "./dom.mjs";

/* icons: 16×16 line drawings */
const PATHS = {
  tab: '<path d="M4 2.5h5l3 3v8H4z M9 2.5v3h3 M6 8.5h4M6 11h3"/>',
  link: '<path d="M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 013.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 014.5 9l1-1"/>',
  undo: '<path d="M5.5 3L2.5 6l3 3M2.5 6h7a3.5 3.5 0 010 7H6"/>',
  redo: '<path d="M10.5 3l3 3-3 3M13.5 6h-7a3.5 3.5 0 000 7H10"/>',
  ul: '<g fill="currentColor" stroke="none"><circle cx="2.8" cy="3.5" r="1.4"/><circle cx="2.8" cy="8" r="1.4"/><circle cx="2.8" cy="12.5" r="1.4"/></g><path d="M6.5 3.5h8M6.5 8h8M6.5 12.5h8"/>',
  ol: '<g fill="currentColor" stroke="none" font-size="5.6" font-weight="700" font-family="Arial,sans-serif"><text x="1" y="5.4">1</text><text x="1" y="10">2</text><text x="1" y="14.6">3</text></g><path d="M6.5 3.5h8M6.5 8h8M6.5 12.5h8"/>',
  task: '<path d="M1.6 2.2h3.2v3.2H1.6zM1.6 10.4h3.2v3.2H1.6z M7.5 3.8h7M7.5 12h7"/><path d="M2.2 8l1 1 2-2.2" transform="translate(0 4)"/>',
  outdent: '<path d="M1.5 3h13M7.5 6.4h7M7.5 9.7h7M1.5 13h13M4.5 6l-2.5 2 2.5 2"/>',
  indent: '<path d="M1.5 3h13M7.5 6.4h7M7.5 9.7h7M1.5 13h13M2 6l2.5 2L2 10"/>',
  clear: '<path d="M4 3h8M8 3L6.6 10M2.5 13.5h6M10.5 10.5l3.5 3.5M14 10.5L10.5 14"/>',
  image: '<path d="M2 3h12v10H2z M2.5 11.5l3.5-3.5 2.5 2.5 2-2 3 3"/><circle cx="10.8" cy="5.8" r="1"/>',
  heading: '<path d="M3 3v10M9 3v10M3 8h6M12.5 6v7M11 7.2l1.5-1.2"/>',
};
export function icon(name, cls = "") {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 16 16", width: 16, height: 16, "aria-hidden": "true", class: "ico " + cls, fill: "none", stroke: "currentColor", "stroke-width": 1.4, "stroke-linecap": "round", "stroke-linejoin": "round" })) s.setAttribute(k, v);
  s.innerHTML = PATHS[name];                       // fixed drawings above, never user text
  return s;
}

/* a small pop-up menu under a button. item: {label, fn, danger, confirm, cls, hint, checked} (confirm: asks again first).
   keep: the caret and selection stay in the text (the toolbar's menus) */
let openMenu = null;
export function menu(anchor, items, { keep = false } = {}) {
  const again = openMenu?._anchor === anchor;
  closeMenu();
  if (again) return;                              // a second press on the button closes it
  const box = h("div", { class: "menu", role: "menu" }, items.filter(Boolean).map(it => {
    if (it.sep) return h("div", { class: "menu-sep", role: "separator" });
    const b = h("button", { type: "button", role: "menuitem", class: "menu-item" + (it.danger ? " danger" : "") + (it.cls ? " " + it.cls : ""), disabled: !!it.disabled, "aria-label": it.aria, title: it.aria, "aria-current": it.checked ? "true" : null, onmousedown: e => { if (keep) e.preventDefault(); } },
      it.node || h("span", { class: "mi-t", text: it.label }), it.hint ? h("span", { class: "mi-h", text: it.hint }) : null);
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
  box.style.left = Math.max(8, Math.min(r.left, innerWidth - box.offsetWidth - 8)) + "px";
  box.style.maxHeight = Math.max(120, innerHeight - r.bottom - 12) + "px";
  openMenu = box; box._anchor = anchor;
  if (!keep) box.querySelector("button:not([disabled])")?.focus({ preventScroll: true });
  setTimeout(() => document.addEventListener("mousedown", outsideMenu), 0);
}
function outsideMenu(e) { if (openMenu && !openMenu.contains(e.target) && !openMenu._anchor.contains(e.target)) closeMenu(); }
export function closeMenu() { if (openMenu) { openMenu.remove(); openMenu = null; document.removeEventListener("mousedown", outsideMenu); } }

/* the clipboard API needs a secure page (https or localhost); over plain http on a LAN, fall
   back to a hidden textarea and execCommand("copy") */
export async function copyText(text) {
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

