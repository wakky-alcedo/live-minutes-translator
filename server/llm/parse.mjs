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
  s = s.replace(/ /g, " ").replace(/[​]/g, "").trim();
  return s || null;
}

export function acceptable(out, src, { maxRatio = 4, slack = 24 } = {}) {
  if (!out) return false;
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
