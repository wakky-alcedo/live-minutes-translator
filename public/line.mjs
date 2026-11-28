/* Markdown line model, shared by the browser and the server.
   A line is  pre + body.  pre = indent + marker ("## ", "- ", "3. ", "> "), shared by all languages.
   body is the text that gets translated. (Same rules as legacy/index.html.) */

export const LANGS = {
  ja: { label: "日本語", short: "JA", tag: "ja", prompt: "Japanese", ph: "ここに書く。「## 」で見出し、「- 」で箇条書き" },
  en: { label: "English", short: "EN", tag: "en", prompt: "English", ph: "Write here. \"## \" for a heading, \"- \" for a list" },
  zh: { label: "中文", short: "ZH", tag: "zh-Hans", prompt: "Simplified Chinese (zh-Hans)", ph: "在此输入。「## 」为标题，「- 」为列表" },
};
export const ALL = ["ja", "en", "zh"];

const PRE_RE = /^( *)(#{1,6} |[-*+] |\d{1,3}[.)] |> )/;
export function parse(text) {
  const m = text.match(PRE_RE);
  if (!m) return { pre: "", body: text, kind: "p", lvl: 0 };
  const pre = m[0], mark = m[2];
  let kind = "ul";
  if (mark[0] === "#") kind = "h" + Math.min(3, mark.trim().length);
  else if (mark[0] === ">") kind = "quote";
  else if (/\d/.test(mark[0])) kind = "ol";
  return { pre, body: text.slice(pre.length), kind, lvl: Math.min(6, Math.floor(m[1].length / 2)), mark };
}

export function continuation(p) {
  if (p.kind === "ul") return p.pre;
  if (p.kind === "ol") {
    const m = p.pre.match(/^( *)(\d{1,3})([.)]) $/);
    return m ? `${m[1]}${Number(m[2]) + 1}${m[3]} ` : "";
  }
  if (p.kind === "quote") return p.pre;
  return "";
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

/* a line still waits for a translation into some language */
export function needsTranslation(d) {
  return !!textOf(d, d.src).trim() && ALL.some(l => l !== d.src && verOf(d, l) !== d.ver);
}
