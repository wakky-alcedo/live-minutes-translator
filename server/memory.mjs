/* Translations seen lately, in memory only (nothing to clean up when a document is deleted for good).
   Undoing an edit, or writing a line again, gets its translation back at once without the model. */
import { ALL, textOf, verOf, imageOf } from "../public/line.mjs";

export function makeMemory(max = 20000) {
  const m = new Map();
  const key = (src, tgt, body) => `${src}>${tgt}\n${body}`;
  const set = (k, v) => { m.delete(k); m.set(k, v); if (m.size > max) m.delete(m.keys().next().value); };
  return {
    /* every pair of languages of a line whose translations are up to date */
    learn(d) {
      if (!d || imageOf(textOf(d, d.src))) return;
      const now = ALL.filter(l => textOf(d, l).trim() && verOf(d, l) === d.ver);
      for (const a of now) for (const b of now) if (a !== b) set(key(a, b, textOf(d, a)), textOf(d, b));
    },
    /* what is known for a new text: {lang: text} */
    recall(src, body) {
      const out = {};
      for (const l of ALL) { if (l === src) continue; const v = m.get(key(src, l, body)); if (v) out[l] = v; }
      return out;
    },
    clear: () => m.clear(),
    size: () => m.size,
  };
}
