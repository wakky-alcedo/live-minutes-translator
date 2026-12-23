/* Inline Markdown inside one line's body. The stored text is Markdown; the editor shows and edits
   formatted text, so this converts both ways:
     parseInline(body)  -> tokens (nested text is parsed again by the caller)
     toRuns(body)       -> [{text, marks: [{type, color|href}]}]
     fromRuns(runs)     -> body
   Formats: **bold**, *italic*, ~~strike~~, `code`, ==highlight==, [text](url), [text]{.red}.
   Shared by the browser, the server (splitting long lines) and the tests. */

/* text colours: [text]{.red} (Pandoc's bracketed span), and ==highlight== (Obsidian, markdown-it-mark) */
export const COLORS = ["red", "orange", "green", "blue", "purple"];
const SIMPLE = [
  { type: "code", re: /`([^`\n]+)`/y, open: "`", close: "`" },
  { type: "del",  re: /~~([^~\n](?:.*?[^~\n])??)~~/y, open: "~~", close: "~~" },
  { type: "mark", re: /==([^=\n](?:.*?[^=\n])??)==/y, open: "==", close: "==" },
];
const STARS = [
  { type: "strong", re: /\*\*([^*\n](?:.*?[^*\n])??)\*\*/y, open: "**", close: "**" },
  { type: "em",     re: /\*([^*\s](?:[^*\n]*?[^*\s])??)\*/y, open: "*", close: "*" },
];
const AFTER = /\(([^()\s]*)\)|\{\.(red|orange|green|blue|purple)\}/y;

function starRun(s, i) { let n = 0; while (s[i + n] === "*") n++; return n; }
/* ** … ** where the text may hold whole *italic* parts (***x***, **a *b***) */
function strongAt(s, i) {
  if (starRun(s, i) < 2) return null;
  let em = false;
  for (let j = i + 2; j < s.length;) {
    if (s[j] !== "*") { j++; continue; }
    const r = j === i + 2 ? Math.min(1, starRun(s, j)) : starRun(s, j);
    if (r === 1) { em = !em; j++; }
    else if (r === 2 && !em) return j > i + 2 ? { type: "strong", open: "**", inner: s.slice(i + 2, j), close: "**" } : null;
    else if (r === 3) { const e = em ? j + 1 : j; return { type: "strong", open: "**", inner: s.slice(i + 2, e), close: "**" }; }
    else return null;
  }
  return null;
}
/* * … * where the text may hold whole **bold** parts */
function emAt(s, i) {
  let strong = false;
  if (!s[i + 1] || /\s/.test(s[i + 1])) return null;
  for (let j = i + 1; j < s.length;) {
    if (s[j] !== "*") { j++; continue; }
    const r = starRun(s, j);
    if (r === 2) { strong = !strong; j += 2; }
    else if ((r === 1 && !strong) || r === 3) {
      const e = r === 3 && strong ? j + 2 : j;
      return e > i + 1 && !/\s/.test(s[e - 1]) ? { type: "em", open: "*", inner: s.slice(i + 1, e), close: "*" } : null;
    } else return null;
  }
  return null;
}
/* [text](url) or [text]{.red}; the text may hold balanced brackets (a coloured part of a link) */
function bracketAt(s, i) {
  let depth = 0;
  for (let j = i, stop = Math.min(s.length, i + 2000); j < stop; j++) {
    if (s[j] === "[") depth++;
    else if (s[j] === "]" && --depth === 0) {
      if (j === i + 1) return null;
      AFTER.lastIndex = j + 1;
      const m = AFTER.exec(s);
      if (!m) return null;
      const inner = s.slice(i + 1, j);
      return m[2] ? { type: "color", open: "[", inner, close: "]" + m[0], color: m[2] } : { type: "link", open: "[", inner, close: "]" + m[0] };
    }
  }
  return null;
}
function regexAt(rules, s, i) {
  for (const r of rules) {
    r.re.lastIndex = i;
    const m = r.re.exec(s);
    if (m) return { type: r.type, open: r.open, inner: m[1], close: r.close };
  }
  return null;
}

/* -> [{type: "text", text} | {type, open, inner, close}] ; concatenating open+inner+close (or text) gives body back */
export function parseInline(body) {
  const out = [];
  let plain = "";
  const flush = () => { if (plain) { out.push({ type: "text", text: plain }); plain = ""; } };
  for (let i = 0; i < body.length;) {
    const c = body[i];
    const hit = c === "*" ? (strongAt(body, i) || emAt(body, i) || regexAt(STARS, body, i))
      : c === "[" ? bracketAt(body, i)
      : c === "`" || c === "~" || c === "=" ? regexAt(SIMPLE, body, i) : null;
    if (hit) { flush(); out.push(hit); i += hit.open.length + hit.inner.length + hit.close.length; }
    else if (c === "*") { const n = starRun(body, i); plain += "*".repeat(n); i += n; }    // a run of stars that opens nothing
    else plain += body[i++];
  }
  flush();
  return out;
}

