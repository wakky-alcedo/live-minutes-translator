/* A long line is translated in pieces: small models drop or repeat sentences in long text, and
   one long answer can run into the token limit. Pieces end at sentence ends (else at commas or
   spaces); a formatted part (**…**, a link, a colour) is never cut through.
   split(body) -> [{text}|{lit}]   lit: copied as is (the markers around a very long formatted part) */
import { parseInline } from "../../public/inline.mjs";

const CJK = /[\u3040-\u30ff\u3400-\u9fff]/;
export const pieceMax = body => (CJK.test(body) ? 120 : 320);

/* plain text -> sentences, each with the spaces that follow it */
function sentences(s) {
  return s.match(/[^。！？!?.]*(?:[。！？!?]+|\.+(?=\s|$)|\.)[」』）)”"']*\s*|[^。！？!?.]+$/g) || [s];
}
/* a sentence longer than max -> parts at commas or spaces, else hard cuts */
function cut(s, max) {
  const out = [];
  while (s.length > max) {
    const head = s.slice(0, max);
    let at = Math.max(head.lastIndexOf("、"), head.lastIndexOf("，"), head.lastIndexOf("；"), head.lastIndexOf(", ")) + 1;
    if (at < max / 3) at = head.lastIndexOf(" ") + 1;
    if (at < max / 3) at = max;
    out.push(s.slice(0, at));
    s = s.slice(at);
  }
  if (s) out.push(s);
  return out;
}

export function split(body, max = pieceMax(body)) {
  if (body.length <= max * 1.25) return [{ text: body }];
  const atoms = [];                                 // strings that stay whole, or {lit}
  const add = src => {
    for (const tok of parseInline(src)) {
      if (tok.type === "text") atoms.push(...sentences(tok.text).flatMap(x => cut(x, max)).filter(Boolean));
      else {
        const raw = tok.open + tok.inner + tok.close;
        if (raw.length <= max || tok.type === "code") atoms.push(raw);
        else { atoms.push({ lit: tok.open }); add(tok.inner); atoms.push({ lit: tok.close }); }
      }
    }
  };
  add(body);
  // atoms -> whole sentences (a link or a bold word belongs to the sentence around it) -> pieces
  const units = [];
  let u = "";
  const close = () => { if (u) units.push(u); u = ""; };
  for (const a of atoms) {
    if (typeof a !== "string") { close(); units.push(a); continue; }
    if (u && u.length + a.length > max) close();
    u += a;
    if (/[。！？!?.][」』）)”"'*]*\s*$/.test(a)) close();
  }
  close();
  const out = [];
  let cur = "";
  const flush = () => { if (cur) out.push({ text: cur }); cur = ""; };
  for (const x of units) {
    if (typeof x !== "string") { flush(); out.push(x); continue; }
    if (cur && cur.length + x.length > max) flush();
    cur += x;
  }
  flush();
  return out;
}

/* put translated pieces together: a space between them for languages that use spaces */
export function join(parts, tgt) {
  let out = "";
  for (const p of parts) {
    const s = p.lit ?? p.out.trim();
    if (tgt === "en" && p.lit === undefined && out && !/[\s[(*~=`]$/.test(out) && !/^[\s,.;:!?)]/.test(s)) out += " ";
    out += s;
  }
  return out;
}
