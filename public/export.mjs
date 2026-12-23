/* Saving as Markdown: one .md, or a .zip when there are several tabs or images. */
import { LANGS, parse, isList, renumber, textOf, lineOf, imageOf } from "./line.mjs";
import { parseInline, plainInline } from "./inline.mjs";
import { zip } from "./zip.mjs";
import { COLOR_HEX } from "./editor.mjs";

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
  // four spaces per level: nested under "- " and under "1. " alike in every Markdown viewer
  return (isList(p.kind) ? "    ".repeat(p.lvl) + p.mark : p.pre) + conv(p.body);
}
export function markdownFor(lang, rows) {
  const anchors = new Map(), used = new Map();
  for (const b of rows) {
    const p = parse(lineOf(b.d, lang));
    if (!p.kind.startsWith("h")) continue;
    const base = slug(plainInline(p.body)) || "section";
    const n = used.get(base) || 0; used.set(base, n + 1);
    anchors.set(b.id, n ? `${base}-${n}` : base);
  }
  const lines = renumber(rows.map(b => lineOf(b.d, lang))).filter(s => parse(s).body.trim())
    .map(s => exportLine(s).replace(/\]\(#([a-z0-9]{6,40})\)/g, (m, id) => anchors.has(id) ? `](#${anchors.get(id)})` : m));
  let out = "";
  lines.forEach((t, i) => {
    if (i) {
      const a = parse(lines[i - 1]).kind, c = parse(t).kind;
      const tight = isList(a) && isList(c) || (a === "quote" && c === "quote");
      out += tight ? "\n" : "\n\n";
    }
    out += t;
  });
  return out + "\n";
}
const fileSafe = s => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 80) || "minutes";
/* tabs: [{title, lines}] -> one .md (one tab, no images), or a .zip with a .md per tab and an img/ folder */
export async function download(title, tabs, cols, btn, failed) {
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
      return failed();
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
