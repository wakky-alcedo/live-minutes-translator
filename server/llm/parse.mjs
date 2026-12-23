/* Reading model output defensively. A minute line is one line of text, so the result
   must be one line too, not empty, not wildly longer than the source, and must not
   contain pieces of our prompt.                                                      */

const PROMPT_BITS = ["<<<", ">>>", "<|plamo", "<|im_", "<|endoftext", "LINE:", "Earlier lines, for context", "[Background Information]", "【背景信息】"];

export function cleanLine(raw, src = "") {
  if (typeof raw !== "string") return null;
  let s = raw;
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^[\s\S]*<\/think>/i, "");   // reasoning blocks
  s = s.replace(/^\s*```[a-z]*\s*\n?/i, "").replace(/\n?\s*```\s*$/i, "");             // code fences
  s = s.trim();
  // models sometimes prefix a label
  s = s.replace(/^(translation|translated text|english|japanese|chinese|译文|翻译|翻訳|訳)\s*[:：]\s*/i, "");
  // one line: keep the first non-empty line if the model added explanations below
  const lines = s.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  s = lines[0] || "";
  // surrounding quotes the source did not have
  const q = s.match(/^(["“「『])([\s\S]*)(["”」』])$/);
  if (q && !/^["“「『]/.test(src.trim())) s = q[2].trim();
  s = s.replace(/\u00a0/g, " ").replace(/[\u200b]/g, "").trim();
  return s || null;
}

const KANA = /[\u3040-\u30ff]/, HAN = /[\u3400-\u9fff]/;
/* the answer is still in the source language (the model echoed it) */
export function untranslated(out, src, tgt) {
  const bare = s => s.replace(/`[^`]*`|\]\([^)]*\)/g, "");         // code and addresses stay as they are
  const o = bare(out), s = bare(src);
  if (tgt === "en") return KANA.test(o) && !/[A-Za-z]{3}/.test(o);
  if (tgt === "zh") return KANA.test(s) && o.trim() === s.trim();
  if (tgt === "ja") return o.trim() === s.trim() && !KANA.test(s) && !HAN.test(s) && s.trim().split(/\s+/).length >= 4;
  return false;
}

/* CJK text is dense: an English rendering of a Japanese or Chinese line is often 5-7 times
   as many characters, so the limit depends on the target language. */
export function acceptable(out, src, { tgt = "", slack = 24 } = {}) {
  if (!out) return false;
  if (untranslated(out, src, tgt)) return false;
  const cjkSrc = /[\u3040-\u30ff\u3400-\u9fff]/.test(src);
  const maxRatio = cjkSrc && tgt === "en" ? 9 : 4;
  if (out.length > Math.max(slack * 2, src.length * maxRatio + slack)) return false;
  if (PROMPT_BITS.some(b => out.includes(b) && !src.includes(b))) return false;
  return true;
}

/* first balanced {...} in the text, parsed; null if none parses */
export function extractJson(text) {
  if (typeof text !== "string") return null;
  const t = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  for (let i = t.indexOf("{"); i !== -1; i = t.indexOf("{", i + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < t.length; j++) {
      const c = t[j];
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try { const v = JSON.parse(t.slice(i, j + 1)); if (v && typeof v === "object" && !Array.isArray(v)) return v; } catch {}
        break;
      }
    }
  }
  // last resort: "en": "..." pairs
  const out = {};
  for (const m of t.matchAll(/"([a-z]{2})"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    try { out[m[1]] = JSON.parse(`"${m[2]}"`); } catch {}
  }
  return Object.keys(out).length ? out : null;
}
