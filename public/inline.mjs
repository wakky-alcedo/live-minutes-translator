/* Inline Markdown inside one line's body: **bold**, *italic*, ~~strike~~, `code`, [text](url).
   Flat (no nesting): enough for minutes, and the raw text is what is stored and translated.
   Shared by the browser (display, shortcuts) and the tests. */
import { parse } from "./line.mjs";

const RULES = [
  { type: "code",   re: /`([^`\n]+)`/y,               open: "`",  close: "`" },
  { type: "strong", re: /\*\*([^*\n](?:.*?[^*\n])?)\*\*/y, open: "**", close: "**" },
  { type: "del",    re: /~~([^~\n](?:.*?[^~\n])?)~~/y, open: "~~", close: "~~" },
  { type: "em",     re: /\*([^*\s](?:[^*\n]*?[^*\s])?)\*/y, open: "*", close: "*" },
  { type: "link",   re: /\[([^\]\n]+)\]\(([^()\s]*)\)/y },
];

/* -> [{type: "text", text} | {type, open, inner, close}] ; concatenating open+inner+close (or text) gives body back */
export function parseInline(body) {
  const out = [];
  let i = 0, plain = "";
  const flush = () => { if (plain) { out.push({ type: "text", text: plain }); plain = ""; } };
  while (i < body.length) {
    let hit = null;
    if ("`*~[".includes(body[i])) {
      for (const r of RULES) {
        r.re.lastIndex = i;
        const m = r.re.exec(body);
        if (!m) continue;
        hit = r.type === "link"
          ? { type: "link", open: "[", inner: m[1], close: "](" + m[2] + ")" }
          : { type: r.type, open: r.open, inner: m[1], close: r.close };
        i += m[0].length;
        break;
      }
    }
    if (hit) { flush(); out.push(hit); } else plain += body[i++];
  }
  flush();
  return out;
}

/* Toggle a wrapper around [a, b) of text (offsets in the whole line). Same rules as the
   portfolio editor (Obsidian keys): unwrap when already wrapped, else wrap; with no selection
   the caret lands between the markers.  -> {text, a, b} (the new selection) */
export function toggleWrap(text, a, b, m) {
  const n = m.length;
  const before = text.slice(a - n, a), after = text.slice(b, b + n), sel = text.slice(a, b);
  const partOfBold = m === "*" && text.slice(a - 2, a) === "**" && text.slice(a - 3, a) !== "***";
  if (a >= n && before === m && after === m && !partOfBold) {
    return { text: text.slice(0, a - n) + sel + text.slice(b + n), a: a - n, b: b - n };
  }
  if (sel.length >= 2 * n && sel.startsWith(m) && sel.endsWith(m)) {
    return { text: text.slice(0, a) + sel.slice(n, -n) + text.slice(b), a, b: b - 2 * n };
  }
  return { text: text.slice(0, a) + m + sel + m + text.slice(b), a: a + n, b: b + n };
}

/* [selection](url): when the selection is a URL, [](url) with the caret inside [] */
export function insertLink(text, a, b) {
  const sel = text.slice(a, b);
  if (/^https?:\/\/\S+$/.test(sel)) {
    return { text: text.slice(0, a) + "[](" + sel + ")" + text.slice(b), a: a + 1, b: a + 1 };
  }
  const ins = "[" + sel + "]()";
  const c = a + ins.length - 1;
  return { text: text.slice(0, a) + ins + text.slice(b), a: c, b: c };
}

/* URL of the [text](url) link at offset off of a whole line (marker included), or null */
export function linkUrlAt(text, off) {
  const p = parse(text);
  let pos = p.pre.length;
  for (const tok of parseInline(p.body)) {
    const len = tok.type === "text" ? tok.text.length : tok.open.length + tok.inner.length + tok.close.length;
    if (tok.type === "link" && off >= pos && off < pos + len) return tok.close.slice(2, -1);
    pos += len;
  }
  return null;
}

/* a link to a heading of this document: [text](#<line id>). The id is the heading line's, the same
   in every language and kept when the line is edited or translated. */
const HEADING_LINK_RE = /^#([a-z0-9]{6,40})$/;
export const headingTarget = url => { const m = HEADING_LINK_RE.exec(url || ""); return m ? m[1] : null; };
export const headingLink = (label, id) => `[${String(label).replace(/[\[\]\n]/g, "").trim() || "#"}](#${id})`;
/* plain text of a body: markers dropped, only what is shown */
export const plainInline = body => parseInline(body).map(t => t.type === "text" ? t.text : t.inner).join("");
