/* Markdown line model, shared by the browser and the server.
   A line is  pre + body.  pre = indent + marker ("## ", "- ", "3. ", "> "), shared by all languages.
   body is the text that gets translated. (Same rules as legacy/index.html.) */

export const LANGS = {
  ja: { label: "日本語", short: "JA", tag: "ja", prompt: "Japanese", ph: "ここに書く" },
  en: { label: "English", short: "EN", tag: "en", prompt: "English", ph: "Write here" },
  zh: { label: "中文", short: "ZH", tag: "zh-Hans", prompt: "Simplified Chinese (zh-Hans)", ph: "在此输入" },
};
export const ALL = ["ja", "en", "zh"];

const PRE_RE = /^( *)(#{1,6} |[-*+] \[[ xX]\] |[-*+] |\d{1,3}[.)] |> )/;
export function parse(text) {
  const m = text.match(PRE_RE);
  if (!m) return { pre: "", body: text, kind: "p", lvl: 0 };
  const pre = m[0], mark = m[2];
  let kind = "ul";
  if (mark[0] === "#") kind = "h" + Math.min(3, mark.trim().length);
  else if (mark[0] === ">") kind = "quote";
  else if (/\d/.test(mark[0])) kind = "ol";
  else if (mark.includes("[")) kind = "task";
  return { pre, body: text.slice(pre.length), kind, lvl: Math.min(MAX_LVL, Math.floor(m[1].length / 2)), mark };
}
export const MAX_LVL = 6;
export const isList = kind => kind === "ul" || kind === "ol" || kind === "task";

/* Numbers shown for numbered items: they count up per level inside one list, starting from the
   first item's own number; anything that is not a list item ends the list.
   items: [{kind, lvl, num}] in order -> [number | null] */
export function numbering(items) {
  const at = [];                                    // level -> last number on that level
  return items.map(x => {
    if (!isList(x.kind)) { at.length = 0; return null; }
    at.length = Math.min(at.length, x.lvl + 1);     // back on a shallower level: deeper lists have ended
    if (x.kind !== "ol") { at[x.lvl] = undefined; return null; }
    return at[x.lvl] = at[x.lvl] === undefined ? (x.num || 1) : at[x.lvl] + 1;
  });
}
/* Markdown lines with their numbered items renumbered as shown */
export function renumber(texts) {
  const ps = texts.map(parse);
  const ns = numbering(ps.map(p => ({ kind: p.kind, lvl: p.lvl, num: p.kind === "ol" ? parseInt(p.mark, 10) : 0 })));
  return texts.map((t, i) => ns[i] === null ? t : ps[i].pre.replace(/\d{1,3}/, ns[i]) + ps[i].body);
}

export const norm = s => s.replace(/\u00a0/g, " ").replace(/[\u200b\n\r]/g, "");

export const textOf = (d, l) => (d && d[l] && typeof d[l].t === "string") ? d[l].t : "";
export const verOf = (d, l) => (d && d[l]) ? d[l].ver : undefined;
export const lineOf = (d, l) => (typeof d.pre === "string" ? d.pre : "") + textOf(d, l);

/* a pasted image: the whole body is  ![](img/<sha256>.<ext>) . It is not translated; every language shows it. */
export const IMG_NAME_RE = /^[0-9a-f]{64}\.(png|jpg|gif|webp)$/;
const IMG_BODY_RE = /^!\[\]\(img\/([0-9a-f]{64}\.(?:png|jpg|gif|webp))\)$/;
export const imageOf = body => { const m = IMG_BODY_RE.exec(body || ""); return m ? m[1] : null; };
export const imageBody = name => `![](img/${name})`;

/* a blank line kept as spacing: nothing to translate, empty in every language */
export const isBlank = d => !textOf(d, d.src).trim();

/* a line still waits for a translation into some language */
export function needsTranslation(d) {
  return !!textOf(d, d.src).trim() && ALL.some(l => l !== d.src && verOf(d, l) !== d.ver);
}