const key = m => m.type + ":" + (m.color || m.href || "");
const sameMarks = (a, b) => a.length === b.length && a.every(m => b.some(x => key(x) === key(m)));
/* merge neighbours with the same marks, drop empty ones */
export function tidyRuns(runs) {
  const out = [];
  for (const r of runs) {
    if (!r.text) continue;
    const p = out.at(-1);
    if (p && sameMarks(p.marks, r.marks)) p.text += r.text; else out.push({ text: r.text, marks: r.marks });
  }
  return out;
}

export function toRuns(body, marks = [], depth = 0) {
  const out = [];
  for (const tok of parseInline(body)) {
    if (tok.type === "text") { out.push({ text: tok.text, marks }); continue; }
    const m = tok.type === "color" ? { type: "color", color: tok.color } : tok.type === "link" ? { type: "link", href: tok.close.slice(2, -1) } : { type: tok.type };
    const next = [...marks.filter(x => x.type !== m.type), m];
    if (tok.type === "code" || depth > 6) out.push({ text: tok.inner, marks: next });
    else out.push(...toRuns(tok.inner, next, depth + 1));
  }
  return tidyRuns(out);
}

const ORDER = ["link", "color", "mark", "del", "strong", "em", "code"];     // outermost first, when two reach equally far
const wrap = m => m.type === "link" ? ["[", `](${m.href})`] : m.type === "color" ? ["[", `]{.${m.color}}`]
  : { strong: ["**", "**"], em: ["*", "*"], del: ["~~", "~~"], mark: ["==", "=="], code: ["`", "`"] }[m.type];

function write(runs) {
  let out = "";
  for (let i = 0; i < runs.length;) {
    const r = runs[i];
    if (!r.marks.length) { out += r.text; i++; continue; }
    let best = null, end = i;
    for (const m of [...r.marks].sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type))) {
      if (m.type === "code" && r.marks.length > 1) continue;                 // code is always innermost
      let j = i;
      while (m.type !== "code" && j + 1 < runs.length && runs[j + 1].marks.some(x => key(x) === key(m))) j++;
      if (!best || j > end) { best = m; end = j; }
    }
    const inner = runs.slice(i, end + 1).map(x => ({ text: x.text, marks: x.marks.filter(y => y.type !== best.type) }));
    // spaces at the edges stay outside the markers (** x ** is not bold in Markdown)
    const lead = inner[0].text.match(/^\s*/)[0], tailRun = inner.at(-1);
    if (best.type !== "code" && lead) {
      const rest = { ...inner[0], text: inner[0].text.slice(lead.length) };
      out += write([{ text: lead, marks: inner[0].marks }]);
      const left = [...(rest.text ? [{ text: rest.text, marks: r.marks }] : []), ...runs.slice(i + 1)];
      return out + write(left);
    }
    const trail = best.type === "code" ? "" : tailRun.text.match(/\s*$/)[0];
    if (trail) tailRun.text = tailRun.text.slice(0, -trail.length);
    const [o, c] = wrap(best);
    out += o + write(tidyRuns(inner)) + c;
    if (trail) out += write([{ text: trail, marks: tailRun.marks.filter(m => m.type !== "code") }]);
    i = end + 1;
  }
  return out;
}
/* what formatting looks like once edge spaces are ignored: used to check a round trip */
const shape = runs => JSON.stringify(tidyRuns(runs.flatMap(r => (r.text.match(/\s+|\S+/g) || []).map(text => ({ text, marks: /\S/.test(text) ? r.marks : [] }))))
  .map(r => [r.text, r.marks.map(key).sort()]));

export function fromRuns(runs) {
  runs = tidyRuns(runs.map(r => ({ text: r.text, marks: r.marks.filter(m => m.type !== "code" || !r.text.includes("`")) })));
  const plain = runs.every(r => !r.marks.length);
  const s = write(runs);
  if (plain || shape(toRuns(s)) === shape(runs)) return s;
  // a combination Markdown cannot write (bold and italic that cross over): keep the bold, drop the italic there
  const less = tidyRuns(runs.map(r => ({ text: r.text, marks: r.marks.some(m => m.type === "strong") ? r.marks.filter(m => m.type !== "em") : r.marks })));
  const s2 = write(less);
  return shape(toRuns(s2)) === shape(less) ? s2 : s;
}

/* the address a click opens, or null: http, https and mailto only. An address written
   without a scheme (example.com, www.example.com/a) is taken as https. */
export function openableUrl(u) {
  u = String(u || "").trim();
  if (/^(?:www\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$/i.test(u)) u = "https://" + u;
  try { const x = new URL(u); return ["http:", "https:", "mailto:"].includes(x.protocol) ? x.href : null; } catch { return null; }
}

/* a link to a heading of this document: [text](#<line id>). The id is the heading line's, the same
   in every language, so the link keeps working when the heading is edited or translated. */
const HEAD_RE = /^#([a-z0-9]{6,40})$/;
export const headingTarget = url => { const m = HEAD_RE.exec(url || ""); return m ? m[1] : null; };
export const headingLink = (text, id) => `[${String(text).replace(/[[\]\n]/g, "").trim() || "#"}](#${id})`;

/* body without its inline markers (for the outline and headings in lists) */
export const plainInline = body => toRuns(body).map(r => r.text).join("");
